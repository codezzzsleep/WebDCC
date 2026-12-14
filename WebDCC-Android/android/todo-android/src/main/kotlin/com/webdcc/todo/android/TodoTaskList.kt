package com.webdcc.todo.android

import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DragHandle
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import com.webdcc.todo.TodoItem
import com.webdcc.todo.TodoPlan
import com.webdcc.todo.TodoStatus
import kotlin.math.abs

@Composable
internal fun TodoTaskList(
    plan: TodoPlan,
    modifier: Modifier = Modifier,
    editable: Boolean = true,
    onEdit: (TodoItem) -> Unit,
    onToggle: ((TodoItem) -> Unit)?,
    onMove: (String, Int) -> Unit,
) {
    var dragged by remember { mutableStateOf<String?>(null) }
    var offset by remember { mutableFloatStateOf(0f) }
    val centers = remember { mutableMapOf<String, Float>() }
    val currentPlan by rememberUpdatedState(plan)
    val currentMove by rememberUpdatedState(onMove)
    LazyColumn(modifier, contentPadding = PaddingValues(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        itemsIndexed(plan.items, key = { _, item -> item.id }) { index, item ->
            DisposableEffect(item.id) { onDispose { centers.remove(item.id) } }
            var menu by remember { mutableStateOf(false) }
            OutlinedCard(
                onClick = { if (editable) onEdit(item) },
                modifier = Modifier.fillMaxWidth().onGloballyPositioned { centers[item.id] = it.boundsInRoot().center.y }
                    .zIndex(if (dragged == item.id) 1f else 0f)
                    .graphicsLayer { translationY = if (dragged == item.id) offset else 0f },
            ) {
                Row(Modifier.fillMaxWidth().padding(start = 6.dp, end = 2.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (onToggle != null) Checkbox(checked = item.status == TodoStatus.DONE, onCheckedChange = { onToggle(item) })
                    else Text("${index + 1}", Modifier.width(36.dp).padding(start = 8.dp), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Column(Modifier.weight(1f).padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(item.title, style = MaterialTheme.typography.bodyLarge, textDecoration = if (item.status == TodoStatus.DONE) TextDecoration.LineThrough else null)
                        if (item.notes.isNotBlank()) Text(item.notes, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        item.dueDate?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary) }
                        if (item.dependsOn.isNotEmpty()) Text("先完成：" + item.dependsOn.mapNotNull { id -> plan.items.find { it.id == id }?.title }.joinToString("、"), style = MaterialTheme.typography.labelSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    if (editable) Box {
                        IconButton(onClick = { menu = true }, modifier = Modifier.semantics {
                            customActions = listOf(
                                CustomAccessibilityAction("上移") { currentMove(item.id, -1); true },
                                CustomAccessibilityAction("下移") { currentMove(item.id, 1); true },
                            )
                        }.pointerInput(item.id) {
                            var start = 0f
                            detectDragGesturesAfterLongPress(
                                onDragStart = { dragged = item.id; offset = 0f; start = centers[item.id] ?: 0f },
                                onDragCancel = { dragged = null; offset = 0f },
                                onDragEnd = {
                                    val now = currentPlan.items
                                    val from = now.indexOfFirst { it.id == item.id }
                                    // Use only mounted visible rows. Dragging never scrolls or taps completion controls.
                                    val candidates = centers.filterKeys { it in now.map(TodoItem::id) }.toMutableMap().apply { put(item.id, start) }
                                    val target = candidates.minByOrNull { abs(it.value - (start + offset)) }?.key
                                    val to = now.indexOfFirst { it.id == target }
                                    if (from >= 0 && to >= 0 && to != from) currentMove(item.id, to - from)
                                    dragged = null; offset = 0f
                                },
                                onDrag = { change, amount -> change.consume(); offset += amount.y },
                            )
                        }) { Icon(Icons.Outlined.DragHandle, "长按拖动排序，点击可上移或下移") }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            DropdownMenuItem(text = { Text("上移") }, enabled = index > 0, onClick = { onMove(item.id, -1); menu = false })
                            DropdownMenuItem(text = { Text("下移") }, enabled = index < plan.items.lastIndex, onClick = { onMove(item.id, 1); menu = false })
                        }
                    }
                }
            }
        }
    }
}
