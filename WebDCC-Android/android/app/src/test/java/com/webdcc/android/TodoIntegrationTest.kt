package com.webdcc.android

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject

class TodoIntegrationTest {
    private fun state(mode: JSONObject = obj("id" to ":read-only", "allowed" to true, "implemented" to true)) = AppState(
        route = "todo", connection = "online", address = "https://fixture.invalid", projectId = "w", selection = Selection("codex", null, "native-model", "workspace", "high", true),
        agents = listOf(AgentInfo("codex", obj("installed" to true, "accessModes" to JSONArray(listOf(mode)), "models" to JSONArray(listOf(obj("id" to "native-model", "reasoningEfforts" to JSONArray(listOf("low", "high")))))))),
        sessionId = "unrelated-chat", tasks = mapOf("unrelated-chat" to Task("unrelated-chat", obj("agent" to "claude-code", "model" to "other-model"))),
    )
    @Test fun `generic release contains no default connection or session`() {
        assertEquals("", BuildConfig.DEFAULT_LAUNCH_URL); assertEquals("", BuildConfig.DEFAULT_SESSION_ID); assertEquals("", BuildConfig.DEFAULT_PRESET_ID)
        assertNull(StartupPreset.parse(BuildConfig.DEFAULT_LAUNCH_URL, BuildConfig.DEFAULT_SESSION_ID, BuildConfig.DEFAULT_PRESET_ID))
    }
    @Test fun `todo model configuration uses selected model and effort instead of last viewed chat`() {
        val s = state(); assertTrue(s.configuresSelection)
        val chosen = todoPlanningSelection(s)
        assertEquals("codex", chosen.agent); assertEquals("native-model", chosen.model); assertEquals("high", chosen.reasoningEffort); assertEquals(":read-only", chosen.readOnlyModeId)
        assertTrue("high" in s.currentReasoningChoices().values)
    }
    @Test fun `forbidden native planning permission cannot fall back to workspace execution`() {
        try { todoPlanningSelection(state(obj("id" to ":read-only", "allowed" to false))); fail() } catch (_: IllegalArgumentException) {}
        try { todoPlanningSelection(state(obj("id" to "workspace", "allowed" to true))); fail() } catch (_: IllegalArgumentException) {}
    }
    @Test fun `offline creation keeps local data and cannot submit a fresh plan`() {
        try { todoPlanningSelection(state().copy(connection = "offline")); fail() } catch (_: IllegalArgumentException) {}
    }
    @Test fun `existing chat retains its own model and reasoning context`() {
        assertFalse(state().copy(route = "chat").configuresSelection)
        assertTrue(state().copy(route = "new").configuresSelection)
    }
    @Test fun `native planning chooses an available adapter workspace without requiring a Todo selection`() {
        val open=Project("open","Open","/fixture")
        val s=state().copy(projectId="",projects=listOf(open))
        assertEquals(open,todoPlanningWorkspace(s))
        assertEquals("native-model",todoPlanningSelection(s).model)
        val archived=Project("old","Old","/fixture/old",true)
        assertEquals(open,todoPlanningWorkspace(s.copy(projectId="old",projects=listOf(archived,open))))
        assertNull(todoPlanningWorkspace(s.copy(projects=listOf(archived))))
    }
    @Test fun `foreground suppression follows visible planning session without hiding unrelated tasks`() {
        assertEquals("", state().visibleSessionId)
        val viewed = state().copy(todoVisiblePlanId = "plan", todoVisiblePlanningSessionId = "planning-session")
        assertEquals("", viewed.visibleSessionId) // Todo uses bounded result polling, never a hidden body subscription.
        assertEquals("unrelated-chat", viewed.copy(route = "chat").visibleSessionId)
        assertEquals("", viewed.copy(route = "home").visibleSessionId)
        assertEquals("", viewed.copy(todoVisiblePlanId = null).visibleSessionId)
    }
}
