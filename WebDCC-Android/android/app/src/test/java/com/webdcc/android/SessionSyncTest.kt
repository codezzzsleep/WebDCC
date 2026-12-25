package com.webdcc.android

import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class SessionSyncTest {
    private fun event(seq: Long, turn: String, key: String, kind: String) = Event("s", seq, turn, key, kind, obj())
    @Test fun executionWithoutStartInRecentPageRuns() {
        val item = event(0,"t","thinking","reasoning")
        assertEquals("running", reduceTurns(ThreadData(hot=mapOf(item.identity to item))).single().state)
        assertEquals("running", reduceTurns(ThreadData(events=listOf(event(120,"t","read","file.read")))).single().state)
    }
    @Test fun idleDoesNotLeaveIncompleteSliceSpinning() {
        val thread=ThreadData(events=listOf(event(10,"t","u","user.message")))
        assertEquals("unconfirmed",reduceTurns(thread,"idle").single().state)
        assertFalse(AppState(sessionId="s",tasks=mapOf("s" to Task("s",obj("status" to "idle"))),threads=mapOf("s" to thread)).live)
    }
    @Test fun reusedKeyInAnotherTurnAcceptsFrames() {
        val old=event(1,"old","same","assistant.message")
        val start=obj("sessionId" to "s","itemKey" to "same","turnId" to "new","data" to obj("started" to true,"kind" to "assistant.message","data" to obj("text" to "new ")))
        val thread=ThreadData(events=listOf(old)).withStreamUpdate(start)
        val delta=obj("itemKey" to "same","turnId" to "new","field" to "text","append" to "answer")
        val streamed=thread.withStreamDelta(delta)
        assertEquals("new answer",streamed.hot.values.single().data.str("text"))
        assertEquals("new answer",streamed.withStreamDelta(delta.copyJson().put("turnId","old")).hot.values.single().data.str("text"))
        assertTrue(streamed.merge(listOf(event(2,"new","same","assistant.message"))).hot.isEmpty())
    }
    @Test fun completionRejectsLateFramesAndSnapshot() {
        val done=event(2,"t","done","turn.completed").copy(data=obj("status" to "completed","answerItemKeys" to JSONArray()))
        val item=event(0,"t","thinking","reasoning")
        val thread=ThreadData(hot=mapOf(item.identity to item)).merge(listOf(done))
        assertTrue(thread.hot.isEmpty())
        assertTrue(thread.withSnapshot(listOf(item)).hot.isEmpty())
        assertTrue(thread.withStreamUpdate(obj("sessionId" to "s","turnId" to "t","itemKey" to "late","data" to obj("started" to true,"kind" to "reasoning"))).hot.isEmpty())
    }
    @Test fun sparseApprovalDoesNotAdvanceReplay() {
        val request=event(4,"t","a","approval.request").copy(data=obj("approvalId" to "a"))
        val resolved=event(7,"t","resolved","approval.resolved").copy(data=obj("approvalId" to "a"))
        val thread=ThreadData(events=listOf(event(3,"t","u","user.message")),interactions=listOf(request))
        assertEquals(3L,thread.afterSeq);assertEquals(1,pendingRequests(thread).size)
        assertTrue(pendingRequests(thread.merge(listOf(resolved))).isEmpty())
    }
    @Test fun remoteDraftDoesNotOverwriteIndependentEdits() {
        val original=Draft("original",revision=4)
        val local=original.copy(text="phone",serverBase=original.signature())
        assertNull(mergeRemoteDraft(local,Draft("web",revision=5)))
        assertEquals("phone",mergeRemoteDraft(local,original)?.text)
        assertEquals("web",mergeRemoteDraft(original.copy(serverBase=original.signature()),Draft("web",revision=5))?.text)
    }
    @Test fun lostDraftSaveCanReconcileSameNewerContent() {
        val local=Draft("same",revision=3,serverBase=Draft("before").signature())
        assertEquals(4L,mergeRemoteDraft(local,Draft("same",revision=4))?.revision)
        assertEquals("new",mergeRemoteDraft(Draft("new"),Draft(revision=0))?.text)
    }
    @Test fun nativeReferencesAndQueueIdentitySurviveRestore() {
        val parts=obj("version" to 1,"parts" to JSONArray(listOf(obj("type" to "text","text" to "before"),obj("type" to "file","fileId" to "document"))))
        val draft=Draft("edited",listOf(Attachment("document","需求 清单.pdf","application/pdf")),9,"base",parts)
        assertEquals("edited",draft.inputParts()!!.items("parts").first().str("text"))
        assertEquals(listOf("document"),draft.inputFileIds())
        assertEquals(draft.signature(),Draft.parse(draft.json()).signature())
        val pending=PendingMessage("stable","s",draft.text,emptyList(),fileIds=listOf("document"),contentParts=draft.inputParts())
        val restored=PendingMessage.parse(pending.json())
        assertEquals(listOf("document"),restored.fileIds);assertEquals("stable",restored.id)
        assertEquals(pending.contentParts.toString(),restored.contentParts.toString())
        assertEquals(listOf("legacy"),PendingMessage.parse(obj("images" to JSONArray(listOf("legacy")))).fileIds)
    }
    @Test fun visibleWorkspacePathsWithSpacesRemainOneReference() { assertEquals("\".webdcc/uploads/需求 清单.md\"",workspaceReference(".webdcc/uploads/需求 清单.md")) }
    @Test fun olderReadCannotReplaceNewerSave() {
        val local=Draft("latest",revision=7).let { it.copy(serverBase=it.signature()) }
        assertEquals("latest",mergeRemoteDraft(local,Draft("stale",revision=6))?.text)
    }
    @Test fun legacyDeltaRequiresUnambiguousTurn() {
        val first=event(0,"one","same","reasoning");val second=event(0,"two","same","reasoning")
        val delta=obj("itemKey" to "same","field" to "text","append" to "body")
        assertEquals("body",ThreadData(hot=mapOf(first.identity to first)).withStreamDelta(delta).hot.values.single().data.str("text"))
        assertTrue(ThreadData(hot=mapOf(first.identity to first,second.identity to second)).withStreamDelta(delta).hot.values.all { it.data.str("text").isEmpty() })
    }
    @Test fun lostObservationAndOptionalQuestionsAreNotBlockingWork() {
        val item=event(0,"t","reason","reasoning").copy(observation=obj("state" to "lost"))
        assertEquals("unconfirmed",reduceTurns(ThreadData(hot=mapOf(item.identity to item))).single().state)
        val question=event(2,"t","q","question").copy(data=obj("questionId" to "q","isBlocking" to false))
        assertEquals("running",reduceTurns(ThreadData(events=listOf(question))).single().state)
    }
    @Test fun finalAnswerUsesLastSavedObservation() {
        val first=event(1,"t","answer","assistant.message").copy(data=obj("text" to "draft"))
        val last=first.copy(seq=2,data=obj("text" to "final"))
        val done=event(3,"t","done","turn.completed").copy(data=obj("status" to "completed","answerItemKeys" to JSONArray(listOf("answer"))))
        assertEquals("final",reduceTurns(ThreadData(events=listOf(first,last,done))).single().answer.single().data.str("text"))
    }
    @Test fun emptyApprovalSnapshotRetiresOldButPreservesNewerRequest() {
        val old=event(10,"t","old","approval.request").copy(data=obj("approvalId" to "old"))
        val fresh=event(31,"t","new","approval.request").copy(data=obj("approvalId" to "new"))
        val thread=ThreadData(events=listOf(old,fresh)).withPendingApprovals(PendingApprovalSnapshot(emptyList(),30))
        assertEquals(listOf("new"),pendingRequests(thread).map { it.data.str("approvalId") })
        assertEquals(30L,thread.withPendingApprovals(PendingApprovalSnapshot(listOf(old),20)).approvalSnapshotSeq)
        assertEquals(31L,thread.afterSeq)
    }
    @Test fun artifactPreviewCannotReachPlatformOrAnotherTicket() {
        val entry="https://host.test/workspace-preview/grant/index.html"
        assertTrue(previewRequestAllowed(entry,"https://host.test/workspace-preview/grant/assets/chart.js"))
        for (url in listOf("https://host.test/api/sessions", "https://host.test/workspace-preview/other/index.html", "https://outside.test/workspace-preview/grant/index.html", "file:///data/private", "https://host.test/workspace-preview/grant/%2e%2e/other/secret", "https://host.test/workspace-preview/grant/%252e%252e/other/secret")) assertFalse(url,previewRequestAllowed(entry,url))
    }
    @Test fun workspaceFileReferenceDoesNotBecomeLegacyImage() {
        val draft=Draft("Read \"docs/a.txt\"",listOf(Attachment("doc","a.txt","text/plain","docs/a.txt")))
        assertTrue(draft.inputFileIds().isEmpty())
        assertTrue(draft.text.contains("docs/a.txt"))
    }
}
