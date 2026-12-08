package com.webdcc.android

import java.net.ServerSocket
import java.net.SocketException
import java.net.InetSocketAddress
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.concurrent.thread
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageAttachmentSendTest {
    private data class Request(val method: String, val path: String, val body: JSONObject)

    private fun withServer(
        attachmentStatus: Int = 200,
        verify: suspend (MobileApi, ConcurrentLinkedQueue<Request>) -> Unit,
    ) {
        val requests = ConcurrentLinkedQueue<Request>()
        val server = ServerSocket()
        server.bind(InetSocketAddress("127.0.0.1", 0))
        val worker = thread(isDaemon = true, name = "android-attachment-http") {
            while (!server.isClosed) try {
                server.accept().use { socket ->
                    socket.soTimeout = 3_000
                    val input = socket.getInputStream().bufferedReader(Charsets.UTF_8)
                    val (method, path) = input.readLine().split(' ')
                    val headers = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                    val length = headers.first { it.startsWith("Content-Length:", ignoreCase = true) }
                        .substringAfter(':').trim().toInt()
                    // These HTTP fixtures send ASCII JSON bodies.
                    val request = JSONObject(CharArray(length) { input.read().toChar() }.concatToString())
                    requests.add(Request(method, path, request))
                    val (status, response) = if (path.endsWith("/attachments")) {
                        attachmentStatus to if (attachmentStatus == 200) "{}" else """{"error":"missing image"}"""
                    } else {
                        200 to """{"ok":true,"value":{"state":"queued"}}"""
                    }
                    val bytes = response.toByteArray()
                    val head = "HTTP/1.1 $status Fixture\r\nContent-Type: application/json\r\n" +
                        "Connection: close\r\nContent-Length: ${bytes.size}\r\n\r\n"
                    socket.getOutputStream().apply {
                        write(head.toByteArray())
                        write(bytes)
                        flush()
                    }
                }
            } catch (failure: SocketException) {
                if (!server.isClosed) throw failure
            }
        }
        val api = MobileApi("http://127.0.0.1:${server.localPort}/", "wdcc-auth=fixture")
        try {
            runBlocking { verify(api, requests) }
        } finally {
            api.client.connectionPool.evictAll()
            api.client.dispatcher.executorService.shutdown()
            server.close()
            worker.join(1_000)
        }
    }

    private fun message(sessionId: String, fileIds: List<String> = listOf("upload-a", "upload-b", "upload-a")) =
        obj("op" to "send", "clientCommandId" to "send-$sessionId", "sessionId" to sessionId,
            "text" to "fixture", "images" to JSONArray(fileIds))

    @Test fun attachesEachImageToTheFinalSessionBeforeSending() = withServer { api, requests ->
        for (id in listOf("new-session", "existing-session")) {
            requests.clear()
            val message = message(id)
            assertEquals("queued", api.sendMessage(message).getString("state"))
            val sent = requests.toList()
            assertEquals(listOf("/api/sessions/$id/attachments", "/api/sessions/$id/attachments", "/api/commands"), sent.map { it.path })
            assertTrue(sent.all { it.method == "POST" })
            assertEquals(listOf("upload-a", "upload-b"), sent.take(2).map { it.body.getString("fileId") })
            assertEquals(message.toString(), sent.last().body.getJSONObject("command").toString())
        }
    }

    @Test fun rejectedAttachmentLeavesTheSendUnsubmitted() = withServer(409) { api, requests ->
        val failure = runCatching { api.sendMessage(message("session")) }.exceptionOrNull() as ApiError
        assertEquals("http-409", failure.code)
        assertFalse(failure.uncertain)
        assertEquals(listOf("/api/sessions/session/attachments"), requests.map { it.path })
    }

    @Test fun changingConnectionsStopsBeforeSubmittingTheSend() = withServer { api, requests ->
        val failure = runCatching {
            api.sendMessage(message("session", listOf("upload-a"))) { requests.isEmpty() }
        }.exceptionOrNull()
        assertTrue(failure is CancellationException)
        assertEquals(listOf("/api/sessions/session/attachments"), requests.map { it.path })
    }
}
