package com.webdcc.todo

import java.net.URI
import java.time.LocalDate
import java.util.UUID

data class TodoScope(val serverOrigin: String, val workspaceId: String) {
    init {
        if (serverOrigin != PERSONAL_ORIGIN || workspaceId != PERSONAL_WORKSPACE) {
        val uri = URI(serverOrigin)
        require(uri.scheme in setOf("http", "https") && !uri.host.isNullOrBlank()) { "需要有效的服务器地址" }
        require(uri.rawQuery == null && uri.rawUserInfo == null && uri.rawFragment == null && uri.path.orEmpty() in setOf("", "/")) { "只保存不带凭据的服务器地址" }
        require(workspaceId.isNotBlank() && workspaceId.length <= 256)
        }
    }
    val key: String get() = "$serverOrigin\n$workspaceId"
    val isPersonal: Boolean get() = this == PERSONAL
    companion object {
        const val PERSONAL_ORIGIN = "local://todo"
        const val PERSONAL_WORKSPACE = "personal"
        val PERSONAL = TodoScope(PERSONAL_ORIGIN, PERSONAL_WORKSPACE)
    }
}

data class ConversationRef(val sessionId: String, val turnId: String? = null, val serverOrigin: String? = null, val legacyScopeHash: String? = null)
/** Historical request identity, separate from the personal collection's ownership. */
data class TodoContext(val scope: TodoScope? = null, val legacyScopeHash: String? = null, val legacyId: String? = null)
enum class TodoStatus { OPEN, DONE }
data class TodoItem(
    val id: String,
    val title: String,
    val notes: String = "",
    val dependsOn: List<String> = emptyList(),
    val dueDate: String? = null,
    val status: TodoStatus = TodoStatus.OPEN,
)
data class TodoPlan(val title: String, val summary: String = "", val items: List<TodoItem>, val questions: List<String> = emptyList())
data class TodoBoard(
    val id: String,
    val originalText: String,
    val plan: TodoPlan,
    val createdAt: Long,
    val updatedAt: Long,
    val source: ConversationRef? = null,
    val planningConversation: ConversationRef? = null,
    val planningRequestId: String? = null,
    val context: TodoContext? = null,
)
enum class DraftPhase { INPUT, REQUESTED, WAITING, READY }
data class TodoDraft(
    val id: String = UUID.randomUUID().toString(),
    val originalText: String = "",
    val source: ConversationRef? = null,
    val plan: TodoPlan? = null,
    val requestId: String? = null,
    val phase: DraftPhase = DraftPhase.INPUT,
    val planningConversation: ConversationRef? = null,
    val message: String = "",
    val requestPrompt: String? = null,
    val context: TodoContext? = null,
)
data class TodoSnapshot(val schemaVersion: Int = 1, val boards: List<TodoBoard> = emptyList(), val draft: TodoDraft? = null,
    val pendingDrafts: List<TodoDraft> = emptyList(), val legacyImports: Set<String> = emptySet())
val TodoSnapshot.allDrafts: List<TodoDraft> get() = listOfNotNull(draft) + pendingDrafts
data class TodoState(val loaded: Boolean = false, val busy: Boolean = false, val snapshot: TodoSnapshot = TodoSnapshot(), val error: String = "")

object TodoRules {
    const val MAX_TASKS = 50
    const val MAX_BOARDS = 200
    const val MAX_INPUT = 8_000
    const val MAX_REPLY_BYTES = 128 * 1024
    const val MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024

    fun validate(plan: TodoPlan) {
        require(plan.title.isNotBlank() && plan.title.length <= 100) { "计划名称需为 1–100 字" }
        require(plan.summary.length <= 2_000) { "计划说明过长" }
        require(plan.items.size in 1..MAX_TASKS) { "每份计划需要 1–$MAX_TASKS 个待办" }
        require(plan.questions.size <= 20 && plan.questions.all { it.isNotBlank() && it.length <= 500 }) { "待确认问题格式不正确" }
        val ids = plan.items.map { it.id }
        require(ids.size == ids.distinct().size) { "任务编号重复" }
        plan.items.forEach {
            require(it.id.matches(Regex("[A-Za-z0-9_-]{1,80}"))) { "任务编号格式不正确" }
            require(it.title.isNotBlank() && it.title.length <= 200) { "任务名称需为 1–200 字" }
            require(it.notes.length <= 2_000) { "任务备注过长" }
            require(it.dependsOn.size == it.dependsOn.distinct().size && it.dependsOn.all { id -> id in ids && id != it.id }) { "任务依赖不存在、重复或指向自身" }
            require(it.dueDate == null || (Regex("\\d{4}-\\d{2}-\\d{2}").matches(it.dueDate) && runCatching { LocalDate.parse(it.dueDate) }.isSuccess)) { "日期请使用 YYYY-MM-DD，或留空" }
        }
        layers(plan.items)
    }

    /** Kahn layering preserves the user's ordering within each dependency level. */
    fun layers(items: List<TodoItem>): List<List<TodoItem>> {
        val remaining = items.toMutableList()
        val seen = mutableSetOf<String>()
        val layers = mutableListOf<List<TodoItem>>()
        while (remaining.isNotEmpty()) {
            val level = remaining.filter { item -> item.dependsOn.all { it in seen } }
            require(level.isNotEmpty()) { "任务依赖形成循环，请调整先后关系" }
            layers += level
            seen += level.map { it.id }
            remaining.removeAll(level.toSet())
        }
        return layers
    }

    fun remove(plan: TodoPlan, itemId: String): TodoPlan = plan.copy(items = plan.items.filter { it.id != itemId }.map { it.copy(dependsOn = it.dependsOn - itemId) })
    fun move(plan: TodoPlan, itemId: String, delta: Int): TodoPlan {
        val items = plan.items.toMutableList()
        val from = items.indexOfFirst { it.id == itemId }
        require(from >= 0) { "待办不存在" }
        val target = (from + delta).coerceIn(0, items.lastIndex)
        items.add(target, items.removeAt(from))
        return plan.copy(items = items)
    }
}
