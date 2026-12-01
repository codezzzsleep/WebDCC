package com.webdcc.todo

import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.security.MessageDigest

data class PlanningSelection(
    val agent: String,
    val model: String? = null,
    val reasoningEffort: String? = null,
    val providerId: String? = null,
    /** A currently available native read-only/plan mode, verified from the server's mode catalogue. */
    val readOnlyModeId: String,
)
data class PlanningHttpReply(val status: Int, val body: String)
interface PlanningTransport {
    val serverOrigin: String
    /** Must reuse the app's authenticated client, reject redirects, and bound response bodies. */
    suspend fun request(path: String, method: String = "GET", body: String? = null): PlanningHttpReply
}
interface PlanningJournal {
    suspend fun read(requestId: String): String?
    suspend fun write(requestId: String, receipt: String)
}

/** Real WebDCC REST protocol adapter; development tests use a controlled transport, never a paid model. */
class WebDccTodoHost(
    private val transport: PlanningTransport,
    private val journal: PlanningJournal,
    private val selection: suspend () -> PlanningSelection,
    private val open: (ConversationRef) -> Unit,
    private val pollAttempts: Int = 45,
    private val pollDelayMillis: Long = 1_000,
) : TodoHost {
    private val lock = Mutex()
    init { require(pollAttempts in 1..120 && pollDelayMillis >= 0) }
    override fun openConversation(conversation: ConversationRef) = open(conversation)

    override suspend fun plan(request: PlanningRequest): PlanningReply = lock.withLock {
        require(transport.serverOrigin == request.scope.serverOrigin) { "服务器已切换，请回到原项目继续查看整理结果" }
        val fingerprint = sha256(request.scope.key + "\n" + request.prompt)
        val persisted = journal.read(request.requestId)
        if (persisted == null && !request.allowNewCommands) return@withLock PlanningReply.Pending("尚未找到本机保存的规划请求，请手动继续查看")
        val record = persisted?.let { TodoCodec.guardJson(it); JSONObject(it) } ?: run {
            val chosen = selection()
            val planningModes = when (chosen.agent) { "codex" -> setOf("read-only", ":read-only"); "claude-code" -> setOf("plan"); "dsh" -> setOf("read-only"); else -> emptySet() }
            require(chosen.readOnlyModeId in planningModes) { "当前 Agent 尚未提供可用的规划权限，请先切换模型或手动创建待办" }
            val create = JSONObject().put("op", "create-session").put("clientCommandId", commandId(request.requestId, "create"))
                .put("workspaceId", request.scope.workspaceId).put("agent", chosen.agent).put("accessMode", chosen.readOnlyModeId)
            chosen.model?.takeIf { it.isNotBlank() }?.let { create.put("model", it) }
            chosen.reasoningEffort?.takeIf { it.isNotBlank() }?.let { create.put("reasoningEffort", it) }
            chosen.providerId?.takeIf { it.isNotBlank() }?.let { create.put("providerId", it) }
            JSONObject().put("fingerprint", fingerprint).put("create", create).also { journal.write(request.requestId, it.toString()) }
        }
        require(record.getString("fingerprint") == fingerprint) { "请求内容与上次不同，已保留原请求，请重新创建草稿" }
        suspend fun save() = journal.write(request.requestId, record.toString())
        suspend fun command(name: String): JSONObject? {
            val payload = record.getJSONObject(name)
            val commandId = payload.getString("clientCommandId")
            if (record.optBoolean("${name}Attempted")) {
                val found = transport.request("/api/commands/${encode(commandId)}")
                if (found.status == 200) {
                    val state = parseHttp(found)
                    if (state.optString("state") in setOf("uncertain", "failed", "cancelled")) return null
                    val result = state.optJSONObject("result")
                    if (result != null) {
                        require(result.optBoolean("ok")) { "规划请求未成功，请打开关联对话查看" }
                        val value = result.optJSONObject("value") ?: JSONObject()
                        if (value.text("turnId").isBlank() && state.text("turnId").isNotBlank()) value.put("turnId", state.getString("turnId"))
                        return value
                    }
                    if (state.optString("state") != "received") return null
                    // An admitted but not dispatched command can be resumed with its exact identity.
                }
                require(found.status in setOf(200, 404)) { "暂时无法核对原请求，请稍后继续查看" }
                // Only after an explicit missing receipt, resubmit the exact frozen command identity.
            }
            if (!request.allowNewCommands) return null
            record.put("${name}Attempted", true); save()
            val response = parseHttp(transport.request("/api/commands", "POST", JSONObject().put("command", payload).toString()))
            require(response.optBoolean("ok")) { response.optString("error", "规划请求尚未确认，请继续查看") }
            return response.optJSONObject("value") ?: JSONObject()
        }

        if (record.optString("sessionId").isBlank()) {
            val result = command("create") ?: return@withLock PlanningReply.Pending("创建规划对话的结果尚未确认，请继续查看")
            val session = result.optString("sessionId")
            if (session.isBlank()) return@withLock PlanningReply.Pending("规划对话正在创建，请继续查看")
            record.put("sessionId", session)
            record.put("send", JSONObject().put("op", "send").put("clientCommandId", commandId(request.requestId, "send")).put("sessionId", session).put("text", request.prompt))
            save()
        }
        val session = record.getString("sessionId")
        if (record.optString("turnId").isBlank()) {
            val result = command("send") ?: return@withLock PlanningReply.Pending("整理请求尚未确认，请打开规划对话查看", ConversationRef(session))
            val turn = result.text("turnId")
            if (turn.isNotBlank()) { record.put("turnId", turn); save() }
        }
        repeat(pollAttempts) { attempt ->
            val events = mutableListOf<JSONObject>()
            var after = 0L
            // Dedicated planning conversations are short. Never request the original long conversation.
            for (page in 0 until 5) {
                val result = parseHttp(transport.request("/api/sessions/${encode(session)}/events?after=$after&limit=100"))
                val rows = result.getJSONArray("events")
                require(rows.length() <= 100) { "整理对话结果超出读取范围，请打开对话查看" }
                if (rows.length() == 0) break
                val next = (0 until rows.length()).map { rows.getJSONObject(it) }
                require(next.all { it.getString("sessionId") == session && it.getLong("seq") > after }) { "整理对话事件身份无法核对" }
                require(next.zipWithNext().all { (a, b) -> a.getLong("seq") < b.getLong("seq") }) { "整理对话事件顺序无法核对" }
                events += next
                after = next.maxOf { it.getLong("seq") }
                if (rows.length() < 100) break
            }
            var turn = record.optString("turnId")
            if (turn.isBlank()) {
                turn = events.firstOrNull { it.optString("kind") == "user.message" && it.optJSONObject("data")?.optString("clientCommandId") == commandId(request.requestId, "send") }?.optString("turnId").orEmpty()
                if (turn.isNotBlank()) { record.put("turnId", turn); save() }
            }
            val conversation = ConversationRef(session, turn.ifBlank { null })
            val completed = events.lastOrNull { turn.isNotBlank() && it.optString("turnId") == turn && it.optString("kind") == "turn.completed" }
            if (completed != null) {
                val data = completed.getJSONObject("data")
                if (data.optString("status") != "completed") {
                    val error = events.lastOrNull { it.optString("turnId") == turn && it.optString("kind") == "error" }?.optJSONObject("data")?.optString("message").orEmpty()
                        .replace(Regex("(?i)Bearer\\s+[^\\s\"']+"), "Bearer [已隐藏]").replace(Regex("sk-[A-Za-z0-9_-]{12,}"), "[密钥已隐藏]").take(500)
                    val message = if (error.isNotBlank()) "整理失败：$error" else if (data.optString("status") == "interrupted") "整理被中断，原话已保留；可打开对话查看或手动重新整理" else "整理失败，原话已保留；请打开整理对话查看具体原因"
                    return@withLock PlanningReply.Pending(message, conversation)
                }
                val keys = data.optJSONArray("answerItemKeys")
                    ?: return@withLock PlanningReply.Pending("最终回复尚未能准确核对，请打开整理对话查看", conversation)
                val messages = (0 until keys.length()).mapNotNull { index ->
                    events.find { it.optString("turnId") == turn && it.optString("itemKey") == keys.getString(index) && it.optString("kind") == "assistant.message" }
                }
                if (messages.size != keys.length() || messages.isEmpty() || messages.any { it.getJSONObject("data").optBoolean("incomplete") }) return@withLock PlanningReply.Pending("整理回复尚未完整，请稍后继续查看", conversation)
                val text = messages.joinToString("\n") { it.getJSONObject("data").getString("text") }
                require(text.toByteArray().size <= TodoRules.MAX_REPLY_BYTES) { "整理结果过长，请打开对话查看" }
                return@withLock PlanningReply.Complete(text, conversation)
            }
            if (attempt < pollAttempts - 1) delay(pollDelayMillis)
        }
        PlanningReply.Pending("AI 仍在整理，稍后可以继续查看", ConversationRef(session, record.optString("turnId").ifBlank { null }))
    }

    private fun parseHttp(reply: PlanningHttpReply): JSONObject {
        require(reply.status in 200..299) { "WebDCC 暂时无法返回整理结果（${reply.status}），原话已保留" }
        require(reply.body.toByteArray().size <= 1024 * 1024) { "整理结果过长，请打开对话查看" }
        TodoCodec.guardJson(reply.body)
        return JSONObject(reply.body)
    }
    private fun encode(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")
    private fun JSONObject.text(key: String): String = if (isNull(key)) "" else optString(key)
    private fun sha256(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }
    private fun commandId(id: String, action: String) = "todo-$action-${sha256(id).take(40)}"
}
