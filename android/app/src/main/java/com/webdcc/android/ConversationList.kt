package com.webdcc.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DragHandle
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt

/** Preview stays local to the gesture. Commit only on drop; cancellation restores the list. */
@Composable fun ConversationList(
    tasks: List<Task>, manual: Boolean, modifier: Modifier = Modifier,
    onOpen: (String) -> Unit, onReorder: (List<String>) -> Unit
) {
    val state = rememberLazyListState()
    val latestTasks by rememberUpdatedState(tasks)
    val latestCommit by rememberUpdatedState(onReorder)
    val feedback = LocalHapticFeedback.current
    val edge = with(LocalDensity.current) { 56.dp.toPx() }
    val maxStep = with(LocalDensity.current) { 12.dp.toPx() }
    var preview by remember { mutableStateOf<List<Task>?>(null) }
    var originalIds by remember { mutableStateOf<List<String>>(emptyList()) }
    var originalFirst by remember { mutableIntStateOf(0) }
    var originalScroll by remember { mutableIntStateOf(0) }
    var dragging by remember { mutableStateOf<String?>(null) }
    var pointerY by remember { mutableFloatStateOf(0f) }
    var grabY by remember { mutableFloatStateOf(0f) }
    var itemHeight by remember { mutableIntStateOf(0) }
    val displayed = preview ?: tasks

    fun finish(cancelled: Boolean) {
        val moved = preview
        dragging = null; preview = null
        if (cancelled && moved != null) state.requestScrollToItem(originalFirst, originalScroll)
        if (!cancelled && moved != null && moved.map { it.id } != originalIds)
            latestCommit(moved.map { it.id })
    }

    fun move(direction: Float) {
        val id = dragging ?: return
        val current = preview ?: return
        val from = current.indexOfFirst { it.id == id }
        if (from < 0) return
        val center = pointerY - grabY + itemHeight / 2f
        val candidates = state.layoutInfo.visibleItemsInfo.filter { info ->
            val index = current.indexOfFirst { it.id == info.key }
            index >= 0 && current[index].pinned == current[from].pinned &&
                if (direction > 0) index > from && center > info.offset + info.size / 2f
                else direction < 0 && index < from && center < info.offset + info.size / 2f
        }
        val target = (if (direction > 0) candidates.maxByOrNull { it.index } else candidates.minByOrNull { it.index }) ?: return
        val to = current.indexOfFirst { it.id == target.key }
        val first = state.firstVisibleItemIndex
        val offset = state.firstVisibleItemScrollOffset
        preview = current.toMutableList().apply { add(to, removeAt(from)) }
        // Stable item keys otherwise anchor the viewport to the row being moved away.
        if (from == first || to == first) state.requestScrollToItem(first, offset)
        feedback.performHapticFeedback(HapticFeedbackType.TextHandleMove)
    }

    LaunchedEffect(tasks.map { it.id }) {
        if (dragging != null && tasks.none { it.id == dragging }) finish(true)
    }
    LaunchedEffect(dragging) {
        while (dragging != null) {
            withFrameNanos { }
            val layout = state.layoutInfo
            val top = layout.viewportStartOffset.toFloat() + edge
            val bottom = layout.viewportEndOffset.toFloat() - edge
            val step = when {
                pointerY < top -> -maxStep * ((top - pointerY) / edge).coerceIn(0f, 1f)
                pointerY > bottom -> maxStep * ((pointerY - bottom) / edge).coerceIn(0f, 1f)
                else -> 0f
            }
            if (step != 0f && state.scrollBy(step) != 0f) move(step)
        }
    }

    fun nudge(index: Int, target: Int) {
        if (target !in displayed.indices || displayed[index].pinned != displayed[target].pinned) return
        latestCommit(displayed.toMutableList().apply { add(target, removeAt(index)) }.map { it.id })
    }

    Box(modifier.clipToBounds().pointerInput(state) {
        detectDragGesturesAfterLongPress(
            onDragStart = { offset ->
                val item = state.layoutInfo.visibleItemsInfo.firstOrNull { offset.y >= it.offset && offset.y < it.offset + it.size }
                if (item != null && latestTasks.any { it.id == item.key }) {
                    preview = latestTasks.toList(); originalIds = latestTasks.map { it.id }; dragging = item.key as String
                    originalFirst = state.firstVisibleItemIndex; originalScroll = state.firstVisibleItemScrollOffset
                    pointerY = offset.y; grabY = offset.y - item.offset; itemHeight = item.size
                    feedback.performHapticFeedback(HapticFeedbackType.LongPress)
                }
            },
            onDrag = { change, amount ->
                if (dragging != null) { change.consume(); pointerY += amount.y; move(amount.y) }
            },
            onDragEnd = { finish(false) },
            onDragCancel = { finish(true) }
        )
    }) {
        LazyColumn(Modifier.fillMaxSize(), state = state, userScrollEnabled = dragging == null,
            contentPadding = PaddingValues(bottom = 110.dp)) {
            itemsIndexed(displayed, key = { _, task -> task.id }) { index, task ->
                val lifted = task.id == dragging
                val up = index > 0 && displayed[index - 1].pinned == task.pinned
                val down = index < displayed.lastIndex && displayed[index + 1].pinned == task.pinned
                var row = Modifier.animateItem(fadeInSpec = null, fadeOutSpec = null)
                    .graphicsLayer { alpha = if (lifted) 0f else 1f }
                row = if (lifted) row.clearAndSetSemantics { } else row.semantics {
                    stateDescription = "第 ${index + 1} 个对话" + if (task.pinned) "，已置顶" else ""
                    customActions = buildList {
                        if (up) add(CustomAccessibilityAction("向上移动") { nudge(index, index - 1); true })
                        if (down) add(CustomAccessibilityAction("向下移动") { nudge(index, index + 1); true })
                    }
                }
                Column(row) {
                    ConversationRow(task, manual, dragging == null, up, down,
                        { onOpen(task.id) }, { nudge(index, index - 1) }, { nudge(index, index + 1) })
                    HorizontalDivider(Modifier.padding(start = 63.dp), color = Line.copy(alpha = .7f))
                }
            }
        }
        val moving = displayed.find { it.id == dragging }
        if (moving != null) {
            Surface(Modifier.fillMaxWidth().offset { IntOffset(0, (pointerY - grabY).roundToInt()) }.padding(horizontal = 8.dp),
                shape = RoundedCornerShape(16.dp), color = Soft, shadowElevation = 8.dp) {
                ConversationRow(moving, manual, false, false, false, {}, {}, {})
            }
        }
    }
}

