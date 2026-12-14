package com.webdcc.todo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.UUID

/** Null means an absent file. Read errors must throw; corrupt data may never become a blank snapshot. */
interface TodoStorage {
    suspend fun read(): String?
    suspend fun write(value: String)
}

class TodoController(
    val scope: TodoScope,
    private val storage: TodoStorage,
    private val host: TodoHost?,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val lock = Mutex()
    private val _state = MutableStateFlow(TodoState())
    val state: StateFlow<TodoState> = _state
    val canPlan: Boolean get() = host != null

    suspend fun load() = lock.withLock {
        if (_state.value.loaded) return@withLock
        try {
            val text = storage.read()
            val snapshot = if (text == null) TodoSnapshot() else withContext(Dispatchers.Default) { TodoCodec.decodeSnapshot(text) }
            // A prior request may still be executing remotely. Explicit resume uses the same requestId.
            val recovered = if (snapshot.draft?.phase == DraftPhase.REQUESTED) snapshot.copy(draft = snapshot.draft.copy(phase = DraftPhase.WAITING, message = "上次整理尚未确认结果，可以继续查看")) else snapshot
            _state.value = TodoState(loaded = true, snapshot = recovered)
        } catch (e: Exception) { fail(e, "待办读取失败，原文件已保留。请释放存储空间或导出检查后重试") }
    }

    private fun fail(e: Exception, fallback: String) {
        if (e is CancellationException) throw e
        _state.value = _state.value.copy(error = if (e is IllegalArgumentException) e.message.orEmpty() else fallback)
    }
    private suspend fun commit(next: TodoSnapshot) {
        check(_state.value.loaded) { "待办尚未成功读取，不能覆盖原文件" }
        require(next.boards.size <= TodoRules.MAX_BOARDS) { "最多保留 ${TodoRules.MAX_BOARDS} 份计划，请先删除部分计划" }
        val encoded = withContext(Dispatchers.Default) {
            next.boards.forEach { TodoRules.validate(it.plan) }
            next.draft?.plan?.let(TodoRules::validate)
            TodoCodec.encodeSnapshot(next)
        }
        storage.write(encoded)
        _state.value = _state.value.copy(snapshot = next, error = "")
    }
    private suspend fun change(block: (TodoSnapshot) -> TodoSnapshot) = lock.withLock {
        try {
            val before = _state.value.snapshot
            val after = block(before)
            if (before != after) commit(after)
        } catch (e: Exception) { fail(e, "待办保存失败，刚才的修改尚未保存，请重试") }
    }
    fun clearError() { _state.value = _state.value.copy(error = "") }
    fun openConversation(ref: ConversationRef) { host?.openConversation(ref) }
    suspend fun linkPlanningConversation(requestId: String, ref: ConversationRef) = lock.withLock {
        val snapshot = _state.value.snapshot
        val draft = snapshot.draft?.takeIf { it.requestId == requestId } ?: return@withLock
        if (draft.planningConversation != ref) commit(snapshot.copy(draft = draft.copy(planningConversation = ref)))
    }
    suspend fun attachPlanningScope(requestId: String, target: TodoScope) = lock.withLock {
        val s = _state.value.snapshot
        val d = s.draft?.takeIf { it.requestId == requestId } ?: return@withLock
        val context = d.context ?: TodoContext()
        if (context.scope != target) commit(s.copy(draft = d.copy(context = context.copy(scope = target))))
    }
    suspend fun activateDraft(id: String) = change { s ->
        require(!_state.value.busy) { "正在整理，请稍后再切换草稿" }
        if (s.draft?.id == id) return@change s
        val draft = s.pendingDrafts.find { it.id == id } ?: throw IllegalArgumentException("草稿不存在")
        s.copy(draft = draft, pendingDrafts = s.pendingDrafts.filterNot { it.id == id } + listOfNotNull(s.draft))
    }

    suspend fun startDraft(source: ConversationRef? = null) = change { s ->
        require(s.draft == null) { "已有未保存的草稿，请先继续整理或放弃草稿" }
        s.copy(draft = TodoDraft(source = source))
    }
    suspend fun updateInput(text: String) = change { s ->
        require(text.length <= TodoRules.MAX_INPUT) { "原话最多 ${TodoRules.MAX_INPUT} 字" }
        val draft = requireNotNull(s.draft)
        if (text == draft.originalText) return@change s
        require(draft.phase == DraftPhase.INPUT) { "这段原话已经提交整理，请先查看结果或放弃草稿" }
        s.copy(draft = draft.copy(originalText = text))
    }
    suspend fun discardDraft() = change { require(!_state.value.busy) { "正在整理，请稍后再放弃草稿" }; it.copy(draft = null) }
    suspend fun reviseDraft() = change { s ->
        require(!_state.value.busy) { "正在整理，请稍后再修改原话" }
        val draft = requireNotNull(s.draft)
        s.copy(draft = draft.copy(phase = DraftPhase.INPUT, plan = null, requestId = null, requestPrompt = null, planningConversation = null, message = "", context = draft.context?.copy(scope = null, legacyScopeHash = null, legacyId = null)))
    }
    suspend fun makeManualPlan(title: String) = change { s ->
        val d = requireNotNull(s.draft)
        require(d.phase == DraftPhase.INPUT)
        val plan = TodoPlan(title.trim(), items = listOf(TodoItem("t1", "新的待办")))
        TodoRules.validate(plan)
        s.copy(draft = d.copy(plan = plan, phase = DraftPhase.READY))
    }

    suspend fun organize(allowNewCommands: Boolean = true) {
        var request: PlanningRequest? = null
        lock.withLock {
            if (!_state.value.loaded || _state.value.busy) return
            try {
                require(host != null) { "请先连接 WebDCC；也可以手动添加待办" }
                val d = requireNotNull(_state.value.snapshot.draft)
                require(d.phase != DraftPhase.READY) { "请先保存或放弃当前整理结果" }
                val prompt = d.requestPrompt ?: TodoPrompt.build(d.originalText)
                val id = d.requestId ?: UUID.randomUUID().toString()
                commit(_state.value.snapshot.copy(draft = d.copy(requestId = id, requestPrompt = prompt, phase = DraftPhase.REQUESTED, message = "正在理解你的想法…")))
                _state.value = _state.value.copy(busy = true)
                request = PlanningRequest(id, scope, d.originalText, d.source, prompt, allowNewCommands, d.id)
            } catch (e: Exception) { fail(e, "无法保存整理请求，原话已保留，请重试") }
        }
        val sent = request ?: return
        try {
            val response = withContext(Dispatchers.IO) { host!!.plan(sent) }
            lock.withLock {
                val s = _state.value.snapshot
                val d = s.draft?.takeIf { it.requestId == sent.requestId } ?: return@withLock
                val next = when (response) {
                    is PlanningReply.Complete -> {
                        val parsed = try { withContext(Dispatchers.Default) { TodoCodec.parseAiReply(response.finalText) } } catch (invalid: Exception) {
                            commit(s.copy(draft = d.copy(phase = DraftPhase.WAITING, planningConversation = response.conversation, message = "整理结果需要检查，可以打开对话查看")))
                            throw invalid
                        }
                        d.copy(plan = parsed, phase = DraftPhase.READY, planningConversation = response.conversation, message = "")
                    }
                    is PlanningReply.Pending -> d.copy(phase = DraftPhase.WAITING, message = response.message.take(500), planningConversation = response.conversation ?: d.planningConversation)
                }
                commit(s.copy(draft = next))
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            lock.withLock {
                val s = _state.value.snapshot
                val d = s.draft?.takeIf { it.requestId == sent.requestId }
                if (d != null) {
                    try { commit(s.copy(draft = d.copy(phase = DraftPhase.WAITING, message = if (e is IllegalArgumentException) e.message.orEmpty().take(500) else "整理结果尚未确认；继续查看会沿用同一次请求"))) }
                    catch (write: Exception) { fail(write, "结果尚未保存，下次打开可继续查看原请求") }
                }
                fail(e, "暂时无法取得整理结果，原话已保留，请继续查看")
            }
        } finally { lock.withLock { _state.value = _state.value.copy(busy = false) } }
    }

    suspend fun editDraftPlan(plan: TodoPlan) = change { s ->
        val draft = requireNotNull(s.draft)
        require(draft.phase == DraftPhase.READY)
        s.copy(draft = draft.copy(plan = plan))
    }
    suspend fun saveDraft() = change { s ->
        val d = s.draft ?: return@change s
        require(d.phase == DraftPhase.READY)
        val plan = requireNotNull(d.plan)
        val at = clock()
        val board = TodoBoard(d.id, d.originalText, plan, at, at, d.source, d.planningConversation, d.requestId, d.context)
        // Double taps and uncertain local UI receipts cannot create a duplicate board.
        s.copy(boards = listOf(board) + s.boards.filter { it.id != d.id }, draft = null)
    }
    suspend fun updateBoard(id: String, plan: TodoPlan) = change { s ->
        require(s.boards.any { it.id == id }) { "计划不存在" }
        s.copy(boards = s.boards.map { if (it.id == id) it.copy(plan = plan, updatedAt = clock()) else it })
    }
    suspend fun toggle(boardId: String, itemId: String) = change { s ->
        s.copy(boards = s.boards.map { board -> if (board.id != boardId) board else board.copy(updatedAt = clock(), plan = board.plan.copy(items = board.plan.items.map { item ->
            if (item.id != itemId) item else item.copy(status = if (item.status == TodoStatus.DONE) TodoStatus.OPEN else TodoStatus.DONE)
        })) })
    }
    suspend fun move(boardId: String?, itemId: String, delta: Int) = change { s ->
        if (boardId == null) {
            val d = requireNotNull(s.draft)
            s.copy(draft = d.copy(plan = TodoRules.move(requireNotNull(d.plan), itemId, delta)))
        } else s.copy(boards = s.boards.map { if (it.id != boardId) it else it.copy(plan = TodoRules.move(it.plan, itemId, delta), updatedAt = clock()) })
    }
    suspend fun deleteBoard(id: String) = change { s -> s.copy(boards = s.boards.filter { it.id != id }) }
}
