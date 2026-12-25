package com.webdcc.todo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.security.MessageDigest

enum class DirectJobState { PREPARED, IN_FLIGHT, SUCCEEDED, FAILED, UNKNOWN }
data class DirectJob(
    val requestId: String, val scope: TodoScope, val draftId: String, val fingerprint: String,
    val prompt: String, val config: DirectModelConfig, val createdAt: Long,
    val state: DirectJobState = DirectJobState.PREPARED, val result: String = "", val message: String = "", val alertClaimed: Boolean = false,
) {
    val key get() = directHash(scope.key + "\n" + requestId)
    val notificationId get() = "direct-$requestId"
    /** A saved board owns its result. Never evict active calls or a current unsaved draft. */
    fun cacheMayDiscard(snapshot: TodoSnapshot): Boolean = state !in setOf(DirectJobState.PREPARED, DirectJobState.IN_FLIGHT) &&
        snapshot.allDrafts.none { (it.id == draftId || (it.context?.legacyScopeHash == directHash(scope.key) && it.context.legacyId == draftId)) && it.requestId == requestId }
    override fun toString() = "DirectJob(requestId=$requestId, state=$state)"
    fun json(): String = JSONObject().put("requestId", requestId).put("origin", scope.serverOrigin).put("workspaceId", scope.workspaceId)
        .put("draftId", draftId).put("fingerprint", fingerprint).put("prompt", prompt).put("config", config.json()).put("createdAt", createdAt)
        .put("state", state.name).put("result", result).put("message", message).put("alertClaimed", alertClaimed).toString()
    companion object {
        fun parse(text: String): DirectJob {
            require(text.toByteArray().size <= 256 * 1024) { "接口请求记录过大，已保留原文件" }
            TodoCodec.guardJson(text)
            val o = JSONObject(text)
            return DirectJob(o.getString("requestId"), TodoScope(o.getString("origin"), o.getString("workspaceId")), o.getString("draftId"), o.getString("fingerprint"),
                o.getString("prompt"), DirectModelConfig.parse(o.getJSONObject("config")), o.getLong("createdAt"), DirectJobState.valueOf(o.getString("state")), o.optString("result"), o.optString("message"), o.optBoolean("alertClaimed"))
        }
    }
}
interface DirectJobStore { suspend fun read(key: String): DirectJob?; suspend fun write(job: DirectJob) }
fun interface DirectApiTransport { suspend fun post(url: String, headers: Map<String, String>, body: String): PlanningHttpReply }
fun directHash(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

/** Claims are durable before the only POST. Uncertain calls are never automatically repeated. */
class DirectPlanningEngine(private val store: DirectJobStore, private val transport: DirectApiTransport, private val clock: () -> Long = System::currentTimeMillis) {
    private val mutex = Mutex()
    suspend fun prepare(request: PlanningRequest, config: DirectModelConfig): DirectJob = mutex.withLock {
        val key = directHash(request.scope.key + "\n" + request.requestId)
        val fingerprint = directHash(request.scope.key + "\n" + request.prompt)
        store.read(key)?.let { require(it.fingerprint == fingerprint) { "原请求内容不一致，请保留草稿并重新整理" }; return@withLock it }
        require(request.allowNewCommands) { "尚未提交该请求，请手动确认整理" }
        config.validate()
        DirectJob(request.requestId, request.scope, request.draftId ?: request.requestId, fingerprint, request.prompt, config, clock()).also { store.write(it) }
    }
    suspend fun execute(key: String): DirectJob {
        val job = mutex.withLock {
            val saved = requireNotNull(store.read(key)) { "找不到接口请求记录" }
            if (saved.state != DirectJobState.PREPARED) return saved
            saved.copy(state = DirectJobState.IN_FLIGHT).also { store.write(it) }
        }
        val final = try {
            val reply = transport.post(job.config.endpoint(), DirectApiProtocol.headers(job.config), DirectApiProtocol.body(job.config, job.prompt))
            job.copy(state = DirectJobState.SUCCEEDED, result = DirectApiProtocol.result(job.config, reply), config = job.config.copy(apiKey = ""))
        } catch (e: Exception) {
            val definite = e is IllegalArgumentException
            val message = if (definite) DirectApiProtocol.safeMessage(job.config, e.message.orEmpty()).ifBlank { "模型回复无法整理成待办，请检查模型设置" }
                else "连接中断或等待超时，接口可能已经接收请求；不会自动重复调用。原话已保留，可稍后查看或手动重新整理。"
            val failed = job.copy(state = if (definite) DirectJobState.FAILED else DirectJobState.UNKNOWN, message = message, config = job.config.copy(apiKey = ""))
            withContext(NonCancellable) { mutex.withLock { store.write(failed) } }
            if (e is CancellationException) throw e
            return failed
        }
        withContext(NonCancellable) { mutex.withLock { store.write(final) } }
        return final
    }
    suspend fun recoverInterrupted(key: String): DirectJob = mutex.withLock {
        val job = requireNotNull(store.read(key))
        if (job.state !in setOf(DirectJobState.PREPARED, DirectJobState.IN_FLIGHT)) return@withLock job
        job.copy(state = DirectJobState.UNKNOWN, config = job.config.copy(apiKey = ""), message = "上次整理过程被系统中断，接口结果尚未确认；不会自动重发。原话已保留，请查看后手动决定是否重新整理。").also { store.write(it) }
    }
    suspend fun claimAlert(key: String): DirectJob? = mutex.withLock {
        val job = store.read(key) ?: return@withLock null
        if (job.alertClaimed || job.state in setOf(DirectJobState.PREPARED, DirectJobState.IN_FLIGHT)) return@withLock null
        job.copy(alertClaimed = true).also { store.write(it) }
    }
}
