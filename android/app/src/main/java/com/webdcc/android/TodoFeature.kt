package com.webdcc.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.webdcc.todo.ConversationRef
import com.webdcc.todo.TodoController
import com.webdcc.todo.TodoRules
import com.webdcc.todo.android.TodoScreen
import com.webdcc.todo.android.TodoViewModel
import kotlinx.coroutines.launch

private class TodoControllerFactory(private val controller: TodoController) : ViewModelProvider.Factory {
    @Suppress("UNCHECKED_CAST")
    override fun <T : ViewModel> create(modelClass: Class<T>): T {
        require(modelClass.isAssignableFrom(TodoViewModel::class.java))
        return TodoViewModel(controller) as T
    }
}

@Composable fun NativeTodoPage(s: AppState, vm: MobileViewModel, sheet: (String) -> Unit, ensureNotifications: () -> Unit = {}) {
    if (s.address.isBlank() || s.projectId.isBlank()) {
        Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
            Text("先选择一个项目")
            TextButton(onClick = { sheet("projects") }) { Text("选择项目") }
        }
        return
    }
    val controller = remember(s.address, s.projectId) { vm.todoController(s.projectId) }
    val summary by vm.todoModelSummary.collectAsStateWithLifecycle()
    val todoState by controller.state.collectAsStateWithLifecycle()
    var frozen by remember(controller.scope.key) { mutableStateOf<TodoModelSummary?>(null) }
    val draft = todoState.snapshot.draft
    val requestId = draft?.requestId
    LaunchedEffect(requestId, draft?.phase, summary) {
        frozen = if (requestId != null && draft?.phase != com.webdcc.todo.DraftPhase.INPUT) runCatching { vm.todoRequestSummary(controller.scope, requestId) }.getOrNull() else null
    }
    val caption = frozen ?: summary
    val todoVm: TodoViewModel = viewModel(key = "todo:${controller.scope.key}", factory = TodoControllerFactory(controller))
    TodoScreen(todoVm, requestedPlanId = s.todoOpenDraftId, onPlanRequestHandled = vm::consumeTodoDestination, onViewingPlan = vm::setTodoViewing, onOrganize = ensureNotifications, header = {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).heightIn(min = 48.dp).clickable { sheet("projects") }, verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Outlined.FolderOpen, null, Modifier.size(18.dp), tint = Muted)
                Text(s.project?.displayName ?: "项目待办", Modifier.padding(horizontal = 8.dp), maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 13.sp)
            }
            TextButton(onClick = { sheet("todoModel") }, modifier = Modifier.widthIn(max = 190.dp).semantics { contentDescription = "待办模型与思考" }) {
                Column {
                    Text(if (frozen != null || caption.error || !caption.useWebDcc) caption.model.ifBlank { "设置待办模型" } else s.selection.model.ifBlank { agentLabel(s.selection.agent) }, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 12.sp)
                    Text(if (frozen != null || caption.error || !caption.useWebDcc) caption.detail else "WebDCC · 思考 ${effortLabel(s.selection.effort)}", maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 10.sp, color = Muted)
                }
                Icon(Icons.Outlined.ExpandMore, null, Modifier.size(16.dp))
            }
        }
    })
}

@Composable fun RootNavigation(route: String, vm: MobileViewModel) {
    NavigationBar(containerColor = Paper, windowInsets = WindowInsets(0, 0, 0, 0)) {
        NavigationBarItem(selected = route == "home", onClick = vm::showConversations, icon = { Icon(Icons.Outlined.ChatBubbleOutline, null) }, label = { Text("对话", fontSize = 12.sp) })
        NavigationBarItem(selected = route == "todo", onClick = { vm.openTodos() }, icon = { Icon(Icons.Outlined.Checklist, null) }, label = { Text("待办", fontSize = 12.sp) })
    }
}

@Composable fun TodoCaptureSheet(s: AppState, vm: MobileViewModel, close: () -> Unit) {
    val latest = remember(s.sessionId) { reduceTurns(s.thread).lastOrNull { it.user != null } }
    val initialText = remember(s.sessionId) { s.draft.text.ifBlank { latest?.user?.data?.str("text").orEmpty() } }
    var text by rememberSaveable(s.sessionId) { mutableStateOf(initialText.take(TodoRules.MAX_INPUT)) }
    var error by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    SheetTitle("整理为待办", "只整理下方文字，你可以先修改。不会执行任务。")
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (initialText.length > TodoRules.MAX_INPUT) Text("原消息较长，当前带入前 ${TodoRules.MAX_INPUT} 字，请检查要整理的内容。", fontSize = 12.sp, color = Muted)
        OutlinedTextField(text, { if (it.length <= TodoRules.MAX_INPUT) text = it }, modifier = Modifier.fillMaxWidth(), label = { Text("要整理的内容") }, supportingText = { Text("${text.length} / ${TodoRules.MAX_INPUT}") }, minLines = 3, maxLines = 7)
        if (error.isNotBlank()) Text(error, color = Red, fontSize = 13.sp)
        Button(enabled = text.isNotBlank() && !busy, modifier = Modifier.fillMaxWidth(), onClick = {
            busy = true
            scope.launch {
                try { vm.captureTodo(text, ConversationRef(s.sessionId, latest?.id)); close() }
                catch (e: Exception) { error = e.message.orEmpty() }
                finally { busy = false }
            }
        }) { Text(if (busy) "正在保存原话…" else "带到待办中整理") }
        TextButton(onClick = { vm.openTodos(fromConversation = true); close() }, modifier = Modifier.fillMaxWidth(), enabled = !busy) { Text("打开现有待办") }
    }
}
