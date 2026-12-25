package com.webdcc.android

import android.content.Context
import android.util.AtomicFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dispatcher
import okhttp3.Response
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

class ApiError(message: String, val code: String = "", val uncertain: Boolean = code == "uncertain") : IOException(message)

fun urlPart(value: String): String = java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

data class PendingApprovalSnapshot(val events: List<Event>, val throughSeq: Long)

class MobileApi(val address: String, val cookie: String) {
    val client = OkHttpClient.Builder().connectTimeout(12, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS).writeTimeout(45, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).build()
    private val controls = client.newBuilder().dispatcher(Dispatcher().apply { maxRequests = 4; maxRequestsPerHost = 2 })
        .connectionPool(okhttp3.ConnectionPool()).retryOnConnectionFailure(false).callTimeout(20, TimeUnit.SECONDS).build()
    private data class SessionRead(val id: String)
    fun cancelSessionReadsExcept(id: String) {
        (client.dispatcher.queuedCalls() + client.dispatcher.runningCalls()).filter { call -> call.request().tag(SessionRead::class.java)?.let { it.id != id } == true }.forEach { it.cancel() }
    }
    fun close() { client.dispatcher.cancelAll(); controls.dispatcher.cancelAll(); client.connectionPool.evictAll(); controls.connectionPool.evictAll() }
    val origin: String = LaunchLink.saved(address).origin()
    fun request(path: String): Request.Builder = Request.Builder().url(origin + path)
        .header("Cookie", cookie).header("User-Agent", "WebDCC-Native-Android/${BuildConfig.VERSION_NAME}").header("Accept", "application/json")
    suspend fun json(path: String, method: String = "GET", data: JSONObject? = null, visibleRead: Boolean = false): Any = suspendCancellableCoroutine { continuation ->
        val request = request(path).apply {
            if (method != "GET") method(method, (data ?: JSONObject()).toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
            else if (visibleRead) Regex("^/api/sessions/([^/?]+)").find(path)?.groupValues?.get(1)?.let { tag(SessionRead::class.java, SessionRead(java.net.URLDecoder.decode(it, "UTF-8"))) }
        }.build()
        val call = (if (method == "GET") client else controls).newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, error: IOException) { if (continuation.isActive) continuation.resumeWithException(ApiError("网络连接中断，请确认电脑上的 WebDCC 仍在运行。", "network", method != "GET")) }
            override fun onResponse(call: Call, response: Response) {
            try { val value = response.use { response ->
                val body = ResponseLimits.read(response.body, uncertain = method != "GET")
                if (!response.isSuccessful) {
                    if (response.code == 401 || response.code == 403) throw ApiError("登录已过期，请用新的完整 token 链接重新绑定。", "auth")
                    val detail = runCatching { JSONObject(body).str("error") }.getOrDefault("")
                    throw ApiError(detail.ifBlank { "服务返回 HTTP ${response.code}，请稍后重试。" }, "http-${response.code}", method != "GET" && response.code >= 500)
                }
                if (body.isBlank()) JSONObject() else runCatching { com.webdcc.todo.TodoCodec.guardJson(body); JSONTokener(body).nextValue() }.getOrElse { throw ApiError("服务返回的内容无法识别，请确认是 WebDCC 地址。", "format", method != "GET") }
            }; if (continuation.isActive) continuation.resume(value)
            } catch (e: Exception) { if (continuation.isActive) continuation.resumeWithException(if (e is ApiError) e else ApiError("网络连接中断，请确认电脑上的 WebDCC 仍在运行。", "network", method != "GET")) }
            }
        })
    }
    suspend fun command(command: JSONObject): JSONObject {
        val result = json("/api/commands", "POST", obj("command" to command)) as? JSONObject
            ?: throw ApiError("服务未返回可确认的命令结果，请保留原请求编号后核对。", "format", true)
        if (result.opt("ok") !is Boolean) throw ApiError("服务未返回可确认的命令结果，请保留原请求编号后核对。", "format", true)
        if (!result.optBoolean("ok")) throw ApiError(result.str("error", "操作失败，请重试。"), result.str("code"))
        val value = result.optJSONObject("value") ?: JSONObject()
        if (value.str("state") in setOf("received", "dispatching", "uncertain")) throw ApiError("原命令仍待确认，请保留原请求编号。", "uncertain")
        return value
    }
    suspend fun events(session: String, before: Long? = null, after: Long? = null, initialLimit: Int = 100, visibleRead: Boolean = false): MobileEventPage {
        var limit = initialLimit.coerceIn(1, 500)
        val id = java.net.URLEncoder.encode(session, "UTF-8").replace("+", "%20")
        while (true) {
            try {
                val page = json("/api/sessions/$id/events?limit=$limit" + (before?.let { "&before=$it" } ?: "") + (after?.let { "&after=$it" } ?: ""), visibleRead = visibleRead) as JSONObject
                return MobileEventPage(page, limit)
            } catch (e: ApiError) { if (e.code != "response-too-large" || limit == 1) throw e; limit = (limit / 2).coerceAtLeast(1) }
        }
    }
    suspend fun pendingApprovals(session: String, visibleRead: Boolean = false): PendingApprovalSnapshot? {
        val found = mutableListOf<Event>()
        var through = Long.MAX_VALUE
        var cursor: String? = null
        do {
            val path = "/api/sessions/${urlPart(session)}/pending-approvals" + (cursor?.let { "?after=${urlPart(it)}" } ?: "")
            val page = try { json(path, visibleRead = visibleRead) as JSONObject } catch (e: ApiError) { if (e.code == "http-404" && cursor == null) return null; throw e }
            val events = page.items("events").map { Event.parse(it) }
            through = minOf(through, page.optLong("throughSeq", -1))
            if (page.str("sessionId") != session || events.size > 50 || through < 0 || events.any { it.sessionId != session || it.kind != "approval.request" || it.seq <= 0 || it.seq > page.optLong("throughSeq") }) throw ApiError("待审批记录身份不匹配。")
            val next = page.str("nextCursor").takeIf { it.isNotBlank() }
            if (next != null && (next.length > 2048 || next <= (cursor ?: ""))) throw ApiError("待审批分页身份无效。")
            found += events; cursor = next
        } while (cursor != null)
        return PendingApprovalSnapshot(found.distinctBy { it.data.str("approvalId") }, through)
    }
    suspend fun download(path: String, destination: File) = withContext(Dispatchers.IO) {
        try {
            client.newCall(request(path).header("Accept", "*/*").build()).execute().use { response ->
                if (!response.isSuccessful) throw ApiError("文件下载失败（HTTP ${response.code}）。")
                val body = response.body ?: throw ApiError("服务器没有返回文件。")
                val limit = 100L * 1024 * 1024
                if (body.contentLength() > limit) throw ApiError("文件超过手机的 100 MB 下载上限。")
                body.byteStream().use { input -> destination.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024); var total = 0L
                    while (true) { val count = input.read(buffer); if (count < 0) break; total += count; if (total > limit) throw ApiError("文件超过手机的 100 MB 下载上限。"); output.write(buffer, 0, count) }
                } }
            }
        } catch (e: Exception) { destination.delete(); throw e }
    }
    suspend fun bytes(path: String): String = withContext(Dispatchers.IO) {
        try {
            client.newCall(request(path).build()).execute().use { response ->
                if (!response.isSuccessful) throw ApiError("无法读取文件（HTTP ${response.code}）。")
                val body = response.body ?: throw ApiError("文件为空。")
                if (body.contentLength() > 4 * 1024 * 1024) throw ApiError("文件超过 4 MB，请在电脑上查看。")
                body.source().use { source ->
                    val buffer = okio.Buffer()
                    var total = 0L
                    while (true) {
                        val count = source.read(buffer, 8192)
                        if (count < 0) break
                        total += count
                        if (total > 4 * 1024 * 1024) throw ApiError("文件超过 4 MB，请在电脑上查看。")
                    }
                    buffer.readUtf8()
                }
            }
        } catch (e: ApiError) { throw e } catch (_: Exception) { throw ApiError("文件读取失败，请检查连接。") }
    }
    suspend fun chunk(path: String, data: ByteArray) = withContext(Dispatchers.IO) {
        try {
            client.newCall(request(path).put(data.toRequestBody("application/octet-stream".toMediaType())).build()).execute().use {
                if (!it.isSuccessful) throw ApiError("附件上传失败（HTTP ${it.code}）。")
            }
        } catch (e: ApiError) { throw e } catch (_: Exception) { throw ApiError("附件上传中断，请重试。") }
    }
}

