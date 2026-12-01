package com.webdcc.todo

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class TodoTest {
    private val scope = TodoScope("https://example.invalid", "workspace-1")
    private val answer = """{"schemaVersion":1,"title":"发布手机待办","summary":"先梳理，再实现","tasks":[{"id":"a","title":"确认交互","notes":"保留原话","dependsOn":[],"dueDate":null},{"id":"b","title":"实现待办","notes":"","dependsOn":["a"],"dueDate":"2026-11-23"}],"questions":[]}"""
    private val plan get() = TodoCodec.parseAiReply(answer)
    private class Memory : TodoStorage {
        var content: String? = null
        var broken = false
        var writes = 0
        override suspend fun read() = content
        override suspend fun write(value: String) { if (broken) throw IOException("disk full"); writes++; content = value }
    }
    private class Host(val response: suspend (PlanningRequest) -> PlanningReply) : TodoHost {
        val requests = mutableListOf<PlanningRequest>()
        override suspend fun plan(request: PlanningRequest): PlanningReply { requests += request; return response(request) }
        override fun openConversation(conversation: ConversationRef) {}
    }
    private fun assertInvalid(block: () -> Unit) { try { block(); fail("Expected invalid input") } catch (_: IllegalArgumentException) {} }

    @Test fun `understands complete structured result including real dependencies`() {
        assertEquals(listOf("a"), plan.items[1].dependsOn)
        assertEquals(listOf(listOf("a"), listOf("b")), TodoRules.layers(plan.items).map { layer -> layer.map { it.id } })
    }
    @Test fun `accepts an entire JSON fence`() { assertEquals(plan, TodoCodec.parseAiReply("```json\n$answer\n```")) }
    @Test fun `rejects explanatory text and partial streams`() {
        assertInvalid { TodoCodec.parseAiReply("计划如下：$answer") }
        assertInvalid { TodoCodec.parseAiReply(answer.dropLast(1)) }
    }
    @Test fun `AI cannot mark a task done`() {
        val data = JSONObject(answer); data.getJSONArray("tasks").getJSONObject(0).put("status", "DONE")
        assertEquals(TodoStatus.OPEN, TodoCodec.parseAiReply(data.toString()).items.first().status)
    }
    @Test fun `rejects missing references`() { assertInvalid { TodoRules.validate(plan.copy(items = listOf(plan.items[1]))) } }
    @Test fun `rejects circular dependencies`() { assertInvalid { TodoRules.validate(plan.copy(items = listOf(plan.items[0].copy(dependsOn = listOf("b")), plan.items[1]))) } }
    @Test fun `rejects duplicate task identifiers`() { assertInvalid { TodoRules.validate(plan.copy(items = listOf(plan.items[0], plan.items[0]))) } }
    @Test fun `rejects invalid calendar dates`() { assertInvalid { TodoRules.validate(plan.copy(items = listOf(plan.items[0].copy(dueDate = "2026-02-30")))) } }
    @Test fun `bounds AI output before parsing`() { assertInvalid { TodoCodec.parseAiReply("中".repeat(TodoRules.MAX_REPLY_BYTES)) } }
    @Test fun `bounds parser depth before recursively parsing untrusted model output`() { assertInvalid { TodoCodec.parseAiReply("{\"x\":" + "[".repeat(80) + "0" + "]".repeat(80) + "}") } }
    @Test fun `escaped quotes and braces in task content are harmless`() {
        val data = JSONObject(answer); data.getJSONArray("tasks").getJSONObject(0).put("notes", "code { [ \\\"quoted\\\" ] }")
        assertTrue(TodoCodec.parseAiReply(data.toString()).items.first().notes.contains("quoted"))
    }
    @Test fun `refuses credentials in a storage scope`() { assertInvalid { TodoScope("https://example.invalid/?token=secret", "p") } }
    @Test fun `removing a task removes only its dependency references`() {
        val next = TodoRules.remove(plan, "a")
        assertEquals(listOf("b"), next.items.map { it.id }); assertTrue(next.items.single().dependsOn.isEmpty())
    }
    @Test fun `manual ordering is independent of dependency ordering`() {
        val next = TodoRules.move(plan, "b", -1)
        assertEquals(listOf("b", "a"), next.items.map { it.id }); assertEquals(listOf("a"), next.items.first().dependsOn)
        assertEquals(listOf(listOf("a"), listOf("b")), TodoRules.layers(next.items).map { level -> level.map { it.id } })
    }
    @Test fun `snapshot round trip preserves original text source statuses and pending request`() {
        val board = TodoBoard("board", "原话", plan.copy(items = plan.items.map { it.copy(status = TodoStatus.DONE) }), 1, 2, ConversationRef("source"), ConversationRef("planner", "turn"))
        val snapshot = TodoSnapshot(boards = listOf(board), draft = TodoDraft(originalText = "下一个", phase = DraftPhase.WAITING, requestId = "request", requestPrompt = "frozen prompt"))
        assertEquals(snapshot, TodoCodec.decodeSnapshot(TodoCodec.encodeSnapshot(snapshot)))
    }
    @Test fun `future snapshot version is refused`() { assertInvalid { TodoCodec.decodeSnapshot("""{"schemaVersion":2,"boards":[]}""") } }
    @Test fun `cannot overwrite an unreadable snapshot`() = runTest {
        val memory = Memory().apply { content = "broken" }
        val c = TodoController(scope, memory, null)
        c.load(); c.startDraft()
        assertFalse(c.state.value.loaded); assertEquals(0, memory.writes); assertEquals("broken", memory.content)
    }
    @Test fun `failed write leaves visible persisted state unchanged`() = runTest {
        val memory = Memory(); val c = TodoController(scope, memory, null)
        c.load(); c.startDraft(); val before = c.state.value.snapshot
        memory.broken = true; c.updateInput("新原话")
        assertEquals(before, c.state.value.snapshot); assertTrue(c.state.value.error.isNotBlank())
    }
    @Test fun `must durably store request before contacting AI`() = runTest {
        val memory = Memory(); val host = Host { PlanningReply.Complete(answer, ConversationRef("p")) }
        val c = TodoController(scope, memory, host); c.load(); c.startDraft(); c.updateInput("做个待办")
        memory.broken = true; c.organize()
        assertTrue(host.requests.isEmpty()); assertFalse(c.state.value.busy)
    }
    @Test fun `AI draft is never automatically saved as a board`() = runTest {
        val memory = Memory(); val host = Host { PlanningReply.Complete(answer, ConversationRef("planner", "t")) }
        val c = TodoController(scope, memory, host); c.load(); c.startDraft(ConversationRef("source")); c.updateInput("原话"); c.organize()
        assertTrue(c.state.value.snapshot.boards.isEmpty()); assertEquals(DraftPhase.READY, c.state.value.snapshot.draft!!.phase)
        c.saveDraft(); c.saveDraft()
        assertEquals(1, c.state.value.snapshot.boards.size)
        assertEquals(ConversationRef("source"), c.state.value.snapshot.boards.single().source)
        assertEquals(ConversationRef("planner", "t"), c.state.value.snapshot.boards.single().planningConversation)
    }
    @Test fun `restart and resume reconciles same request and frozen prompt`() = runTest {
        val memory = Memory(); val host = Host { PlanningReply.Pending("等待中") }
        val first = TodoController(scope, memory, host); first.load(); first.startDraft(); first.updateInput("明天做任务"); first.organize()
        val second = TodoController(scope, memory, host); second.load(); second.organize()
        assertEquals(host.requests[0], host.requests[1]); assertEquals(2, host.requests.size)
    }
    @Test fun `a persisted in-flight request is not automatically resent on load`() = runTest {
        val memory = Memory().apply { content = TodoCodec.encodeSnapshot(TodoSnapshot(draft = TodoDraft(originalText = "原话", requestId = "id", phase = DraftPhase.REQUESTED))) }
        val host = Host { error("must not submit") }; val c = TodoController(scope, memory, host); c.load()
        assertTrue(host.requests.isEmpty()); assertEquals(DraftPhase.WAITING, c.state.value.snapshot.draft!!.phase)
    }
    @Test fun `duplicate organize taps submit only once concurrently`() = runTest {
        val gate = CompletableDeferred<Unit>(); val started = CompletableDeferred<Unit>(); val host = Host { started.complete(Unit); gate.await(); PlanningReply.Complete(answer, ConversationRef("p")) }
        val c = TodoController(scope, Memory(), host); c.load(); c.startDraft(); c.updateInput("原话")
        val running = launch { c.organize() }; started.await(); c.organize()
        assertEquals(1, host.requests.size); gate.complete(Unit); running.join()
    }
    @Test fun `invalid AI answer preserves input and request identity for investigation`() = runTest {
        val host = Host { PlanningReply.Complete("not json", ConversationRef("planner")) }
        val c = TodoController(scope, Memory(), host); c.load(); c.startDraft(); c.updateInput("重要原话"); c.organize()
        assertEquals("重要原话", c.state.value.snapshot.draft!!.originalText)
        assertEquals(DraftPhase.WAITING, c.state.value.snapshot.draft!!.phase)
        assertTrue(c.state.value.snapshot.boards.isEmpty()); assertTrue(c.state.value.error.isNotBlank())
        assertEquals(ConversationRef("planner"), c.state.value.snapshot.draft!!.planningConversation)
    }
    @Test fun `manual creation and completion survive reload`() = runTest {
        val memory = Memory(); val c = TodoController(scope, memory, null); c.load(); c.startDraft(); c.makeManualPlan("手动计划"); c.saveDraft()
        val board = c.state.value.snapshot.boards.single(); c.toggle(board.id, "t1")
        val reopened = TodoController(scope, memory, null); reopened.load()
        assertEquals(TodoStatus.DONE, reopened.state.value.snapshot.boards.single().plan.items.single().status)
    }
}
