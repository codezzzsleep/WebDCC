package com.webdcc.android

import org.json.JSONObject
import java.security.MessageDigest

data class CodeLine(val text: String, val old: String, val new: String, val kind: Char) {
    val number get() = new.ifBlank { old }
    val side get() = if (new.isBlank() && old.isNotBlank()) "old" else "new"
    val code get() = if (kind in listOf('+', '-', ' ')) text.drop(1) else text
}

/** File headers are metadata only outside a hunk; +++ can also be valid added code. */
fun diffLines(text: String): List<CodeLine> {
    var old = 0; var new = 0; var inHunk = false
    val hunk = Regex("^@@ -(\\d+)(?:,\\d+)? \\+(\\d+)(?:,\\d+)? @@.*")
    return buildList {
        text.lineSequence().forEach { line ->
            val match = hunk.matchEntire(line)
            when {
                match != null -> {
                    old = match.groupValues[1].toInt(); new = match.groupValues[2].toInt(); inHunk = true
                    add(CodeLine(line, "", "", '@'))
                }
                line.startsWith("diff --git ") -> inHunk = false
                inHunk && line.startsWith("+") -> add(CodeLine(line, "", (new++).toString(), '+'))
                inHunk && line.startsWith("-") -> add(CodeLine(line, (old++).toString(), "", '-'))
                inHunk && line.startsWith(" ") -> add(CodeLine(line, (old++).toString(), (new++).toString(), ' '))
                line == "\\ No newline at end of file" -> add(CodeLine("文件末尾没有换行", "", "", '!'))
                !inHunk && (line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode ") || line.startsWith("deleted file mode ")) -> Unit
                line.isNotBlank() -> add(CodeLine(line, "", "", '!'))
            }
        }
    }
}

data class DisplayCodeLine(val line: CodeLine, val code: String, val continuation: Boolean = false)
fun displayCodeLines(lines: List<CodeLine>, diff: Boolean): List<DisplayCodeLine> = buildList {
    lines.forEach { line ->
        val code = (if (diff) line.code else line.text).replace("\t", "    ")
        if (code.isEmpty()) add(DisplayCodeLine(line, ""))
        else {
            var from = 0
            while (from < code.length) {
                var end = minOf(from + 400, code.length)
                if (end < code.length && code[end - 1].isHighSurrogate() && code[end].isLowSurrogate()) end--
                add(DisplayCodeLine(line, code.substring(from, end), from > 0)); from = end
            }
        }
    }
}

data class ReviewNote(
    val id: String = "", val sessionId: String, val scope: String, val path: String,
    val line: String = "", val side: String = "new", val text: String = "", val excerpt: String = ""
) {
    val location get() = when { line.isBlank() -> "整个文件"; side == "old" -> "旧第 $line 行 · 删除行"; else -> "第 $line 行" }
    val editorKey get() = if (id.isBlank()) "new:$scope:$path:$side:$line" else "edit:$id:${text.hashCode()}"
    fun json() = obj("id" to id, "sessionId" to sessionId, "scope" to scope, "path" to path, "line" to line, "side" to side, "text" to text, "excerpt" to excerpt)
    companion object {
        fun parse(o: JSONObject) = ReviewNote(o.str("id"), o.str("sessionId"), o.str("scope"), o.str("path"), o.str("line"), o.str("side", "new"), o.str("text"), o.str("excerpt"))
    }
}

fun reviewScope(sessionId: String, changes: List<FileChange>): String {
    val data = sessionId + "\n" + changes.joinToString("\n") { listOf(it.path, it.kind, it.added, it.removed, it.diffFileId, it.diff, it.note).joinToString("\u0000") }
    return MessageDigest.getInstance("SHA-256").digest(data.toByteArray()).joinToString("") { "%02x".format(it) }.take(24)
}

fun appendReviewNotes(draft: Draft, notes: List<ReviewNote>): Draft {
    if (notes.isEmpty()) return draft
    val body = buildString {
        append("请按以下审阅意见检查并修改：\n")
        notes.groupBy { it.path }.forEach { (path, fileNotes) ->
            append("\n@$path\n")
            fileNotes.forEach { note ->
                append("- ${note.location}：${note.text.trim().replace("\n", "\n  ")}\n")
                if (note.side == "old" && note.excerpt.isNotBlank()) append("  被删除的代码：${note.excerpt}\n")
            }
        }
    }.trimEnd()
    return draft.copy(text = draft.text.let { if (it.isBlank()) body else "$it\n\n$body" })
}

fun compactModeLabel(mode: String) = when (mode.removePrefix(":")) {
    "workspace", "workspace-write" -> "编辑"
    "read-only", "plan" -> "只读"
    "workspace-auto" -> "自动审核"
    "default" -> "标准"
    "danger-full-access", "bypassPermissions" -> "完全访问"
    else -> mode.ifBlank { "默认" }
}
