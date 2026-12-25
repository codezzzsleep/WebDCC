package com.webdcc.android

import java.security.MessageDigest
import org.commonmark.node.AbstractVisitor
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.parser.IncludeSourceSpans
import org.commonmark.parser.Parser

private val codeProtectionParser = Parser.builder().includeSourceSpans(IncludeSourceSpans.BLOCKS).build()

/** Math is extracted before CommonMark consumes TeX backslashes and underscores. */
data class MathExpression(val tex: String, val source: String, val display: Boolean)
data class MathMarkdown(val markdown: String, val expressions: Map<String, MathExpression>)

fun prepareMathMarkdown(source: String): MathMarkdown {
    val lineOffsets = mutableListOf(0)
    source.forEachIndexed { index, c -> if (c == '\n') lineOffsets.add(index + 1) }
    val protected = mutableListOf<IntRange>()
    val tree = codeProtectionParser.parse(source)
    tree.accept(object : AbstractVisitor() {
        fun protect(node: org.commonmark.node.Node) {
            val spans = node.sourceSpans
            if (spans.isNotEmpty()) {
                val first = spans.first(); val last = spans.last()
                protected.add((lineOffsets[first.lineIndex] + first.columnIndex) until (lineOffsets[last.lineIndex] + last.columnIndex + last.length))
            }
        }
        override fun visit(node: FencedCodeBlock) = protect(node)
        override fun visit(node: IndentedCodeBlock) = protect(node)
    })
    protected.sortBy { it.first }; var protectedIndex = 0
    val prefix = "wdccmath-" + MessageDigest.getInstance("SHA-256").digest(source.toByteArray()).take(8).joinToString("") { "%02x".format(it) }
    val out = StringBuilder(); val math = linkedMapOf<String, MathExpression>()
    var i = 0; var fence: Char? = null; var fenceSize = 0; var lineStart = true
    fun escaped(index: Int): Boolean { var p = index - 1; while (p >= 0 && source[p] == '\\') p--; return (index - p - 1) % 2 == 1 }
    while (i < source.length) {
        while (protectedIndex < protected.size && protected[protectedIndex].last < i) protectedIndex++
        if (protectedIndex < protected.size && i in protected[protectedIndex]) {
            val end = protected[protectedIndex].last + 1
            out.append(source, i, end); i = end; lineStart = source.getOrNull(i - 1) == '\n'; continue
        }
        if (lineStart) {
            var at = i; while (at < source.length && at - i < 4 && source[at] == ' ') at++
            val marker = source.getOrNull(at)
            if (at - i <= 3 && (marker == '`' || marker == '~')) {
                var end = at; while (source.getOrNull(end) == marker) end++
                val size = end - at
                val lineEnd = source.indexOf('\n', end).let { if (it < 0) source.length else it }
                val closesFence = fence == marker && size >= fenceSize && source.substring(end, lineEnd).isBlank()
                if (size >= 3 && (fence == null || closesFence)) {
                    if (fence == null) { fence = marker; fenceSize = size } else { fence = null; fenceSize = 0 }
                    val eol = source.indexOf('\n', end).let { if (it < 0) source.length else it + 1 }
                    out.append(source, i, eol); i = eol; lineStart = true; continue
                }
            }
        }
        if (fence != null) { out.append(source[i]); lineStart = source[i] == '\n'; i++; continue }
        if (source[i] == '`' && !escaped(i)) {
            var e = i; while (source.getOrNull(e) == '`') e++
            val run = source.substring(i, e); var close = source.indexOf(run, e)
            while (close >= 0 && (source.getOrNull(close - 1) == '`' || source.getOrNull(close + run.length) == '`')) close = source.indexOf(run, close + run.length)
            if (close >= 0) { val end = close + run.length; out.append(source, i, end); lineStart = source[end - 1] == '\n'; i = end; continue }
        }
        // Destination/title strings and autolinks are not mathematical content.
        if (source[i] == '<' && (source.startsWith("<http", i) || source.startsWith("<mailto:", i))) {
            val e = source.indexOf('>', i + 1); if (e >= 0) { out.append(source, i, e + 1); i = e + 1; lineStart = false; continue }
        }
        if (source[i] == ']' && source.getOrNull(i + 1) == '(') {
            var e = i + 2; var depth = 1
            while (e < source.length && depth > 0) { if (!escaped(e)) { if (source[e] == '(') depth++; if (source[e] == ')') depth-- }; e++ }
            if (depth == 0) { out.append(source, i, e); i = e; lineStart = false; continue }
        }
        val dollar = source[i] == '$' && !escaped(i)
        val slash = source[i] == '\\' && !escaped(i) && source.getOrNull(i + 1) in listOf('(', '[')
        if (dollar || slash) {
            val size = if (slash || source.getOrNull(i + 1) == '$') 2 else 1
            val closeToken = if (slash) (if (source[i + 1] == '[') "\\]" else "\\)") else "$".repeat(size)
            val start = i + size; var end = source.indexOf(closeToken, start)
            while (end >= 0 && (escaped(end) || dollar && size == 1 && (source.getOrNull(end + 1) == '$' || source.getOrNull(end + 1)?.isDigit() == true))) end = source.indexOf(closeToken, end + closeToken.length)
            val tex = if (end >= 0) source.substring(start, end) else ""
            val display = slash && source[i + 1] == '[' || dollar && size == 2
            if (end >= 0 && tex.isNotBlank() && !tex.first().isWhitespace() && (!tex.contains('\n') || display) || end >= 0 && display && tex.isNotBlank()) {
                val last = end + closeToken.length
                val key = "<$prefix-${math.size}/>"
                math[key] = MathExpression(tex.trim(), source.substring(i, last), display)
                if (display) out.append("\n\n").append(key).append("\n\n") else out.append(key)
                i = last; lineStart = display; continue
            }
        }
        out.append(source[i]); lineStart = source[i] == '\n'; i++
    }
    return MathMarkdown(out.toString(), math)
}

