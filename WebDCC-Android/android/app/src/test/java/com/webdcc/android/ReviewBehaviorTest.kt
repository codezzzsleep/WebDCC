package com.webdcc.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ReviewBehaviorTest {
    @Test fun diffKeepsCodeThatLooksLikeFileHeaders() {
        val lines = diffLines("diff --git a/a.cpp b/a.cpp\nindex old..new 100644\n--- a/a.cpp\n+++ b/a.cpp\n@@ -10,2 +10,2 @@\n---counter;\n+++counter;\n context")
        assertEquals(4, lines.size)
        assertEquals("--counter;", lines[1].code)
        assertEquals("++counter;", lines[2].code)
        assertEquals("old", lines[1].side)
        assertEquals("10", lines[1].number)
        assertEquals("10", lines[2].number)
    }
    @Test fun blankDiffLinesAndMultipleHunksKeepTheirCoordinates() {
        val lines = diffLines("@@ -3,2 +3,3 @@\n \n-\n+ \n+more\n@@ -20 +21 @@\n-old\n+new")
        assertEquals("3", lines[1].old)
        assertEquals("3", lines[1].new)
        assertEquals("", lines[2].code)
        assertEquals("4", lines[2].old)
        assertEquals("4", lines[3].new)
        assertEquals("5", lines[4].new)
        assertEquals("20", lines[6].old)
        assertEquals("21", lines[7].new)
    }
    @Test fun longUnicodeLinesAreReadableFragmentsWithOneOriginalAnchor() {
        val code = "a".repeat(398) + "🙂" + "中文".repeat(700)
        val line = CodeLine("+$code", "", "7", '+')
        val rows = displayCodeLines(listOf(line), true)
        assertTrue(rows.size > 1)
        assertEquals(code, rows.joinToString("") { it.code })
        assertTrue(rows.drop(1).all { it.continuation && it.line.number == "7" })
        assertTrue(rows.all { !it.code.first().isLowSurrogate() && !it.code.last().isHighSurrogate() })
    }
    @Test fun reviewScopeKeepsSessionsAndRevisionsApart() {
        val change = FileChange("src/a.kt", "modify", 1, 1, "@@ -1 +1 @@\n-a\n+b")
        assertEquals(reviewScope("s", listOf(change)), reviewScope("s", listOf(change.copy())))
        assertNotEquals(reviewScope("s", listOf(change)), reviewScope("other", listOf(change)))
        assertNotEquals(reviewScope("s", listOf(change)), reviewScope("s", listOf(change.copy(diff = "@@ -1 +1 @@\n-b\n+c"))))
    }
    @Test fun stagedNotesPreserveDraftAttachmentsAndDistinguishDeletedLines() {
        val attachment = Attachment("f", "image.png", "image/png")
        val draft = Draft("原来的要求", listOf(attachment))
        val notes = listOf(
            ReviewNote("1", "s", "r", "src/a.kt", "8", "old", "不要删除校验\n补充边界情况", "require(value != null)"),
            ReviewNote("2", "s", "r", "src/a.kt", "12", "new", "这里需要处理错误"),
            ReviewNote("3", "s", "r", "README.md", text = "增加说明 🙂")
        )
        val result = appendReviewNotes(draft, notes)
        assertTrue(result.text.startsWith("原来的要求\n\n"))
        assertTrue(result.text.contains("旧第 8 行 · 删除行"))
        assertTrue(result.text.contains("被删除的代码：require(value != null)"))
        assertTrue(result.text.contains("第 12 行"))
        assertTrue(result.text.contains("补充边界情况"))
        assertTrue(result.text.contains("增加说明 🙂"))
        assertEquals(1, Regex("@src/a.kt").findAll(result.text).count())
        assertEquals(draft.attachments, result.attachments)
    }
    @Test fun savedNotesRoundTripWithoutLosingScopeOrLocation() {
        val note = ReviewNote("id", "session", "revision", "src/中文.kt", "9", "old", "保留这行 🙂\n第二条原因", "--counter;")
        val restored = ReviewNote.parse(JSONObject(note.json().toString()))
        assertEquals(note, restored)
        assertEquals("旧第 9 行 · 删除行", restored.location)
    }
}
