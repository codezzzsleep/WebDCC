package com.webdcc.android

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test

class RealtimeInboxTest {
    @Test fun twentyConcurrentTasksCoalesceWithoutLosingDistinctMetadataFields() = runBlocking {
        val inbox = RealtimeInbox()
        repeat(20000) { n -> inbox.offer(obj("op" to "feed", "feedSeq" to n+1, "sessionId" to "s${n%20}", "patch" to if (n < 20) obj("title" to "task${n%20}","workspaceId" to "w") else obj("status" to "running","model" to "m$n"))) }
        val batch = withTimeout(1000) { inbox.next()!! }
        assertEquals(20,batch.feeds.size); assertFalse(batch.feedGap)
        for (feed in batch.feeds) { assertTrue(feed.getJSONObject("patch").str("title").startsWith("task")); assertEquals("running",feed.getJSONObject("patch").str("status")) }
        assertEquals(20000L,batch.feeds.maxOf { it.optLong("feedSeq") })
    }
    @Test fun unopenedSessionsCannotRetainAnyTranscript() = runBlocking {
        val inbox = RealtimeInbox(); inbox.select("s0")
        repeat(20) { id -> repeat(200) { inbox.offer(obj("op" to "event","event" to obj("sessionId" to "s$id","seq" to it+1)),1) } }
        val batch = inbox.next()!!
        assertTrue(batch.content.all { it.getJSONObject("event").str("sessionId") == "s0" })
        assertNotNull(batch.contentGap) // Only the visible transcript asks for bounded reconciliation.
        assertFalse(batch.feedGap)
        inbox.select("");inbox.offer(obj("op" to "feed","feedSeq" to 1,"sessionId" to "s1","patch" to obj("status" to "idle")))
        assertTrue(inbox.next()!!.content.isEmpty())
    }
    @Test fun deltasAreJoinedInOrderAndUpdatesRemainBarriers() = runBlocking {
        val inbox=RealtimeInbox();inbox.select("s")
        inbox.offer(obj("op" to "snapshot","sessionId" to "s","items" to org.json.JSONArray()))
        repeat(1000) { inbox.offer(obj("op" to "delta","sessionId" to "s","turnId" to "t","itemKey" to "answer","field" to "text","append" to "$it,")) }
        val batch=inbox.next()!!;assertNull(batch.contentGap);assertEquals(2,batch.content.size)
        assertEquals((0 until 1000).joinToString("") { "$it," },batch.content.last().str("append"))
    }
    @Test fun epochResetDropsOldUnappliedMetadataAndKeepsNewEpochSequence() = runBlocking {
        val inbox=RealtimeInbox()
        inbox.offer(obj("op" to "feed","feedSeq" to 9999,"sessionId" to "old","patch" to obj("title" to "old")))
        inbox.offer(obj("op" to "feed-reset","epoch" to "new"))
        inbox.offer(obj("op" to "feed","feedSeq" to 1,"sessionId" to "new","patch" to obj("title" to "new")))
        val batch=inbox.next()!!;assertEquals("new",batch.resetEpoch);assertEquals("new",batch.feeds.single().str("sessionId"))
    }
    @Test fun metadataOverflowRequiresRecoveryBeforeAdvancingItsCursor() = runBlocking {
        val inbox=RealtimeInbox(maxFeedSessions=1)
        inbox.offer(obj("op" to "feed","feedSeq" to 1,"sessionId" to "a","patch" to obj("title" to "a")))
        inbox.offer(obj("op" to "feed","feedSeq" to 2,"sessionId" to "b","patch" to obj("title" to "b")))
        val gap=inbox.next()!!;assertTrue(gap.feedGap);assertTrue(gap.feeds.isEmpty())
        assertFalse(inbox.resumeFeed(1));assertTrue(inbox.resumeFeed(2))
    }
    @Test fun leavingAndReturningDropsOldDeltasUntilAFreshSnapshot() = runBlocking {
        val inbox=RealtimeInbox();inbox.select("a");inbox.offer(obj("op" to "snapshot","sessionId" to "a"))
        inbox.select("b");inbox.select("a")
        inbox.offer(obj("op" to "delta","sessionId" to "a","append" to "old"))
        inbox.offer(obj("op" to "snapshot","sessionId" to "a"))
        inbox.offer(obj("op" to "delta","sessionId" to "a","append" to "fresh"))
        assertEquals(listOf("snapshot","delta"),inbox.next()!!.content.map { it.str("op") })
    }
}
