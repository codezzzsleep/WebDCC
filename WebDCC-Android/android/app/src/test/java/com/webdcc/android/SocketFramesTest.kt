package com.webdcc.android

import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class SocketFramesTest {
    @Test fun `a slow first decoder cannot be overtaken by a later frame`() = runBlocking {
        val frames = SocketFrames(); val received = mutableListOf<String>()
        frames.offer("title"); frames.offer("status"); frames.offer("cursor")
        frames.consume { text ->
            if (text == "title") delay(20)
            received += text
            if (received.size == 3) frames.close()
        }
        assertEquals(listOf("title", "status", "cursor"), received)
    }
    @Test fun `queue bounds include the frame currently being decoded and budget is released afterwards`() = runBlocking {
        val frames = SocketFrames(capacity = 8, maxChars = 6)
        assertTrue(frames.offer("aaa")); assertTrue(frames.offer("bbb")); assertFalse(frames.offer("c"))
        val received = mutableListOf<String>()
        frames.consume { text ->
            received += text
            if (text == "aaa") assertFalse(frames.offer("c"))
            if (text == "bbb") assertTrue(frames.offer("c"))
            if (text == "c") frames.close()
        }
        assertEquals(listOf("aaa", "bbb", "c"), received)
    }
    @Test fun `frame count and oversized text are rejected without unbounded retention`() {
        val frames = SocketFrames(capacity = 2, maxChars = 6)
        assertFalse(frames.offer("1234567")); assertTrue(frames.offer("a")); assertTrue(frames.offer("b")); assertFalse(frames.offer("c"))
        frames.close(); assertFalse(frames.offer("d"))
    }
}
