package com.webdcc.android

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import okio.BufferedSource
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class UpgradeCompatibilityTest {
    private fun e(seq: Long, turn: String, kind: String, data: org.json.JSONObject = obj()) = Event("session", seq, turn, "e-$seq", kind, data)
    @Test fun `shared provider defaults stay scoped to their agent and appear in its model choices`() {
        val provider = Provider("shared", obj("source" to "manual", "models" to JSONArray(listOf("common")),
            "nativeDefaults" to obj("codex" to "codex-native", "claude-code" to "claude-native")))
        assertEquals("codex-native", provider.nativeDefaultFor("codex")); assertEquals("claude-native", provider.nativeDefaultFor("claude-code"))
        assertEquals(listOf("common", "codex-native"), provider.modelsFor("codex")); assertEquals(listOf("common", "claude-native"), provider.modelsFor("claude-code"))
        assertTrue(provider.isNativeDefaultFor("codex")); assertTrue(provider.isNativeDefaultFor("claude-code")); assertFalse(provider.isNativeDefaultFor("dsh"))
    }
    @Test fun `legacy native defaults do not leak into another agent and explicit empty scoped defaults win`() {
        val raw = obj("source" to "codex-config", "nativeDefault" to true, "nativeDefaultModel" to "legacy", "models" to JSONArray())
        val provider = Provider("legacy", raw)
        assertTrue(provider.isNativeDefaultFor("codex")); assertFalse(provider.isNativeDefaultFor("claude-code"))
        assertEquals(listOf("legacy"), provider.modelsFor("codex")); assertTrue(provider.modelsFor("claude-code").isEmpty())
        val explicit = Provider("legacy", raw.copyJson().put("nativeDefaults", obj("codex" to "")))
        assertEquals("", explicit.nativeDefaultFor("codex")); assertTrue(explicit.modelsFor("codex").isEmpty())
    }
    @Test fun `Stop binds to the running turn instead of an optimistic queued message`() {
        val events = listOf(e(1, "A", "user.message"), e(2, "A", "turn.started"), e(3, "B", "user.message"))
        val s = AppState(sessionId = "session", threads = mapOf("session" to ThreadData(events)))
        val stop = stopRequest(s, 123)!!
        assertEquals("A", stop.getString("expectedTurnId")); assertEquals(123, stop.getLong("createdAt"))
        val next = s.copy(threads = mapOf("session" to ThreadData(events + e(4, "A", "turn.completed", obj("status" to "completed")) + e(5, "B", "turn.started"))))
        assertEquals("B", stopRequest(next)!!.getString("expectedTurnId"))
        assertEquals("A", stop.getString("expectedTurnId"))
    }
    @Test fun `unknown turns cannot become session-wide Stop commands`() {
        val s = AppState(sessionId = "session", tasks = mapOf("session" to Task("session", obj("status" to "running"))))
        assertNull(stopRequest(s)); assertNull(stopRequest(s.copy(threads = mapOf("session" to ThreadData(listOf(e(1, "queued", "user.message")))))))
        val live = e(0, "active", "command", obj("status" to "running"))
        assertEquals("active", stopRequest(s.copy(threads = mapOf("session" to ThreadData(hot = mapOf("live" to live)))))!!.getString("expectedTurnId"))
    }
    private fun providerState() = AppState(address = "https://one.example.test", agents = listOf(AgentInfo("codex", obj("models" to JSONArray(listOf(obj("id" to "same", "reasoningEfforts" to JSONArray(listOf("wrong-global")))))))),
        providers = listOf(Provider("one", obj("id" to "one", "baseUrl" to "https://models-one.test", "models" to JSONArray(listOf("same")))), Provider("two", obj("id" to "two", "models" to JSONArray(listOf("same"))))))
    @Test fun `Provider-scoped capabilities never borrow a same-name model from another source`() {
        var s = providerState(); assertTrue(s.reasoningFor("codex", "one", "same").values.isEmpty())
        s = s.copy(modelCatalogs = mapOf(s.modelCatalogKey("codex", "one") to listOf(obj("id" to "same", "reasoningEfforts" to JSONArray(listOf("low", "ultra")), "defaultReasoningEffort" to "ultra")),
            s.modelCatalogKey("codex", "two") to listOf(obj("id" to "same", "reasoningEfforts" to JSONArray(listOf("high"))))))
        assertEquals(listOf("low", "ultra"), s.reasoningFor("codex", "one", "same").values)
        assertEquals("ultra", s.reasoningFor("codex", "one", "same").default)
        assertEquals(listOf("high"), s.reasoningFor("codex", "two", "same").values)
        assertTrue(s.copy(address = "https://other.example.test").reasoningFor("codex", "one", "same").values.isEmpty())
    }
    @Test fun `explicit empty effort lists remain authoritative and endpoint edits invalidate the catalogue`() {
        var s = providerState(); val key = s.modelCatalogKey("codex", "one")
        val catalogue = mapOf(key to listOf(obj("id" to "same", "reasoningEfforts" to JSONArray(listOf("ultra")))))
        s = s.copy(modelCatalogs = catalogue)
        val changed = s.providers[0].raw.copyJson().put("baseUrl", "https://updated.test")
        assertNotEquals(key, s.copy(providers = listOf(Provider("one", changed))).modelCatalogKey("codex", "one"))
        val explicit = s.providers[0].raw.copyJson().put("modelDetails", JSONArray(listOf(obj("id" to "same", "reasoningEfforts" to JSONArray()))))
        val withEmpty = s.copy(providers = listOf(Provider("one", explicit)))
        val current = withEmpty.copy(modelCatalogs = mapOf(withEmpty.modelCatalogKey("codex", "one") to catalogue.getValue(key)))
        assertTrue(current.reasoningFor("codex", "one", "same").values.isEmpty())
    }
    @Test fun `workspace archive state is optional on older servers and retained on newer ones`() {
        assertFalse(Project.parse(obj("id" to "p", "name" to "P", "path" to "/p")).archived)
        val project = Project.parse(obj("id" to "p", "name" to "P", "path" to "/p", "archived" to true, "sessionCount" to 3))
        assertTrue(project.archived); assertEquals(3, project.sessionCount); assertTrue(project.displayName.contains("已归档"))
        assertNull(Project.parse(obj("sessionCount" to null)).sessionCount)
    }
    @Test fun `large text paging preserves every character without splitting surrogate pairs`() {
        val text = "a".repeat(15999) + "😀" + "x\n".repeat(500)
        var start = 0; val chunks = mutableListOf<String>()
        while (start < text.length) { val end = contentPageEnd(text, start); assertTrue(end > start); assertTrue(end - start <= 16000); chunks += text.substring(start, end); start = end }
        assertEquals(text, chunks.joinToString("")); assertFalse(chunks.first().last().isHighSurrogate())
        assertTrue(chunks.drop(1).all { it.count { c -> c == '\n' } <= 180 })
    }
    @Test fun `retained conversations and cached event bytes are bounded while keeping the active one`() {
        val threads = (1..8).associate { id -> "s$id" to ThreadData((1..300).map { e(it.toLong(), "turn", "assistant.message", obj("text" to "x".repeat(50))) }) }
        val retained = retainRecentThreads(threads, "s1")
        assertEquals(4, retained.size); assertTrue("s1" in retained)
        val cached = cachedThreads(retained, "s1", budget = 1000)
        assertTrue(cached.length() <= 4)
        assertTrue(cached.getJSONObject(0).optBoolean("hasMore")); assertEquals("s1", cached.getJSONObject(0).getString("sessionId"))
        assertEquals(300, threads.getValue("s1").events.size)
    }
    @Test fun `known-large and chunked response bodies fail before unbounded decoding`() {
        try { ResponseLimits.read("x".repeat(40).toResponseBody("application/json".toMediaType()), false, 32); fail() }
        catch (e: ApiError) { assertEquals("response-too-large", e.code); assertFalse(e.uncertain) }
        val chunked = object : ResponseBody() {
            override fun contentType() = "application/json".toMediaType()
            override fun contentLength() = -1L
            override fun source(): BufferedSource = Buffer().writeUtf8("x".repeat(40))
        }
        try { ResponseLimits.read(chunked, true, 32); fail() }
        catch (e: ApiError) { assertTrue(e.uncertain) }
    }
}
