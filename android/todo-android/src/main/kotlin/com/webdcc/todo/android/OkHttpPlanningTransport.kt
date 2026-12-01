package com.webdcc.todo.android

import com.webdcc.todo.PlanningHttpReply
import com.webdcc.todo.PlanningTransport
import com.webdcc.todo.TodoScope
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Reuses the native app's existing bound client/headers. This class never handles startup tokens. */
class OkHttpPlanningTransport(
    override val serverOrigin: String,
    private val client: OkHttpClient,
    private val headers: () -> Headers,
) : PlanningTransport {
    init {
        TodoScope(serverOrigin, "origin-validation")
        require(!client.followRedirects && !client.followSslRedirects) { "规划连接必须禁用自动重定向" }
    }
    override suspend fun request(path: String, method: String, body: String?): PlanningHttpReply = suspendCancellableCoroutine { continuation ->
        require(path.startsWith("/api/") && !path.contains("#"))
        val request = Request.Builder().url(serverOrigin.trimEnd('/') + path).headers(headers()).apply {
            if (method != "GET") method(method, (body ?: "{}").toRequestBody("application/json; charset=utf-8".toMediaType()))
        }.build()
        val call = client.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { if (continuation.isActive) continuation.resumeWithException(e) }
            override fun onResponse(call: Call, response: Response) {
                try {
                    val reply = response.use {
                        val output = ByteArrayOutputStream()
                        val source = it.body?.byteStream()
                        source?.use { stream ->
                            val buffer = ByteArray(8192)
                            while (true) {
                                val size = stream.read(buffer)
                                if (size < 0) break
                                require(output.size() + size <= 1024 * 1024) { "整理结果过大，请打开对话查看" }
                                output.write(buffer, 0, size)
                            }
                        }
                        PlanningHttpReply(it.code, output.toString(Charsets.UTF_8.name()))
                    }
                    if (continuation.isActive) continuation.resume(reply)
                } catch (e: Exception) { if (continuation.isActive) continuation.resumeWithException(e) }
            }
        })
    }
}
