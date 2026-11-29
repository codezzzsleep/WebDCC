package com.webdcc.android

import org.junit.Assert.*
import org.junit.Test

class TaskAlertsTest {
    @Test fun savedLoginUrlAndTaskIntentShareTheSameCredentialFreeOrigin() {
        val saved="http://10.0.2.2:8927/"
        assertEquals(LaunchLink.saved(saved).origin(),notificationOrigin(saved))
        assertEquals("http://10.0.2.2:8927",notificationOrigin(saved))
        assertEquals("https://example.test:443",notificationOrigin("https://example.test:443/?source=terminal"))
        assertEquals("",notificationOrigin("http://example.test/?token=secret"))
    }
    private fun event(seq: Long, kind: String, data: org.json.JSONObject = obj(), turn: String = "turn-1", session: String = "s1") = Event(session, seq, turn, "e$seq", kind, data)
    @Test fun completedAndFailedAreDistinctAndManualStopIsQuiet() {
        for ((state, expected) in listOf("completed" to "completed", "failed" to "failed", "interrupted" to null)) {
            val watch = AlertWatch("s1", "A", "running")
            watch.merge(listOf(event(1,"turn.completed",obj("status" to state))))
            assertEquals(expected,watch.nextAlert()?.kind)
        }
    }
    @Test fun resolvedRequestInSameCatchupBatchDoesNotProduceStaleAlert() {
        val w=AlertWatch("s1","A","running")
        w.merge(listOf(event(1,"approval.request",obj("approvalId" to "a")), event(2,"approval.resolved",obj("approvalId" to "a")),event(3,"turn.completed",obj("status" to "completed"))))
        assertEquals("completed",w.nextAlert()?.kind);assertTrue(w.pending.isEmpty())
    }
    @Test fun unpostedPendingRequestCanBeRemindedAfterLeavingTask() {
        val w=AlertWatch("s1","A","running")
        w.merge(listOf(event(1,"approval.request",obj("approvalId" to "a"))))
        assertEquals("approval",w.nextAlert()?.kind)
        assertEquals(1L,w.nextAlert()?.seq)
        w.consume(w.nextAlert()!!);assertNull(w.nextAlert())
    }
    @Test fun answerRemovesQuestionAndNextRequestCanNotify() {
        val w=AlertWatch("s1","A","running")
        w.merge(listOf(event(1,"question",obj("questionId" to "q","status" to "pending"))))
        w.consume(w.nextAlert()!!)
        w.merge(listOf(event(2,"question",obj("questionId" to "q","status" to "answered")),event(3,"approval.request",obj("approvalId" to "b"))))
        assertEquals("approval",w.nextAlert()?.kind);assertEquals(1,w.pending.size)
    }
    @Test fun durableCursorDeduplicatesReplayAndRejectsOtherSessions() {
        val w=AlertWatch("s1","A","running")
        val e=event(12,"turn.completed",obj("status" to "completed"));w.merge(listOf(e));w.consume(w.nextAlert()!!)
        val restored=AlertWatch.parse(w.json())
        restored.merge(listOf(e,event(8,"approval.request",obj("approvalId" to "old")),event(99,"turn.completed",obj("status" to "failed"),session="s2")))
        assertEquals(12L,restored.after);assertNull(restored.nextAlert())
    }
    @Test fun persistedWaitingRequestIsNotRepeatedButNewQuestionIsDelivered() {
        val w=AlertWatch("s1","A","waiting")
        w.merge(listOf(event(5,"approval.request",obj("approvalId" to "a"))));w.consume(w.nextAlert()!!)
        val restored=AlertWatch.parse(w.json());assertNull(restored.nextAlert());assertTrue(restored.active)
        restored.merge(listOf(event(6,"question",obj("questionId" to "q"))))
        assertEquals("question",restored.nextAlert()?.kind)
    }
    @Test fun initialSnapshotSeedsOnlyUnresolvedRequestsWithoutHistoricalCompletion() {
        val w=AlertWatch("s1","A","waiting",30)
        w.seedPending(listOf(event(1,"approval.request",obj("approvalId" to "old")),event(2,"turn.completed",obj("status" to "completed")),event(29,"question",obj("questionId" to "q"),turn="turn-2")))
        assertEquals("question",w.nextAlert()?.kind);assertEquals(30L,w.after)
    }
    @Test fun newTurnSupersedesOldCompletionAndRequests() {
        val w=AlertWatch("s1","A","running")
        w.merge(listOf(event(1,"turn.completed",obj("status" to "completed")),event(2,"turn.started",turn="turn-2"),event(3,"approval.request",obj("approvalId" to "a"),turn="turn-2")))
        assertEquals("approval",w.nextAlert()?.kind)
        w.merge(listOf(event(4,"turn.completed",obj("status" to "interrupted"),turn="turn-2")))
        assertNull(w.nextAlert());assertFalse(w.active)
    }
    @Test fun latestServerSnapshotRemovesStaleUiRequestWithoutHistoricalCompletionAlert() {
        val w=AlertWatch("s1","A","running",20)
        w.seedPending(listOf(event(8,"approval.request",obj("approvalId" to "old"))))
        w.replacePending(listOf(event(8,"approval.request",obj("approvalId" to "old")),event(9,"approval.resolved",obj("approvalId" to "old")),event(18,"turn.completed",obj("status" to "completed"))))
        assertTrue(w.pending.isEmpty());assertNull(w.nextAlert());assertEquals(20L,w.after)
    }
}
