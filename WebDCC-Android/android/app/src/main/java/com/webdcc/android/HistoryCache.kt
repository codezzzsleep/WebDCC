package com.webdcc.android

import android.util.JsonReader
import android.util.JsonToken
import org.json.JSONArray
import org.json.JSONObject
import java.io.Reader

fun retainRecentThreads(threads: Map<String, ThreadData>, active: String, maximum: Int = 4): Map<String, ThreadData> {
    val keep = threads.keys.filter { it != active }.takeLast((maximum - if (active in threads) 1 else 0).coerceAtLeast(0)).toSet() + setOf(active)
    return threads.filterKeys { it in keep }
}

/** Cache only a bounded, contiguous tail. Drafts, queues and manual order are saved separately. */
fun cachedThreads(threads: Map<String, ThreadData>, active: String, budget: Int = 1_000_000): JSONArray {
    var left = budget
    val result = JSONArray()
    val ordered = threads.entries.toList().sortedBy { if (it.key == active) 1 else 0 }.takeLast(4).asReversed()
    for ((id, thread) in ordered) {
        val suffix = mutableListOf<JSONObject>()
        for (event in thread.events.asReversed().take(250)) {
            val row = event.json(); val size = row.toString().length
            if (size > 128 * 1024 || size > left) break
            suffix += row; left -= size
        }
        if (suffix.isNotEmpty()) result.put(obj("sessionId" to id, "hasMore" to (thread.hasMore || suffix.size < thread.events.size), "events" to JSONArray(suffix.asReversed())))
    }
    return result
}

/** A legacy giant cache can discard reproducible history without decoding it or dropping user input. */
object StreamingCache {
    fun read(source: Reader, skipHistory: Boolean): JSONObject = JsonReader(source).use { reader ->
        fun value(depth: Int): Any {
            require(depth <= 32) { "缓存层级过深" }
            return when (reader.peek()) {
                JsonToken.BEGIN_OBJECT -> JSONObject().apply { reader.beginObject(); while (reader.hasNext()) { val name = reader.nextName(); put(name, value(depth + 1)) }; reader.endObject() }
                JsonToken.BEGIN_ARRAY -> JSONArray().apply { reader.beginArray(); while (reader.hasNext()) put(value(depth + 1)); reader.endArray() }
                JsonToken.STRING -> reader.nextString()
                JsonToken.NUMBER -> reader.nextString().let { it.toLongOrNull() ?: it.toDouble() }
                JsonToken.BOOLEAN -> reader.nextBoolean()
                JsonToken.NULL -> { reader.nextNull(); JSONObject.NULL }
                else -> throw IllegalArgumentException("缓存格式不完整")
            }
        }
        val result = JSONObject(); reader.beginObject()
        while (reader.hasNext()) {
            val name = reader.nextName()
            if (skipHistory && name == "threads") { reader.skipValue(); result.put(name, JSONArray()) }
            else result.put(name, value(0))
        }
        reader.endObject(); result
    }
}
