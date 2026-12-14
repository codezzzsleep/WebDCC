package com.webdcc.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class SettingChangesTest {
    private fun command(id: String = "stable", session: String = "current") = obj("op" to "set-model", "sessionId" to session, "clientCommandId" to id, "model" to "desired")
    @Test fun pendingSettingsAreScopedToTheirOwnSessionAndSurvivePersistence() {
        val changes = mapOf("stable" to command())
        val restored = readSettingChanges(settingChangesJson(changes))
        val state = AppState(route = "chat", sessionId = "current", settingChanges = restored, drafts = mapOf("session:current" to Draft("keep my input")))
        assertTrue(state.settingsPending()); assertFalse(state.settingsPending("other")); assertFalse(state.copy(sessionId = "other").settingsPending())
        assertEquals("stable", restored["stable"]!!.str("clientCommandId")); assertEquals("keep my input", state.draft.text)
        assertFalse(state.canSendInput()); assertTrue(state.copy(settingChanges = emptyMap()).canSendInput())
        assertTrue(state.copy(sessionId = "other", drafts = mapOf("session:other" to Draft("other input"))).canSendInput())
        assertTrue(state.copy(route = "new", projectId = "project", drafts = mapOf("new:project" to Draft("new input"))).canSendInput())
        assertTrue(state.copy(route = "new").settingsPending("current")) // flushing another session still sees the guard
    }
    @Test fun onlyTheExactCompletedOrDefinitivelyFailedReceiptReleasesASetting() {
        val original = command()
        val receipt = obj("commandId" to "stable", "sessionId" to "current", "op" to "set-model", "payload" to original, "state" to "completed", "result" to obj("ok" to true))
        assertTrue(confirmedSettingReceipt(original, receipt))
        for (state in listOf("received", "dispatching", "uncertain")) assertFalse(confirmedSettingReceipt(original, receipt.copyJson().put("state", state)))
        assertFalse(confirmedSettingReceipt(original, receipt.copyJson().put("commandId", "other")))
        assertFalse(confirmedSettingReceipt(original, receipt.copyJson().put("sessionId", "other")))
        assertFalse(confirmedSettingReceipt(original, receipt.copyJson().put("payload", command().put("model", "other"))))
        assertFalse(confirmedSettingReceipt(original, receipt.copyJson().put("state", "failed").put("result", obj("ok" to false, "code" to "uncertain"))))
        assertFalse(confirmedSettingReceipt(original, receipt.copyJson().put("state", "failed")))
        assertTrue(confirmedSettingReceipt(original, receipt.copyJson().put("state", "failed").put("result", obj("ok" to false, "code" to "conflict"))))
    }
    @Test fun unknownMessageRetriesNeverAllocateANewIdentity() {
        var allocations = 0
        val pending = PendingMessage("original", "current", "original input", listOf("image"), status = "failed", uncertain = true)
        val retried = PendingMessage.parse(pending.json()).forRetry { allocations++; "new" }
        assertEquals(0, allocations); assertEquals("original", retried.id); assertEquals(pending.text, retried.text); assertEquals(pending.images, retried.images)
        assertEquals("new", pending.copy(uncertain = false).forRetry { allocations++; "new" }.id); assertEquals(1, allocations)
    }
    @Test fun ordinaryStopAndQuestionActionsDoNotBecomeSettingGates() {
        assertFalse(isSettingChange(obj("op" to "interrupt", "sessionId" to "current")))
        assertFalse(isSettingChange(obj("op" to "answer", "sessionId" to "current")))
        for ((op, field) in listOf("set-model" to "model", "set-reasoning-effort" to "reasoningEffort", "set-access-mode" to "accessMode")) assertTrue(isSettingChange(obj("op" to op, field to "value", "sessionId" to "current")))
    }
}