/** Atomic, app-private conversation cache. Auth cookies are stored separately in Android Keystore. */
class LocalStore(context: Context) {
    private val folder = File(context.filesDir, "mobile-v3").apply { mkdirs() }
    private var name = "unbound"
    var readNotice: String = ""
        private set
    fun useServer(origin: String) {
        name = java.security.MessageDigest.getInstance("SHA-256").digest(origin.toByteArray()).joinToString("") { "%02x".format(it) }.take(24)
    }
    @Synchronized fun read(): JSONObject = try {
        readNotice = ""
        AtomicFile(File(folder, "$name.json")).openRead().use { input ->
            val large = input.channel.size() > 8 * 1024 * 1024
            StreamingCache.read(input.reader(Charsets.UTF_8), skipHistory = large).also {
                if (large) readNotice = "历史缓存较大，草稿与排序已保留；进入对话后重新加载历史。"
            }
        }
    } catch (_: Exception) { JSONObject() }
    @Synchronized fun currentKey(): String = name
    @Synchronized fun write(data: JSONObject, key: String = name): Boolean {
        val file = AtomicFile(File(folder, "$key.json"))
        var stream: java.io.FileOutputStream? = null
        try {
            stream = file.startWrite()
            stream.write(data.toString().toByteArray())
            file.finishWrite(stream)
            return true
        } catch (_: Exception) { if (stream != null) file.failWrite(stream); return false }
    }
}
