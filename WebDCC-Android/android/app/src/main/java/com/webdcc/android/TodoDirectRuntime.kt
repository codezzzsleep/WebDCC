package com.webdcc.android

import android.content.Context
import com.webdcc.todo.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** A dedicated client: no WebDCC cookie, startup token, redirects or automatic HTTP retries. */
class DirectOkHttpTransport : DirectApiTransport {
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .connectTimeout(15, TimeUnit.SECONDS).readTimeout(180, TimeUnit.SECONDS).callTimeout(240, TimeUnit.SECONDS).build()
    override suspend fun post(url: String, headers: Map<String, String>, body: String): PlanningHttpReply = suspendCancellableCoroutine { cont ->
        val builder = Request.Builder().url(url).post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
        headers.forEach { (name, value) -> builder.header(name, value) }
        val call = client.newCall(builder.build()); cont.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { if (cont.isActive) cont.resumeWithException(e) }
            override fun onResponse(call: Call, response: Response) {
                try {
                    val reply = response.use {
                        require((it.body?.contentLength() ?: -1) <= DirectApiProtocol.MAX_HTTP_BYTES) { "接口回复过大，原话已保留" }
                        val output = ByteArrayOutputStream()
                        it.body?.byteStream()?.use { input ->
                            val buffer = ByteArray(8192)
                            while (true) { val n = input.read(buffer); if (n < 0) break
                                require(output.size() + n <= DirectApiProtocol.MAX_HTTP_BYTES) { "接口回复过大，原话已保留" }
                                output.write(buffer, 0, n)
                            }
                        }
                        PlanningHttpReply(it.code, output.toString(Charsets.UTF_8.name()))
                    }
                    if (cont.isActive) cont.resume(reply)
                } catch (e: Exception) { if (cont.isActive) cont.resumeWithException(e) }
            }
        })
    }
}

class TodoDirectRuntime private constructor(private val context: Context) {
    val store = TodoDirectStore(context)
    val engine = DirectPlanningEngine(store, DirectOkHttpTransport())
    suspend fun find(request: PlanningRequest) = store.read(directHash(request.scope.key + "\n" + request.requestId))
    suspend fun plan(request: PlanningRequest, personalPlanId: String? = null): PlanningReply {
        var job = find(request)
        if (job == null) {
            if (!request.allowNewCommands) return PlanningReply.Pending("还没有提交这次接口请求，请手动确认整理")
            val settings = store.settings()
            require(!settings.useWebDcc) { "请先选择待办的自定义模型" }
            job = engine.prepare(request, settings.custom)
        }
        require(job.fingerprint == directHash(request.scope.key + "\n" + request.prompt)) { "请求内容与原记录不同，请重新创建草稿" }
        TodoNotificationIndex(context).record(job.scope.serverOrigin, job.notificationId, job.scope.workspaceId, personalPlanId ?: job.draftId, job.requestId, personalCollection = personalPlanId != null || job.scope.isPersonal)
        if (job.state in setOf(DirectJobState.PREPARED, DirectJobState.IN_FLIGHT)) {
            if (job.state == DirectJobState.PREPARED && !request.allowNewCommands) return PlanningReply.Pending("接口请求尚未发出，请手动确认整理")
            TodoDirectService.start(context, job.key)
        }
        val key = job.key
        repeat(240) {
            val current = store.read(key) ?: return PlanningReply.Pending("整理记录暂时无法读取，原话已保留")
            when (current.state) {
                DirectJobState.SUCCEEDED -> return PlanningReply.Complete(current.result)
                DirectJobState.FAILED, DirectJobState.UNKNOWN -> return PlanningReply.Pending(current.message)
                else -> delay(500)
            }
        }
        return PlanningReply.Pending("接口仍在后台整理，可以稍后继续查看；不会重复提交同一请求")
    }
    companion object {
        @Volatile private var instance: TodoDirectRuntime? = null
        fun get(context: Context): TodoDirectRuntime = instance ?: synchronized(this) {
            instance ?: TodoDirectRuntime(context.applicationContext).also { instance = it }
        }
    }
}
