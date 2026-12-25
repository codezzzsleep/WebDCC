package com.webdcc.todo.android

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.webdcc.todo.TodoItem
import com.webdcc.todo.TodoPlan
import com.webdcc.todo.TodoRules
import com.webdcc.todo.TodoStatus

/** Scrollable native nodes and native vector paths; no WebView, image rendering or inferred edges. */
@Composable
internal fun TodoDiagram(plan: TodoPlan, modifier: Modifier = Modifier, onEdit: (TodoItem) -> Unit) {
    val layers = TodoRules.layers(plan.items)
    val columns = layers.maxOfOrNull { minOf(3, it.size) } ?: 1
    val width = (columns * 236 + 32).dp
    val positions = linkedMapOf<String, Pair<Int, Int>>()
    var row = 1
    layers.forEach { layer -> layer.chunked(3).forEach { chunk ->
        val x0 = ((columns - chunk.size) * 236) / 2 + 16
        chunk.forEachIndexed { column, item -> positions[item.id] = (x0 + column * 236) to (row * 138 + 16) }
        row++
    } }
    val edge = MaterialTheme.colorScheme.outlineVariant
    val primary = MaterialTheme.colorScheme.primary
    Box(modifier.horizontalScroll(rememberScrollState()).verticalScroll(rememberScrollState())) {
        Box(Modifier.width(width).height((row * 138 + 32).dp)) {
            Canvas(Modifier.fillMaxSize()) {
                fun connect(start: Offset, end: Offset) {
                    val mid = (start.y + end.y) / 2
                    drawPath(Path().apply { moveTo(start.x, start.y); cubicTo(start.x, mid, end.x, mid, end.x, end.y) }, edge, style = Stroke(1.5.dp.toPx()))
                    drawLine(primary, Offset(end.x - 4.dp.toPx(), end.y - 7.dp.toPx()), end, 1.5.dp.toPx())
                    drawLine(primary, Offset(end.x + 4.dp.toPx(), end.y - 7.dp.toPx()), end, 1.5.dp.toPx())
                }
                plan.items.forEach { item ->
                    val (x, y) = positions.getValue(item.id)
                    val end = Offset((x + 110).dp.toPx(), y.dp.toPx())
                    if (item.dependsOn.isEmpty()) connect(Offset(size.width / 2, 116.dp.toPx()), end)
                    else item.dependsOn.forEach { dep ->
                        val (px, py) = positions.getValue(dep)
                        connect(Offset((px + 110).dp.toPx(), (py + 100).dp.toPx()), end)
                    }
                }
            }
            Card(Modifier.offset(x = ((columns * 236 + 32 - 220) / 2).dp, y = 16.dp).width(220.dp).height(100.dp), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)) {
                Column(Modifier.padding(16.dp)) {
                    Text("目标", style = MaterialTheme.typography.labelMedium)
                    Text(plan.title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
            plan.items.forEach { item ->
                val (x, y) = positions.getValue(item.id)
                OutlinedCard(onClick = { onEdit(item) }, modifier = Modifier.offset(x.dp, y.dp).width(220.dp).height(100.dp)) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(if (item.status == TodoStatus.DONE) "已完成" else "待办", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                        Text(item.title, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}
