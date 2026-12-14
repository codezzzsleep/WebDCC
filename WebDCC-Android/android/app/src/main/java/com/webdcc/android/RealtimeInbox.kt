package com.webdcc.android

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import org.json.JSONObject

data class RealtimeBatch(val resetEpoch: String?, val feeds: List<JSONObject>, val content: List<JSONObject>, val contentGap: String?, val feedGap: Boolean)

/** Metadata is latest-per-field, not a queue of every change from every task.
 * Body frames belong only to the visible session. Overflow requests a bounded
 * REST reconciliation while keeping heartbeat and command traffic alive. */
class RealtimeInbox(private val maxFeedSessions: Int = 2048, private val maxFeedChars: Int = 4 * 1024 * 1024,
                    private val maxContentFrames: Int = 128, private val maxContentChars: Int = 2 * 1024 * 1024) {
    private val signal = Channel<Unit>(Channel.CONFLATED)
    private val lock = Any()
    private val feeds = linkedMapOf<String, JSONObject>()
    private data class Body(val frame: JSONObject, val appends: MutableList<String>? = null)
    private val body = ArrayDeque<Body>()
    private var feedChars = 0; private var bodyChars = 0
    private var visible = ""; private var reset: String? = null
    private var feedTarget = 0L; private var bodyGap = false; private var waitingSnapshot = true
    private var closed = false
    fun select(id: String) = synchronized(lock) {
        visible = id; body.clear(); bodyChars = 0; bodyGap = false; waitingSnapshot = true
    }
    fun resumeBody(id: String) = synchronized(lock) { if (visible == id) { bodyGap = false; waitingSnapshot = true } }
    fun resumeFeed(through: Long): Boolean = synchronized(lock) { if (through >= feedTarget) { feedTarget = 0; true } else false }
    fun markGap() = synchronized(lock) { bodyGap = visible.isNotBlank(); signal.trySend(Unit); Unit }
    fun offer(frame: JSONObject, chars: Int = frame.toString().length) = synchronized(lock) {
        if (closed) return@synchronized
        when (frame.str("op")) {
            "feed-reset" -> {
                frame.str("epoch").takeIf { it.isNotBlank() }?.let { reset = it; feeds.clear(); feedChars = 0; feedTarget = 0 }
            }
            "feed" -> {
                val id = frame.str("sessionId"); val patch = frame.optJSONObject("patch"); val seq = frame.optLong("feedSeq")
                if (id.isBlank() || patch == null || seq <= 0) return@synchronized
                if (feedTarget > 0) { feedTarget = maxOf(feedTarget, seq); signal.trySend(Unit); return@synchronized }
                val previous = feeds[id]
                if (previous != null && previous.optLong("feedSeq") >= seq) return@synchronized
                val merged = previous?.optJSONObject("patch")?.copyJson() ?: JSONObject()
                patch.keys().forEach { merged.put(it, patch.get(it)) }
                val next = obj("op" to "feed", "sessionId" to id, "feedSeq" to seq, "patch" to merged)
                val size = next.toString().length
                val total = feedChars - (previous?.toString()?.length ?: 0) + size
                if ((previous == null && feeds.size >= maxFeedSessions) || total > maxFeedChars) {
                    feedTarget = maxOf(seq, feeds.values.maxOfOrNull { it.optLong("feedSeq") } ?: 0)
                    feeds.clear(); feedChars = 0
                } else { feeds[id] = next; feedChars = total }
            }
            "event", "snapshot", "update", "delta" -> {
                val id = frame.str("sessionId").ifBlank { frame.optJSONObject("event")?.str("sessionId").orEmpty() }
                if (visible.isBlank() || id != visible || bodyGap) return@synchronized
                if (waitingSnapshot && frame.str("op") in setOf("delta", "update")) return@synchronized
                if (frame.str("op") == "snapshot") waitingSnapshot = false
                val previous = body.lastOrNull()
                val adjacentDelta = frame.str("op") == "delta" && previous?.frame?.str("op") == "delta" &&
                    listOf("sessionId", "turnId", "itemKey", "field").all { frame.str(it) == previous.frame.str(it) }
                if ((!adjacentDelta && body.size >= maxContentFrames) || chars > maxContentChars - bodyChars) {
                    body.clear(); bodyChars = 0; bodyGap = true; waitingSnapshot = true
                } else {
                    if (adjacentDelta) previous!!.appends!!.add(frame.str("append"))
                    else body.addLast(Body(frame, if (frame.str("op") == "delta") mutableListOf(frame.str("append")) else null))
                    bodyChars += chars
                }
            }
            else -> return@synchronized
        }
        signal.trySend(Unit); Unit
    }
    suspend fun next(): RealtimeBatch? {
        signal.receiveCatching().getOrNull() ?: return null
        delay(40) // A single UI update for a burst, independent of the number of running tasks.
        return synchronized(lock) {
            val next = RealtimeBatch(reset, feeds.values.sortedBy { it.optLong("feedSeq") }, body.map { row -> row.appends?.let { row.frame.copyJson().put("append", it.joinToString("")) } ?: row.frame }, visible.takeIf { bodyGap && it.isNotBlank() }, feedTarget > 0)
            reset = null; feeds.clear(); feedChars = 0; body.clear(); bodyChars = 0
            next
        }
    }
    fun close() = synchronized(lock) { closed = true; feeds.clear(); body.clear(); signal.close() }
}
