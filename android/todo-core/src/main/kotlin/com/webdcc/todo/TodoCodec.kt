package com.webdcc.todo

import org.json.JSONArray
import org.json.JSONObject
import java.nio.charset.StandardCharsets

/** One bounded schema shared by AI drafts and persisted data. Never salvage partial streamed JSON. */
object TodoCodec {
    fun parseAiReply(reply: String): TodoPlan {
        require(reply.toByteArray(StandardCharsets.UTF_8).size <= TodoRules.MAX_REPLY_BYTES) { "整理结果过长，请缩小需求后重试" }
        val trimmed = reply.trim()
        val text = if (trimmed.startsWith("```")) {
            val lines = trimmed.lines()
            require(lines.first() in setOf("```json", "```") && lines.last() == "```") { "整理结果不是完整 JSON" }
            lines.drop(1).dropLast(1).joinToString("\n")
        } else trimmed
        require(text.startsWith("{") && text.endsWith("}")) { "整理结果格式不正确，原话已保留" }
        guardJson(text)
        val data = JSONObject(text)
        require(data.getInt("schemaVersion") == 1) { "暂不支持这份整理结果" }
        // AI cannot mark tasks complete or supply application/session identities.
        return parsePlan(data, allowStatus = false).also(TodoRules::validate)
    }

    fun encodeSnapshot(snapshot: TodoSnapshot): String = JSONObject().apply {
        put("schemaVersion", 1)
        put("boards", JSONArray(snapshot.boards.map { board -> JSONObject().apply {
            put("id", board.id); put("originalText", board.originalText); put("plan", planJson(board.plan))
            put("createdAt", board.createdAt); put("updatedAt", board.updatedAt)
            putRef("source", board.source); putRef("planningConversation", board.planningConversation)
            put("planningRequestId", board.planningRequestId ?: JSONObject.NULL)
        } }))
        snapshot.draft?.let { draft -> put("draft", JSONObject().apply {
            put("id", draft.id); put("originalText", draft.originalText); putRef("source", draft.source)
            draft.plan?.let { put("plan", planJson(it)) }; put("requestId", draft.requestId ?: JSONObject.NULL)
            put("phase", draft.phase.name); putRef("planningConversation", draft.planningConversation); put("message", draft.message)
            put("requestPrompt", draft.requestPrompt ?: JSONObject.NULL)
        }) }
    }.toString().also { require(it.toByteArray().size <= TodoRules.MAX_SNAPSHOT_BYTES) { "待办存储已满，请先删除部分计划" } }

    fun decodeSnapshot(text: String): TodoSnapshot {
        require(text.toByteArray().size <= TodoRules.MAX_SNAPSHOT_BYTES) { "待办文件过大，原数据已保留" }
        guardJson(text)
        val o = JSONObject(text)
        require(o.getInt("schemaVersion") == 1) { "待办文件版本较新，请更新应用后再打开" }
        val rows = o.getJSONArray("boards")
        require(rows.length() <= TodoRules.MAX_BOARDS) { "待办数量超出限制" }
        val boards = (0 until rows.length()).map { i -> rows.getJSONObject(i).let { row ->
            TodoBoard(row.getString("id"), row.getString("originalText"), parsePlan(row.getJSONObject("plan")), row.getLong("createdAt"), row.getLong("updatedAt"), row.ref("source"), row.ref("planningConversation"), row.optionalString("planningRequestId"))
        } }
        require(boards.map { it.id }.distinct().size == boards.size) { "计划编号重复" }
        boards.forEach { require(it.id.isNotBlank() && it.originalText.length <= TodoRules.MAX_INPUT); TodoRules.validate(it.plan) }
        val draft = o.optJSONObject("draft")?.let { d ->
            TodoDraft(d.getString("id"), d.getString("originalText"), d.ref("source"), d.optJSONObject("plan")?.let { parsePlan(it).also(TodoRules::validate) },
                d.optionalString("requestId"), DraftPhase.valueOf(d.getString("phase")), d.ref("planningConversation"), d.optString("message"), d.optionalString("requestPrompt"))
        }
        draft?.let {
            require(it.id.isNotBlank() && it.originalText.length <= TodoRules.MAX_INPUT)
            require(it.phase !in setOf(DraftPhase.REQUESTED, DraftPhase.WAITING) || !it.requestId.isNullOrBlank())
            require(it.phase != DraftPhase.READY || it.plan != null)
        }
        return TodoSnapshot(boards = boards, draft = draft)
    }

    private fun parsePlan(o: JSONObject, allowStatus: Boolean = true): TodoPlan {
        val rows = o.getJSONArray("tasks")
        require(rows.length() in 1..TodoRules.MAX_TASKS) { "每份计划需要 1–${TodoRules.MAX_TASKS} 个待办" }
        return TodoPlan(o.getString("title"), o.optString("summary"), (0 until rows.length()).map { i ->
            val task = rows.getJSONObject(i)
            TodoItem(task.getString("id"), task.getString("title"), task.optString("notes"), task.getJSONArray("dependsOn").strictStrings(), task.optionalString("dueDate"),
                if (allowStatus) TodoStatus.valueOf(task.optString("status", "OPEN")) else TodoStatus.OPEN)
        }, o.getJSONArray("questions").strictStrings())
    }

    private fun planJson(plan: TodoPlan) = JSONObject().apply {
        put("title", plan.title); put("summary", plan.summary); put("questions", JSONArray(plan.questions))
        put("tasks", JSONArray(plan.items.map { task -> JSONObject().apply {
            put("id", task.id); put("title", task.title); put("notes", task.notes); put("dependsOn", JSONArray(task.dependsOn))
            put("dueDate", task.dueDate ?: JSONObject.NULL); put("status", task.status.name)
        } }))
    }
    private fun JSONArray.strictStrings(): List<String> = (0 until length()).map { require(get(it) is String) { "列表必须包含文字" }; getString(it) }
    private fun JSONObject.optionalString(key: String): String? = if (!has(key) || isNull(key)) null else { require(get(key) is String); getString(key) }
    private fun JSONObject.ref(key: String): ConversationRef? = optJSONObject(key)?.let { ConversationRef(it.getString("sessionId"), it.optionalString("turnId")) }
    private fun JSONObject.putRef(key: String, ref: ConversationRef?) { if (ref != null) put(key, JSONObject().put("sessionId", ref.sessionId).put("turnId", ref.turnId ?: JSONObject.NULL)) }

    /** Bounds parser stack use; quoted braces and escaped quotes are data, not structure. */
    fun guardJson(text: String) {
        var depth = 0; var quoted = false; var escape = false
        text.forEach { c ->
            if (quoted) {
                if (escape) escape = false else if (c == '\\') escape = true else if (c == '"') quoted = false
            } else when (c) {
                '"' -> quoted = true
                '{', '[' -> { depth++; require(depth <= 32) { "整理数据层级过深，原话已保留" } }
                '}', ']' -> { depth--; require(depth >= 0) { "整理数据不完整，原话已保留" } }
            }
        }
        require(!quoted && depth == 0) { "整理数据不完整，原话已保留" }
    }
}