fun mathRenderProblem(tex: String): String? {
    if (tex.length > 4096) return "公式较长，请查看源码"
    if (Regex("\\\\(?:input|include|includegraphics|write|openout|read|special|href|url|htmlClass|htmlStyle|def|gdef|newcommand|renewcommand)\\b").containsMatchIn(tex)) return "该公式包含不支持的扩展命令"
    var depth = 0
    for (i in tex.indices) {
        var previous = i - 1; while (previous >= 0 && tex[previous] == '\\') previous--
        if ((i - previous - 1) % 2 == 0) {
            if (tex[i] == '{' && ++depth > 64) return "公式嵌套较深，请查看源码"
            if (tex[i] == '}' && --depth < 0) return "公式尚未完整或括号不匹配"
        }
    }
    if (depth != 0) return "公式尚未完整或括号不匹配"
    return null
}

/** The artifact skill also permits a complete standalone SVG without a code fence. */
fun normalizeStandaloneSvg(source: String): String {
    val rows = source.split('\n'); val out = mutableListOf<String>()
    var i = 0; var fence = ""; var size = 0
    val fencePattern = Regex("^ {0,3}(`{3,}|~{3,})(.*)$")
    while (i < rows.size) {
        val row = rows[i]; val match = fencePattern.matchEntire(row)
        if (match != null) {
            val run = match.groupValues[1]
            if (fence.isEmpty()) { fence = run.take(1); size = run.length }
            else if (run.startsWith(fence) && run.length >= size && match.groupValues[2].isBlank()) fence = ""
        }
        if (fence.isEmpty() && Regex("^ {0,3}<svg\\b", RegexOption.IGNORE_CASE).containsMatchIn(row)) {
            var end = i
            while (end < rows.size && !Regex("</svg>\\s*$", RegexOption.IGNORE_CASE).containsMatchIn(rows[end])) end++
            if (end < rows.size) {
                val svg = rows.subList(i, end + 1).joinToString("\n")
                val marker = "`".repeat(maxOf(3, (Regex("`+").findAll(svg).maxOfOrNull { it.value.length } ?: 0) + 1))
                out.add(""); out.add(marker + "svg"); out.add(svg); out.add(marker); out.add("")
                i = end + 1; continue
            }
        }
        out.add(row); i++
    }
    return out.joinToString("\n")
}
