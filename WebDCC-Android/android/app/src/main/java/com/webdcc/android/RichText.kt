package com.webdcc.android

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.commonmark.Extension
import org.commonmark.ext.gfm.tables.*
import org.commonmark.node.*
import org.commonmark.parser.Parser
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import androidx.compose.foundation.Image
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalDensity


private val markdownParser: Parser = Parser.builder().extensions(listOf<Extension>(TablesExtension.create(), StrikethroughExtension.create(), TaskListItemsExtension.create())).build()
private val LocalMathExpressions = staticCompositionLocalOf<Map<String, MathExpression>> { emptyMap() }
private fun Node.children(): List<Node> = buildList { var n = firstChild; while (n != null) { add(n); n = n.next } }

@Composable fun RichText(text: String, modifier: Modifier = Modifier, onArtifact: ((String) -> Unit)? = null) {
    if (contentPageEnd(text, 0) < text.length) { PagedContent(text, modifier) { RichText(it, onArtifact = onArtifact) }; return }
    val prepared = remember(text) { prepareMathMarkdown(normalizeStandaloneSvg(text)) }
    val document = remember(prepared) { markdownParser.parse(prepared.markdown) }
    CompositionLocalProvider(LocalMathExpressions provides prepared.expressions) {
        Column(modifier, verticalArrangement = Arrangement.spacedBy(11.dp)) { document.children().forEach { MarkdownBlock(it, onArtifact) } }
    }
}
@Composable private fun MarkdownBlock(node: Node, onArtifact: ((String) -> Unit)? = null) {
    when (node) {
        is org.commonmark.node.Paragraph -> SelectionContainer { MarkdownInline(node, onArtifact) }
        is Heading -> SelectionContainer { MarkdownInline(node, onArtifact, fontSize = (when (node.level) { 1 -> 24; 2 -> 21; else -> 18 }).sp, fontWeight = FontWeight.SemiBold, lineHeight = 29.sp, modifier = Modifier.padding(top = 6.dp)) }
        is FencedCodeBlock -> {
            val language = node.info.orEmpty().substringBefore(' ')
            val title = if (language == "artifact") artifactFormTitle(node.literal) else null
            if (title != null && onArtifact != null) OutlinedButton(onClick = { onArtifact("") }, modifier = Modifier.fillMaxWidth()) { Text("交互表单 · $title") }
            else if (language in setOf("mermaid", "svg")) DiagramBlock(node.literal, language)
            else CodeBlock(node.literal.trimEnd('\n'), language)
        }
        is IndentedCodeBlock -> CodeBlock(node.literal.trimEnd('\n'), "")
        is BulletList -> Column(verticalArrangement = Arrangement.spacedBy(7.dp)) { node.children().forEach { child -> Row { Text("•", color = Muted, modifier = Modifier.width(20.dp)); Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) { child.children().forEach { MarkdownBlock(it, onArtifact) } } } } }
        is OrderedList -> Column(verticalArrangement = Arrangement.spacedBy(7.dp)) { node.children().forEachIndexed { i, child -> Row { Text("${node.markerStartNumber + i}.", color = Muted, modifier = Modifier.width(27.dp)); Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) { child.children().forEach { MarkdownBlock(it, onArtifact) } } } } }
        is BlockQuote -> Row { Box(Modifier.width(3.dp).heightIn(min = 24.dp).background(Line)); Column(Modifier.padding(start = 12.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) { node.children().forEach { MarkdownBlock(it, onArtifact) } } }
        is ThematicBreak -> HorizontalDivider(Modifier.padding(vertical = 5.dp), color = Line)
        is TableBlock -> MarkdownTable(node)
        is HtmlBlock -> { val math = LocalMathExpressions.current[node.literal.trim()]
            if (math != null) DisplayFormula(math) else SelectionContainer { Text(node.literal, color = Muted, style = MaterialTheme.typography.bodyMedium) }
        }
        else -> Column(verticalArrangement = Arrangement.spacedBy(7.dp)) { node.children().forEach { MarkdownBlock(it, onArtifact) } }
    }
}
@Composable private fun MarkdownInline(node: Node, onArtifact: ((String) -> Unit)? = null, fontSize: androidx.compose.ui.unit.TextUnit = 16.sp, fontWeight: FontWeight = FontWeight.Normal, lineHeight: androidx.compose.ui.unit.TextUnit = 26.sp, modifier: Modifier = Modifier) {
    val expressions = LocalMathExpressions.current
    val nodes = mutableListOf<Node>(); fun visit(n: Node) { nodes.add(n); n.children().forEach(::visit) }; visit(node)
    val present = nodes.filterIsInstance<HtmlInline>().mapNotNull { n -> expressions[n.literal]?.let { n.literal to it } }.distinctBy { it.first }
    val inline = mutableMapOf<String, InlineTextContent>()
    for ((key, expression) in present) {
        val rendered = formulaImage(expression, fontSize.value)
        val bitmap = rendered?.bitmap
        if (bitmap != null) {
            val density = LocalDensity.current
            inline[key] = InlineTextContent(Placeholder(with(density) { bitmap.width.toSp() }, with(density) { bitmap.height.toSp() }, PlaceholderVerticalAlign.Center)) { Image(bitmap.asImageBitmap(), expression.source, Modifier.fillMaxSize()) }
        }
    }
    Text(inlineText(node, onArtifact, expressions, inline.keys), inlineContent = inline, fontSize = fontSize, fontWeight = fontWeight, lineHeight = lineHeight, modifier = modifier)
}
@Composable private fun inlineText(node: Node, onArtifact: ((String) -> Unit)? = null, expressions: Map<String, MathExpression> = emptyMap(), images: Set<String> = emptySet()): AnnotatedString {
    val codeBackground = Soft
    val linkColor = Blue
    return buildAnnotatedString {
    fun appendNode(n: Node) {
        when (n) {
            is org.commonmark.node.Text -> append(n.literal)
            is Code -> withStyle(SpanStyle(fontFamily = Mono, fontSize = 14.sp, background = codeBackground)) { append(n.literal) }
            is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { n.children().forEach { appendNode(it) } }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { n.children().forEach { appendNode(it) } }
            is TaskListItemMarker -> append(if (n.isChecked) "☑ " else "☐ ")
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { n.children().forEach { appendNode(it) } }
            is Link -> {
                val safe = n.destination.startsWith("https://") || n.destination.startsWith("http://") || n.destination.startsWith("mailto:")
                if (safe) withLink(LinkAnnotation.Url(n.destination, TextLinkStyles(style = SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline)))) { n.children().forEach { appendNode(it) } }
                else if (onArtifact != null && !n.destination.contains(':') && !n.destination.startsWith("#")) withLink(LinkAnnotation.Clickable("artifact", TextLinkStyles(style = SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline))) { onArtifact(n.destination) }) { n.children().forEach { appendNode(it) } }
                else n.children().forEach { appendNode(it) }
            }
            is SoftLineBreak -> append("\n")
            is HardLineBreak -> append("\n")
            is HtmlInline -> { val math = expressions[n.literal]; if (math == null) append(n.literal) else if (n.literal in images) appendInlineContent(n.literal, math.source) else append(math.source) }
            is Image -> { append("[图片] "); n.children().forEach { appendNode(it) } }
            else -> n.children().forEach { appendNode(it) }
        }
    }
    node.children().forEach { appendNode(it) }
    }
}
@Composable fun CodeBlock(code: String, language: String = "", title: String = "") {
    if (contentPageEnd(code, 0) < code.length) { PagedContent(code) { CodeBlock(it, language, title.ifBlank { "代码 · 当前段" }) }; return }
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) { if (copied) { kotlinx.coroutines.delay(1600); copied = false } }
    Surface(color = Soft, shape = RoundedCornerShape(13.dp), modifier = Modifier.fillMaxWidth()) {
        Column {
            Row(Modifier.fillMaxWidth().padding(start = 13.dp, end = 5.dp), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                Text(title.ifBlank { language.ifBlank { "代码" } }, fontSize = 11.sp, color = Muted, modifier = Modifier.weight(1f))
                TextButton(onClick = { clipboard.setText(AnnotatedString(code)); copied = true }, contentPadding = PaddingValues(horizontal = 8.dp), modifier = Modifier.height(34.dp)) {
                    Glyph(Icons.Outlined.ContentCopy, null, Muted, 13); Spacer(Modifier.width(5.dp)); Text(if (copied) "已复制" else "复制", fontSize = 11.sp, color = Muted)
                }
            }
            SelectionContainer { Text(code, fontFamily = Mono, fontSize = 13.sp, lineHeight = 20.sp, modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 13.dp, end = 13.dp, bottom = 14.dp)) }
        }
    }
}
@Composable private fun PagedContent(text: String, modifier: Modifier = Modifier, render: @Composable (String) -> Unit) {
    var starts by remember(text.take(128)) { mutableStateOf(listOf(0)) }
    val start = starts.last().coerceAtMost(text.length)
    val end = contentPageEnd(text, start)
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            Text("长内容分段显示 · 第 ${starts.size} 段", color = Muted, fontSize = 11.sp, modifier = Modifier.weight(1f))
            TextButton(enabled = starts.size > 1, onClick = { starts = starts.dropLast(1) }) { Text("上一段", fontSize = 11.sp) }
            TextButton(enabled = end < text.length, onClick = { starts = starts + end }) { Text("下一段", fontSize = 11.sp) }
        }
        render(text.substring(start, end))
    }
}
@Composable private fun MarkdownTable(table: TableBlock) {
    val rows = table.children().flatMap { it.children() }
    Column(Modifier.horizontalScroll(rememberScrollState()).background(Soft, RoundedCornerShape(8.dp))) {
        rows.forEach { row ->
            Row(Modifier.padding(vertical = 8.dp)) {
                row.children().forEach { cell -> SelectionContainer { MarkdownInline(cell, fontSize = 13.sp, lineHeight = 20.sp, fontWeight = if (cell is TableCell && cell.isHeader) FontWeight.SemiBold else FontWeight.Normal, modifier = Modifier.width(160.dp).padding(horizontal = 10.dp)) } }
            }
            HorizontalDivider(color = Line)
        }
    }
}