@Composable private fun ConversationRow(
    task: Task, manual: Boolean, enabled: Boolean, canUp: Boolean, canDown: Boolean,
    open: () -> Unit, up: () -> Unit, down: () -> Unit
) {
    var menu by remember(task.id) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().clickable(enabled = enabled, onClick = open)
        .padding(start = 20.dp, end = if (manual) 12.dp else 20.dp, top = 17.dp, bottom = 17.dp),
        verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(11.dp)) {
        AgentMark(task.agent)
        Column(Modifier.weight(1f)) {
            Text(task.title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(task.status)
                Text(" · ${agentLabel(task.agent)}", color = Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (task.pinned) { Spacer(Modifier.width(6.dp)); Glyph(Icons.Outlined.PushPin, "已置顶", Muted, 12) }
            }
        }
        Column(horizontalAlignment = Alignment.End) {
            Text(relativeTime(task.updatedAt), fontSize = 11.sp, color = Muted, modifier = Modifier.padding(top = 3.dp))
            if (manual) Box {
                IconButton(onClick = { menu = true }, enabled = enabled, modifier = Modifier.size(48.dp)) {
                    Glyph(Icons.Outlined.DragHandle, "拖动排序：${task.title}", Muted, 22)
                }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem(text = { Text("向上移动") }, enabled = canUp, onClick = { menu = false; up() })
                    DropdownMenuItem(text = { Text("向下移动") }, enabled = canDown, onClick = { menu = false; down() })
                }
            }
        }
    }
}
