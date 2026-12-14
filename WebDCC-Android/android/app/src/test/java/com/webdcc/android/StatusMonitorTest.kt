package com.webdcc.android

import org.junit.Assert.*
import org.junit.Test

class StatusMonitorTest {
    @Test fun streamedProgressDoesNotRestartNotificationService() {
        val rows = org.json.JSONArray((0 until 20).map { obj("id" to "s$it", "title" to "Task $it", "status" to "running", "feedSeq" to it) })
        val seed = obj("origin" to "https://fixture.invalid", "feedEpoch" to "e1", "feedAfter" to 20, "tasks" to rows)
        val initial = monitorSeedSignature(seed)
        repeat(20_000) { n -> seed.put("feedAfter", n + 21); rows.getJSONObject(n % 20).put("feedSeq", n + 21); assertEquals(initial, monitorSeedSignature(seed)) }
        rows.getJSONObject(0).put("status", "waiting"); assertNotEquals(initial, monitorSeedSignature(seed))
        rows.getJSONObject(0).put("status", "running"); seed.put("feedEpoch", "e2"); assertNotEquals(initial, monitorSeedSignature(seed))
    }
    @Test fun metadataOnlyReportsAttentionAndEndWithoutInventingSuccessfulCompletion() {
        val watch=TaskStatusWatch("s","A","running")
        watch.apply(1,obj("status" to "waiting"));assertEquals("attention",watch.pending?.kind)
        watch.consume();watch.apply(2,obj("title" to "renamed"));assertNull(watch.pending)
        watch.apply(3,obj("status" to "running"));watch.apply(4,obj("status" to "idle"))
        assertEquals("ended",watch.pending?.kind);assertNotEquals("completed",watch.pending?.kind)
    }
    @Test fun startupHistoryAndRepeatedStatusDoNotSpamNotifications() {
        val watch=TaskStatusWatch("s","A","running")
        watch.apply(1,obj("status" to "idle"),false);assertNull(watch.pending)
        watch.apply(2,obj("status" to "running"));watch.apply(3,obj("status" to "error"));assertEquals("failed",watch.pending?.kind)
        watch.consume();val restored=TaskStatusWatch.parse(watch.json())
        restored.apply(3,obj("status" to "error"));restored.apply(4,obj("status" to "error"));assertNull(restored.pending)
        assertFalse(restored.json().has("events"));assertFalse(restored.json().has("snapshot"))
    }
}
