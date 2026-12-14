package com.webdcc.android

import kotlinx.coroutines.channels.Channel
import java.util.concurrent.atomic.AtomicInteger

/** Single ordered decoder per socket; overflow reconnects from the last applied REST cursor. */
class SocketFrames(private val capacity: Int = 32, private val maxChars: Int = 4 * 1024 * 1024) {
    private val held = AtomicInteger()
    private val queue = Channel<String>(capacity, onUndeliveredElement = { held.addAndGet(-it.length) })
    fun offer(text: String): Boolean {
        if (text.length > maxChars) return false
        if (held.addAndGet(text.length) > maxChars) { held.addAndGet(-text.length); return false }
        if (queue.trySend(text).isSuccess) return true
        held.addAndGet(-text.length); return false
    }
    suspend fun consume(handle: suspend (String) -> Unit) {
        while (true) {
            val text = queue.receiveCatching().getOrNull() ?: return
            try { handle(text) } finally { held.addAndGet(-text.length) }
        }
    }
    fun close() { queue.cancel() }
}
