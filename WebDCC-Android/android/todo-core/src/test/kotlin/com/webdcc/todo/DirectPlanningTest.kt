package com.webdcc.todo

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class DirectPlanningTest {
    private val plan = """{"schemaVersion":1,"title":"发布准备","tasks":[{"id":"t1","title":"确认需求","dependsOn":[]}],"questions":[]}"""
    private val config = DirectModelConfig(baseUrl = "https://models.example.test", apiKey = "secret-test-key", model = "chosen-model")
    private val request = PlanningRequest("request-1", TodoScope("https://webdcc.example.test", "project-1"), "原话", null, "prompt", draftId = "draft-1")
    private fun response(text: String = plan) = PlanningHttpReply(200, JSONObject().put("choices", JSONArray().put(JSONObject().put("finish_reason", "stop").put("message", JSONObject().put("content", text)))).toString())
    private class Memory : DirectJobStore {
        val values = mutableMapOf<String, String>(); var reject = false
        override suspend fun read(key: String) = values[key]?.let(DirectJob::parse)
        override suspend fun write(job: DirectJob) { if (reject) throw IOException("full"); values[job.key] = job.json() }
    }
    private fun invalid(block: () -> Unit) { try { block(); fail("expected rejection") } catch (_: IllegalArgumentException) {} }
    @Test fun `personal Todo can use either model protocol without any WebDCC workspace`() = runTest {
        for (protocol in DirectProtocol.entries) {
            val memory=Memory();var calls=0
            val personal=request.copy(requestId="personal-${protocol.name}",scope=TodoScope.PERSONAL)
            val engine=DirectPlanningEngine(memory,DirectApiTransport { _, headers, body ->
                calls++;assertFalse(headers.keys.any{it.equals("Cookie",true)})
                assertFalse(JSONObject(body).has("workspaceId"))
                if(protocol==DirectProtocol.OPENAI) response() else PlanningHttpReply(200,JSONObject().put("stop_reason","end_turn").put("content",JSONArray().put(JSONObject().put("type","text").put("text",plan))).toString())
            })
            val job=engine.prepare(personal,config.copy(protocol=protocol))
            assertTrue(memory.read(job.key)!!.scope.isPersonal)
            assertEquals(DirectJobState.SUCCEEDED,engine.execute(job.key).state)
            assertEquals("发布准备",TodoCodec.parseAiReply(memory.read(job.key)!!.result).title)
            assertEquals(1,calls)
        }
    }
    @Test fun `cache maintenance never removes active calls or the current unsaved request`() {
        val job = DirectJob(request.requestId, request.scope, "draft-1", "hash", request.prompt, config, 1)
        val empty = TodoSnapshot()
        assertFalse(job.cacheMayDiscard(empty)); assertFalse(job.copy(state = DirectJobState.IN_FLIGHT).cacheMayDiscard(empty))
        val current = empty.copy(draft = TodoDraft("draft-1", "原话", requestId = request.requestId))
        for (state in listOf(DirectJobState.SUCCEEDED, DirectJobState.FAILED, DirectJobState.UNKNOWN)) assertFalse(job.copy(state = state).cacheMayDiscard(current))
    }
    @Test fun `saved results and abandoned requests can leave the bounded cache without changing Todo data`() {
        val job = DirectJob(request.requestId, request.scope, "draft-1", "hash", request.prompt, config, 1, state = DirectJobState.SUCCEEDED, result = plan)
        val board = TodoBoard("draft-1", "原话", TodoCodec.parseAiReply(plan), 1, 1, planningRequestId = request.requestId)
        val saved = TodoSnapshot(boards = listOf(board))
        assertTrue(job.cacheMayDiscard(saved)); assertEquals(plan, job.result); assertEquals("发布准备", saved.boards.single().plan.title)
        assertTrue(job.cacheMayDiscard(TodoSnapshot(draft = TodoDraft("draft-1", "修改原话", requestId = "new-request"))))
    }
    @Test fun `base URLs and full paths preserve gateway prefixes without duplicated versions`() {
        for ((base, expected) in listOf("https://models.example.test" to "https://models.example.test/v1/chat/completions", "https://models.example.test/v1/" to "https://models.example.test/v1/chat/completions", "https://models.example.test/proxy/v1" to "https://models.example.test/proxy/v1/chat/completions", "https://models.example.test/proxy/v1/chat/completions" to "https://models.example.test/proxy/v1/chat/completions")) {
            assertEquals(expected, config.copy(baseUrl = base).endpoint())
        }
        assertEquals("https://models.example.test/v1/messages", config.copy(protocol = DirectProtocol.ANTHROPIC).endpoint())
    }
    @Test fun `credentials in URLs and mismatched endpoint formats are refused`() {
        for (url in listOf("file:///tmp/key", "https://name:password@models.example.test", "https://models.example.test?key=secret", "https://models.example.test/#fragment", "https://models.example.test/v1/messages", "https://models.example.test/v1/responses")) invalid { config.copy(baseUrl = url).validate() }
        invalid { config.copy(apiKey = "secret\nheader").validate() }
        invalid { config.copy(model = "").validate() }
    }
    @Test fun `OpenAI sends the chosen model and optional effort without tools or forced legacy token parameters`() {
        val body = JSONObject(DirectApiProtocol.body(config.copy(effort = "ultra"), "原话"))
        assertEquals("chosen-model", body.getString("model")); assertEquals("ultra", body.getString("reasoning_effort"))
        assertEquals("原话", body.getJSONArray("messages").getJSONObject(0).getString("content"))
        assertFalse(body.has("max_tokens")); assertFalse(body.has("max_completion_tokens")); assertFalse(body.has("tools"))
        assertEquals("Bearer secret-test-key", DirectApiProtocol.headers(config)["Authorization"])
        assertFalse(DirectApiProtocol.headers(config).keys.any { it.equals("Cookie", true) })
        val limited = JSONObject(DirectApiProtocol.body(config.copy(maxTokens = 2048, outputLimitField = OutputLimitField.MAX_COMPLETION_TOKENS), "x"))
        assertEquals(2048, limited.getInt("max_completion_tokens")); assertFalse(limited.has("max_tokens"))
    }
    @Test fun `Anthropic has its own authentication messages and thinking body`() {
        val c = config.copy(protocol = DirectProtocol.ANTHROPIC, thinking = AnthropicThinking.BUDGET, thinkingBudget = 2048, effort = "high")
        val body = JSONObject(DirectApiProtocol.body(c, "prompt"))
        assertEquals(8192, body.getInt("max_tokens")); assertEquals(2048, body.getJSONObject("thinking").getInt("budget_tokens"))
        assertEquals("high", body.getJSONObject("output_config").getString("effort")); assertFalse(body.has("reasoning_effort"))
        assertEquals("secret-test-key", DirectApiProtocol.headers(c)["x-api-key"])
        assertEquals("2023-06-01", DirectApiProtocol.headers(c)["anthropic-version"])
        assertEquals("Bearer secret-test-key", DirectApiProtocol.headers(c.copy(auth = DirectAuth.BEARER))["Authorization"])
        assertEquals("adaptive", JSONObject(DirectApiProtocol.body(c.copy(thinking = AnthropicThinking.ADAPTIVE), "x")).getJSONObject("thinking").getString("type"))
        invalid { c.copy(maxTokens = 2048).validate() }
    }
    @Test fun `response extraction ignores reasoning blocks and accepts only a valid plan`() {
        val c = config.copy(protocol = DirectProtocol.ANTHROPIC)
        val body = JSONObject().put("stop_reason", "end_turn").put("content", JSONArray().put(JSONObject().put("type", "thinking").put("thinking", "not a plan"))
            .put(JSONObject().put("type", "text").put("text", plan))).toString()
        assertEquals(plan, DirectApiProtocol.result(c, PlanningHttpReply(200, body)))
        assertEquals(plan, DirectApiProtocol.result(config, response()))
        invalid { DirectApiProtocol.result(config, response("not json")) }
        invalid { DirectApiProtocol.result(config, PlanningHttpReply(200, "{}")) }
        invalid { DirectApiProtocol.result(config, PlanningHttpReply(200, response().body.replace("stop", "length"))) }
    }
    @Test fun `provider errors expose the HTTP reason but redact API keys`() {
        try { DirectApiProtocol.result(config, PlanningHttpReply(401, """{"error":{"message":"bad secret-test-key"}}""")); fail() }
        catch (e: IllegalArgumentException) { assertTrue(e.message!!.contains("401")); assertFalse(e.message!!.contains(config.apiKey)) }
        assertFalse(config.toString().contains(config.apiKey))
        invalid { DirectApiProtocol.result(config, PlanningHttpReply(200, "x".repeat(DirectApiProtocol.MAX_HTTP_BYTES + 1))) }
    }
    @Test fun `double submission and changing the settings never create a second POST for the same request`() = runTest {
        val memory = Memory(); val entered = CompletableDeferred<Unit>(); val finish = CompletableDeferred<Unit>(); var calls = 0
        val engine = DirectPlanningEngine(memory, DirectApiTransport { _, headers, _ -> calls++; assertEquals("Bearer secret-test-key", headers["Authorization"]); entered.complete(Unit); finish.await(); response() })
        val job = engine.prepare(request, config)
        val first = async { engine.execute(job.key) }; entered.await()
        assertEquals(DirectJobState.IN_FLIGHT, engine.execute(job.key).state)
        val frozen = engine.prepare(request, config.copy(model = "new-model", apiKey = "new-key")); assertEquals(config.model, frozen.config.model)
        finish.complete(Unit); assertEquals(DirectJobState.SUCCEEDED, first.await().state)
        assertEquals(DirectJobState.SUCCEEDED, engine.execute(job.key).state); assertEquals(1, calls)
        assertEquals("", memory.read(job.key)!!.config.apiKey)
    }
    @Test fun `connection failure and process recovery keep uncertainty without replaying a paid request`() = runTest {
        val memory = Memory(); var calls = 0
        val engine = DirectPlanningEngine(memory, DirectApiTransport { _, _, _ -> calls++; throw IOException("connection lost after send") })
        val job = engine.prepare(request, config)
        assertEquals(DirectJobState.UNKNOWN, engine.execute(job.key).state)
        assertEquals(DirectJobState.UNKNOWN, engine.execute(job.key).state); assertEquals(1, calls)
        memory.write(job.copy(state = DirectJobState.IN_FLIGHT))
        val recovered = DirectPlanningEngine(memory, DirectApiTransport { _, _, _ -> fail("must not call"); response() }).recoverInterrupted(job.key)
        assertEquals(DirectJobState.UNKNOWN, recovered.state); assertEquals("", recovered.config.apiKey)
    }
    @Test fun `local persistence failure prevents the network request`() = runTest {
        val memory = Memory(); val engine = DirectPlanningEngine(memory, DirectApiTransport { _, _, _ -> fail("must not call"); response() })
        val job = engine.prepare(request, config); memory.reject = true
        try { engine.execute(job.key); fail() } catch (_: IOException) {}
        memory.reject = false; assertEquals(DirectJobState.PREPARED, memory.read(job.key)!!.state)
    }
    @Test fun `a new command cannot be created by notification recovery`() = runTest {
        val engine = DirectPlanningEngine(Memory(), DirectApiTransport { _, _, _ -> fail("must not call"); response() })
        try { engine.prepare(request.copy(allowNewCommands = false), config); fail() } catch (_: IllegalArgumentException) {}
    }
    @Test fun `request identity is scoped and different content cannot reuse its receipt`() = runTest {
        val memory = Memory(); val engine = DirectPlanningEngine(memory, DirectApiTransport { _, _, _ -> response() })
        val one = engine.prepare(request, config)
        val two = engine.prepare(request.copy(scope = TodoScope(request.scope.serverOrigin, "project-2")), config)
        assertNotEquals(one.key, two.key)
        try { engine.prepare(request.copy(prompt = "changed"), config); fail() } catch (_: IllegalArgumentException) {}
    }
    @Test fun `completed direct calls cache a valid result and claim notification once`() = runTest {
        val memory = Memory(); val engine = DirectPlanningEngine(memory, DirectApiTransport { _, _, _ -> response() })
        val job = engine.prepare(request, config)
        assertNull(engine.claimAlert(job.key)); engine.execute(job.key)
        assertNotNull(engine.claimAlert(job.key)); assertNull(engine.claimAlert(job.key))
        assertEquals(plan, memory.read(job.key)!!.result)
    }
    @Test fun `direct plans save and restore without a fabricated WebDCC conversation`() = runTest {
        var text: String? = null
        val storage = object : TodoStorage { override suspend fun read() = text; override suspend fun write(value: String) { text = value } }
        val host = object : TodoHost { override suspend fun plan(request: PlanningRequest) = PlanningReply.Complete(plan); override fun openConversation(conversation: ConversationRef) {} }
        val controller = TodoController(request.scope, storage, host)
        controller.load(); controller.startDraft(); controller.updateInput("原话"); controller.organize(); controller.saveDraft()
        val saved = TodoCodec.decodeSnapshot(text!!).boards.single()
        assertNull(saved.planningConversation); assertNotNull(saved.planningRequestId); assertEquals("确认需求", saved.plan.items.single().title)
    }
}
