package com.webdcc.android

import org.junit.Assert.*
import org.junit.Test

class HistoryHandoffTest {
    private fun event(seq: Long, key: String = "e-$seq") = Event("session", seq, "turn", key, "assistant.message", obj("text" to "event-$seq"))
    private fun events(range: LongRange) = range.map { event(it) }

    @Test fun staleCacheCannotHideTheOfflineIntervalFromOlderPagination() {
        val server = events(1L..1000L)
        val cache = ThreadData(events = events(1L..100L), loaded = false, hasMore = false)
        var thread = cache.replaceTail(server.takeLast(100), upper = 1000, more = true)
        assertEquals(901L, thread.events.first().seq)
        assertEquals(1000L, thread.afterSeq)
        assertTrue(thread.hasMore)
        while (thread.hasMore) {
            val older = server.filter { it.seq < thread.events.first().seq }.takeLast(100)
            assertTrue("Older cursor must reach missing history", older.isNotEmpty())
            thread = thread.merge(older).copy(hasMore = older.first().seq > 1)
        }
        assertEquals((1L..1000L).toList(), thread.events.map { it.seq })
    }

    @Test fun restSnapshotCannotDropNewerSocketEventsOrStreamingItems() {
        val hot = event(0, "live")
        val thread = ThreadData(events = events(1L..100L) + events(1001L..1003L), hot = mapOf("live" to hot))
            .replaceTail(events(901L..1000L), upper = 1000, more = true)
        assertEquals((901L..1003L).toList(), thread.events.map { it.seq })
        assertEquals(hot, thread.hot["live"])
        assertEquals(1003L, thread.afterSeq)
    }

    @Test fun persistedTailReplacesMatchingHotItems() {
        val thread = ThreadData(events = events(1L..100L), hot = mapOf("e-1000" to event(0, "e-1000"), "live" to event(0, "live")))
            .replaceTail(events(901L..1000L), upper = 1000, more = true)
        assertFalse(thread.hot.containsKey("e-1000"))
        assertTrue(thread.hot.containsKey("live"))
        assertTrue(thread.loaded)
    }

    @Test fun emptyAndSparsePagesUseServerMoreFlag() {
        val cache = ThreadData(events = events(1L..100L))
        assertTrue(cache.replaceTail(emptyList(), upper = 100, more = false).events.isEmpty())
        val thread = cache.replaceTail(listOf(event(901), event(955), event(1000)), upper = 1000, more = true)
        assertEquals(listOf(901L, 955L, 1000L), thread.events.map { it.seq })
        assertTrue(thread.hasMore)
    }

    @Test fun cacheRoundTripStillRebasesBeforeUsingItsReplayCursor() {
        val cached = cachedThreads(mapOf("session" to ThreadData(events = events(1L..100L), loaded = true)), "session")
        val row = cached.getJSONObject(0)
        val restored = ThreadData(events = row.items("events").map { Event.parse(it) }, hasMore = row.optBoolean("hasMore"), loaded = false)
        assertFalse(restored.loaded)
        val fresh = restored.replaceTail(events(901L..1000L), upper = 1000, more = true)
        assertEquals(901L, fresh.events.first().seq)
        assertTrue(fresh.hasMore)
    }
}
