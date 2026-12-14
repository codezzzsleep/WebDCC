package com.webdcc.todo

import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class WebDccTodoHostTest {
    private val scope = TodoScope("https://example.invalid", "p")
    private val request = PlanningRequest("r1", scope, "做待办", null, "fixed prompt")
    private class Journal : PlanningJournal {
        val entries = mutableMapOf<String, String>()
        override suspend fun read(requestId: String) = entries[requestId]
        override suspend fun write(requestId: String, receipt: String) { entries[requestId] = receipt }
    }
    private class Server : PlanningTransport {
        override val serverOrigin = "https://example.invalid"
        val posts = mutableListOf<JSONObject>()
        val receipts = mutableMapOf<String, String>()
        var lostAck = false
        var includeCompletion = true
        var answerKeys = true
        var wrongTurn = false
        var queued = false
        var malformedSession = false
        var includeUserEcho = false
        override suspend fun request(path: String, method: String, body: String?): PlanningHttpReply {
            if (method == "POST") {
                val command = JSONObject(body!!).getJSONObject("command")
                posts += command
                val value = if (command.getString("op") == "create-session") JSONObject().put("sessionId", "planner") else JSONObject().apply { if (!queued) put("turnId", "turn1"); put("queued", queued) }
                val result = JSONObject().put("ok", true).put("value", value)
                receipts[command.getString("clientCommandId")] = JSONObject().put("state", "completed").put("turnId", if (queued) JSONObject.NULL else "turn1").put("result", result).toString()
                if (lostAck) { lostAck = false; throw IOException("ack lost after durable receipt") }
                return PlanningHttpReply(200, result.toString())
            }
            if (path.startsWith("/api/commands/")) return receipts[path.substringAfterLast('/')]?.let { PlanningHttpReply(200, it) } ?: PlanningHttpReply(404, "{}")
            val rows = JSONArray()
            if (!path.contains("after=0")) return PlanningHttpReply(200, JSONObject().put("events", rows).toString())
            fun event(seq: Int, kind: String, data: JSONObject, key: String, turn: String = "turn1") = JSONObject().put("sessionId", if (malformedSession) "other" else "planner").put("seq", seq).put("turnId", turn).put("itemKey", key).put("kind", kind).put("data", data)
            if (includeUserEcho) rows.put(event(rows.length() + 1, "user.message", JSONObject().put("clientCommandId", posts.last().getString("clientCommandId")), "user"))
            rows.put(event(rows.length() + 1, "assistant.message", JSONObject().put("text", "intermediate commentary"), "interim"))
            rows.put(event(rows.length() + 1, "assistant.message", JSONObject().put("text", "{\"only\":\"final answer\"}"), "answer", if (wrongTurn) "other-turn" else "turn1"))
            if (includeCompletion) rows.put(event(rows.length() + 1, "turn.completed", JSONObject().put("status", "completed").apply { if (answerKeys) put("answerItemKeys", JSONArray(listOf("answer"))) }, "complete"))
            return PlanningHttpReply(200, JSONObject().put("events", rows).toString())
        }
    }
    private fun host(server: Server, journal: Journal, chosen: PlanningSelection = PlanningSelection("codex", "model-x", "high", readOnlyModeId = ":read-only")) = WebDccTodoHost(server, journal, { chosen }, {}, pollAttempts = 1, pollDelayMillis = 0)

    @Test fun `uses dedicated planning session selected model effort and exact final answer`() = runTest {
        val server = Server(); val result = host(server, Journal()).plan(request) as PlanningReply.Complete
        assertEquals("{\"only\":\"final answer\"}", result.finalText)
        assertEquals(ConversationRef("planner", "turn1"), result.conversation)
        val create = server.posts.first()
        assertEquals(":read-only", create.getString("accessMode")); assertEquals("high", create.getString("reasoningEffort")); assertEquals("model-x", create.getString("model"))
        assertEquals("fixed prompt", server.posts[1].getString("text"))
        assertEquals("planner", server.posts[1].getString("sessionId"))
    }
    @Test fun `lost creation acknowledgement is reconciled before any repeated POST`() = runTest {
        val server = Server().apply { lostAck = true }; val journal = Journal()
        try { host(server, journal).plan(request); fail() } catch (_: IOException) {}
        val response = host(server, journal).plan(request)
        assertTrue(response is PlanningReply.Complete)
        assertEquals(1, server.posts.count { it.getString("op") == "create-session" })
    }
    @Test fun `resume never sends another model request when turn identity is known`() = runTest {
        val server = Server().apply { includeCompletion = false }; val journal = Journal()
        assertTrue(host(server, journal).plan(request) is PlanningReply.Pending)
        server.includeCompletion = true
        assertTrue(host(server, journal).plan(request) is PlanningReply.Complete)
        assertEquals(1, server.posts.count { it.getString("op") == "send" })
    }
    @Test fun `does not guess answer from an assistant message in another turn`() = runTest {
        val server = Server().apply { wrongTurn = true }
        assertTrue(host(server, Journal()).plan(request) is PlanningReply.Pending)
    }
    @Test fun `does not use a streamed message when final identity is absent`() = runTest {
        val server = Server().apply { answerKeys = false }
        assertTrue(host(server, Journal()).plan(request) is PlanningReply.Pending)
    }
    @Test fun `freezes model and effort in the command journal across resume`() = runTest {
        val server = Server().apply { lostAck = true }; val journal = Journal()
        try { host(server, journal).plan(request) } catch (_: IOException) {}
        host(server, journal, PlanningSelection("codex", "different", "low", readOnlyModeId = "read-only")).plan(request)
        assertEquals("model-x", server.posts.first().getString("model")); assertEquals(2, server.posts.size)
    }
    @Test fun `refuses input mutation under an already used request identity`() = runTest {
        val server = Server(); val journal = Journal(); host(server, journal).plan(request)
        try { host(server, journal).plan(request.copy(prompt = "changed")); fail() } catch (_: IllegalArgumentException) {}
        assertEquals(2, server.posts.size)
    }
    @Test fun `refuses workspace execution permission for a planning request`() = runTest {
        val server = Server()
        try { host(server, Journal(), PlanningSelection("codex", readOnlyModeId = "workspace")).plan(request); fail() } catch (_: IllegalArgumentException) {}
        assertTrue(server.posts.isEmpty())
    }
    @Test fun `null turn receipt for queued input is resolved using matching user echo`() = runTest {
        val server = Server().apply { queued = true; includeCompletion = false }; val journal = Journal()
        assertTrue(host(server, journal).plan(request) is PlanningReply.Pending)
        server.includeCompletion = true; server.includeUserEcho = true
        val result = host(server, journal).plan(request) as PlanningReply.Complete
        assertEquals("turn1", result.conversation?.turnId)
        assertEquals(1, server.posts.count { it.getString("op") == "send" })
    }
    @Test fun `an uncertain command receipt is retained without another POST`() = runTest {
        val server = Server().apply { lostAck = true }; val journal = Journal()
        try { host(server, journal).plan(request) } catch (_: IOException) {}
        server.receipts.keys.toList().forEach { server.receipts[it] = """{"state":"uncertain","turnId":null}""" }
        assertTrue(host(server, journal).plan(request) is PlanningReply.Pending)
        assertEquals(1, server.posts.size)
    }
    @Test fun `notification result lookup cannot submit missing requests`() = runTest {
        val server = Server(); val journal = Journal()
        assertTrue(host(server, journal).plan(request.copy(allowNewCommands = false)) is PlanningReply.Pending)
        assertTrue(server.posts.isEmpty()); assertTrue(journal.entries.isEmpty())
    }
    @Test fun `notification result lookup reconciles an existing turn with GET only`() = runTest {
        val server = Server().apply { includeCompletion = false }; val journal = Journal()
        host(server, journal).plan(request)
        server.includeCompletion = true
        assertTrue(host(server, journal).plan(request.copy(allowNewCommands = false)) is PlanningReply.Complete)
        assertEquals(2, server.posts.size)
    }
    @Test fun `rejects event pages from another session`() = runTest {
        val server = Server().apply { malformedSession = true }
        try { host(server, Journal()).plan(request); fail() } catch (_: IllegalArgumentException) {}
    }
}
