package com.webdcc.android

import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class MobileApiOutcomeTest {
    private fun <T> response(status: Int, body: String, run: (MobileApi) -> T): T {
        val server = ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))
        val executor = Executors.newSingleThreadExecutor()
        val served = executor.submit {
            server.accept().use { socket ->
                socket.soTimeout = 5000
                val input = socket.getInputStream().buffered()
                val headers = StringBuilder()
                while (!headers.endsWith("\r\n\r\n")) { val value = input.read(); check(value >= 0 && headers.length < 65536); headers.append(value.toChar()) }
                val length = Regex("(?im)^content-length: (\\d+)").find(headers)?.groupValues?.get(1)?.toInt() ?: 0
                repeat(length) { check(input.read() >= 0) }
                val bytes = body.toByteArray()
                socket.getOutputStream().use { output -> output.write("HTTP/1.1 $status Test\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray()); output.write(bytes) }
            }
        }
        return try { run(MobileApi("http://127.0.0.1:${server.localPort}/", "controlled-cookie")).also { served.get(5, TimeUnit.SECONDS) } }
        finally { server.close(); executor.shutdownNow() }
    }
    private fun failed(status: Int, body: String, method: String = "POST"): ApiError = response(status, body) { api ->
        try { runBlocking { if (method == "POST") api.command(JSONObject("{\"op\":\"create-session\",\"clientCommandId\":\"stable\"}")) else api.json("/read") }; fail("expected rejection"); error("unreachable") }
        catch (error: ApiError) { error }
    }
    @Test fun commandUnknownResultKeepsUncertainty() {
        val error = failed(200, "{\"ok\":false,\"code\":\"uncertain\",\"error\":\"结果待核对\"}")
        assertEquals("uncertain", error.code); assertTrue(error.uncertain)
    }
    @Test fun writesWithServerFailureKeepOriginalOperationWhileReadsDoNotClaimExecution() {
        for (status in listOf(500, 502, 503, 504)) assertTrue("write HTTP$status", failed(status, "{\"error\":\"failed\"}").uncertain)
        assertFalse(failed(500, "{}", "GET").uncertain)
    }
    @Test fun definiteConflictAndAuthenticationRejectionsAreNotUnknown() {
        assertFalse(failed(409, "{\"ok\":false,\"code\":\"conflict\"}").uncertain)
        assertFalse(failed(401, "{}").uncertain)
        assertFalse(failed(200, "{\"ok\":false,\"code\":\"bad-request\",\"error\":\"rejected\"}").uncertain)
    }
    @Test fun damagedWriteResponseRemainsUnknown() { assertTrue(failed(200, "invalid json").uncertain) }
    @Test fun successWithoutAnActualCommandResultRemainsUnknown() {
        assertTrue(failed(200, "{}").uncertain)
        assertTrue(failed(200, "{\"ok\":true,\"value\":{\"commandId\":\"stable\",\"state\":\"dispatching\"}}").uncertain)
    }
}
