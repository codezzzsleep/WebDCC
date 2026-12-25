package com.webdcc.android

import java.net.ServerSocket
import java.net.InetAddress
import java.net.URI
import java.net.SocketException
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Test

class SessionAuthRecoveryTest {
    private fun server(loginStatus: Int = 302, verifyStatus: Int = 200, block: (LaunchLink, ConcurrentLinkedQueue<String>) -> Unit) {
        val requests = ConcurrentLinkedQueue<String>()
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val worker = thread(isDaemon = true, name = "local-auth-fixture") {
            while (!server.isClosed) try {
                server.accept().use { socket ->
                    val input = socket.getInputStream().bufferedReader()
                    val request = input.readLine().split(' ')
                    val path = URI(request[1]).path
                    requests.add(request[0] + " " + path)
                    while (!input.readLine().isNullOrEmpty()) { /* consume headers */ }
                    val login = path == "/"
                    val status = if (login) loginStatus else verifyStatus
                    val body = (if (!login && status == 200) "[]" else "{}").toByteArray()
                    val headers = buildString {
                        append("HTTP/1.1 $status Fixture\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${body.size}\r\n")
                        if (login && status == 302) append("Set-Cookie: wdcc-auth=fixture-session; HttpOnly; Path=/; Max-Age=3600\r\nLocation: /\r\n")
                        append("\r\n")
                    }
                    socket.getOutputStream().apply { write(headers.toByteArray()); write(body); flush() }
                }
            } catch (error: SocketException) { if (!server.isClosed) throw error }
        }
        try { block(LaunchLink.fromText("http://127.0.0.1:${server.localPort}/?token=fixture-only"), requests) }
        finally { server.close(); worker.join(1000) }
    }

    @Test fun successfulNativeAuthenticationUsesOnlyGetAndDropsTheLoginTokenFromSavedAddress() = server { link, requests ->
        val result = SessionAuth.bind(link)
        assertEquals(link.origin() + "/", result.cleanUrl)
        assertFalse(result.cleanUrl.contains("token="))
        assertTrue(SessionAuth.hasAuthCookie(result.cookieHeader))
        assertEquals(listOf("GET /", "GET /api/workspaces"), requests.toList())
    }

    @Test fun temporaryServerFailureCanRetryWithoutAskingForAnotherLink() = server(loginStatus = 503) { link, _ ->
        try { SessionAuth.bind(link); fail("Expected a temporary failure") }
        catch (error: SessionAuth.AuthException) {
            assertTrue(error.retryable); assertEquals(503, error.httpStatus)
            assertFalse(presetLoginError(error).contains("粘贴"))
            assertFalse(presetLoginError(error).contains("fixture-only"))
        }
    }

    @Test fun rejectedPresetCredentialsDoNotTriggerAnAutomaticRetryLoop() = server(loginStatus = 401) { link, _ ->
        try { SessionAuth.bind(link); fail("Expected rejected credentials") }
        catch (error: SessionAuth.AuthException) {
            assertFalse(error.retryable); assertEquals(401, error.httpStatus)
            assertTrue(presetLoginError(error).contains("HTTP 401"))
            assertFalse(presetLoginError(error).contains("粘贴"))
        }
    }

    @Test fun rejectedVerificationIsClassifiedAfterTheCookieExchange() = server(verifyStatus = 403) { link, requests ->
        try { SessionAuth.bind(link); fail("Expected rejected verification") }
        catch (error: SessionAuth.AuthException) {
            assertFalse(error.retryable); assertEquals(403, error.httpStatus)
            assertEquals(listOf("GET /", "GET /api/workspaces"), requests.toList())
        }
    }
}
