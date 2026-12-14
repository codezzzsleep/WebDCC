package com.webdcc.todo.android

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.webdcc.todo.*
import kotlinx.coroutines.launch

/** Place under the existing app's MaterialTheme. The host owns the Conversation / Todo navigation. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TodoScreen(
    vm: TodoViewModel, initialRoute: String = "boards", onBack: (() -> Unit)? = null,
    requestedPlanId: String? = null, onPlanRequestHandled: () -> Unit = {},
    header: @Composable () -> Unit = {},
    onViewingPlan: (String?, String?) -> Unit = { _, _ -> },
    onOrganize: () -> Unit = {},
) {
    val c = vm.controller
    val state by c.state.collectAsStateWithLifecycle()
    var route by rememberSaveable { mutableStateOf(initialRoute) }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    val board = state.snapshot.boards.find { it.id == selected }
    val snackbar = remember { SnackbarHostState() }
    var discard by remember { mutableStateOf(false) }
    var delete by remember { mutableStateOf(false) }
    var pageEpoch by remember { mutableIntStateOf(0) }
    val viewedPlan = if (route == "draft") state.snapshot.draft?.id else if (route == "detail") board?.id else null
    val viewedSession = if (route == "draft") state.snapshot.draft?.planningConversation?.sessionId else if (route == "detail") board?.planningConversation?.sessionId else null
    LaunchedEffect(viewedPlan, viewedSession) { onViewingPlan(viewedPlan, viewedSession) }
    DisposableEffect(Unit) { onDispose { onViewingPlan(null, null) } }
    LaunchedEffect(requestedPlanId, state.loaded, state.snapshot.draft?.id) {
        if (requestedPlanId != null && state.loaded) {
            pageEpoch++
            if (requestedPlanId == state.snapshot.draft?.id) route = "draft"
            else if (state.snapshot.boards.any { it.id == requestedPlanId }) { selected = requestedPlanId; route = "detail" }
            onPlanRequestHandled()
        }
    }
    val coroutine = rememberCoroutineScope()
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) vm.flushInput() }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer); vm.flushInput() }
    }
    LaunchedEffect(state.error) {
        if (state.error.isNotBlank()) { snackbar.showSnackbar(state.error); c.clearError() }
    }
    LaunchedEffect(state.snapshot.draft, route) { if (route == "draft" && state.loaded && state.snapshot.draft == null) route = "boards" }
    LaunchedEffect(board, route, state.loaded) { if (state.loaded && route == "detail" && board == null) route = "boards" }
    BackHandler(enabled = route != "boards") { route = "boards" }
    Scaffold(
        topBar = { Column { TopAppBar(title = { Text(when (route) { "draft" -> if (state.snapshot.draft?.phase == DraftPhase.READY) "确认待办" else "整理待办"; "detail" -> "计划"; else -> "待办" }) }, navigationIcon = {
            if (route != "boards" || onBack != null) IconButton(onClick = { if (route != "boards") route = "boards" else onBack?.invoke() }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "返回") }
        }, actions = {
            if (route == "draft") TextButton(enabled = !state.busy, onClick = { discard = true }) { Text("放弃草稿") }
            if (route == "detail") IconButton(onClick = { delete = true }) { Icon(Icons.Outlined.DeleteOutline, "删除计划") }
        }); if (route == "boards" || (route == "draft" && state.snapshot.draft?.phase != DraftPhase.READY)) header() } },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).padding(horizontal = 16.dp)) {
            when {
                !state.loaded -> Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text("正在读取待办，或读取尚未成功。原数据会保留。")
                    TextButton(onClick = { vm.action { load() } }) { Text("重新读取") }
                }
                route == "draft" -> state.snapshot.draft?.let { draft -> key(draft.id, pageEpoch) { DraftPage(draft, state.busy, vm,
                    onSaved = { route = "boards" }, onSpeechError = { coroutine.launch { snackbar.showSnackbar("这台手机暂不支持系统语音输入，请使用键盘输入") } }, onOrganize = onOrganize) } }
                route == "detail" && board != null -> key(board.id, pageEpoch) { BoardPage(board, vm) }
                else -> BoardsPage(state.snapshot, onNew = {
                    if (state.snapshot.draft != null) route = "draft"
                    else vm.action(onSuccess = { route = "draft" }) { startDraft() }
                }, onResume = { route = "draft" }, onOpen = { selected = it; route = "detail" }, onDraft = { id -> vm.action(onSuccess = { route = "draft" }) { activateDraft(id) } })
            }
        }
    }
    if (discard) AlertDialog(onDismissRequest = { discard = false }, title = { Text("放弃这份草稿？") }, text = {
        Text("原话与未保存的整理结果会移除。服务器已开始的规划对话会保留。")
    }, confirmButton = { TextButton(onClick = { vm.action(onSuccess = { discard = false; route = "boards" }) { discardDraft() } }) { Text("放弃草稿") } }, dismissButton = { TextButton(onClick = { discard = false }) { Text("继续编辑") } })
    if (delete && board != null) AlertDialog(onDismissRequest = { delete = false }, title = { Text("删除这份计划？") }, text = { Text("会删除手机上的待办，关联的 WebDCC 对话会保留。") },
        confirmButton = { TextButton(onClick = { vm.action(onSuccess = { delete = false; route = "boards" }) { deleteBoard(board.id) } }) { Text("删除") } }, dismissButton = { TextButton(onClick = { delete = false }) { Text("保留") } })
}

@Composable
private fun BoardsPage(snapshot: TodoSnapshot, onNew: () -> Unit, onResume: () -> Unit, onOpen: (String) -> Unit, onDraft: (String) -> Unit) {
    val existingDraft = snapshot.draft
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("把想法变成下一步", style = MaterialTheme.typography.titleLarge)
                Text("保存在这台手机上", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            FilledTonalIconButton(onClick = onNew) { Icon(Icons.Outlined.Add, "新建待办计划") }
        }
        if (existingDraft != null) OutlinedCard(onClick = onResume, Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("继续未保存的草稿", style = MaterialTheme.typography.titleSmall)
                Text(existingDraft.originalText.ifBlank { "说说要做什么" }, maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall)
            }
        }
        if (snapshot.boards.isEmpty() && snapshot.pendingDrafts.isEmpty()) Column(Modifier.weight(1f).fillMaxWidth(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
            Text("先说说你想做的事", style = MaterialTheme.typography.titleMedium)
            Text("AI 帮你拆成任务，你来调整和确认。", Modifier.padding(top = 8.dp, bottom = 24.dp), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Button(onClick = onNew) { Text("创建第一份待办") }
        } else LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp), contentPadding = PaddingValues(bottom = 24.dp)) {
            items(snapshot.pendingDrafts, key = { "draft:${it.id}" }) { draft ->
                OutlinedCard(onClick = { onDraft(draft.id) }, Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("继续未完成的草稿", style = MaterialTheme.typography.titleSmall)
                        Text(draft.originalText.ifBlank { "尚未填写原话" }, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Text(if (draft.requestId != null) "原整理请求已保留" else "尚未提交整理", style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
            items(snapshot.boards, key = TodoBoard::id) { board ->
                OutlinedCard(onClick = { onOpen(board.id) }, Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(board.plan.title, style = MaterialTheme.typography.titleMedium)
                        val done = board.plan.items.count { it.status == TodoStatus.DONE }
                        Text("$done / ${board.plan.items.size} 已完成", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                        board.plan.items.firstOrNull { item -> item.status == TodoStatus.OPEN && item.dependsOn.all { dep -> board.plan.items.find { it.id == dep }?.status == TodoStatus.DONE } }?.let { Text("下一步 · ${it.title}", maxLines = 2, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium) }
                    }
                }
            }
        }
    }
}

@Composable
private fun DraftPage(draft: TodoDraft, busy: Boolean, vm: TodoViewModel, onSaved: () -> Unit, onSpeechError: () -> Unit, onOrganize: () -> Unit) {
    val draftPlan = draft.plan
    var text by rememberSaveable(draft.id) { mutableStateOf(draft.originalText) }
    var manual by remember { mutableStateOf(false) }
    var revise by remember { mutableStateOf(false) }
    var manualTitle by rememberSaveable { mutableStateOf("") }
    if (draftPlan != null && draft.phase == DraftPhase.READY) {
        Column(Modifier.fillMaxSize()) {
            PlanPage(draftPlan, draft.originalText, Modifier.weight(1f), onUpdate = { next, after -> vm.action(onSuccess = after) { editDraftPlan(next) } },
                onToggle = null, onMove = { id, delta -> vm.action { move(null, id, delta) } },
                references = listOfNotNull(draft.source?.let { "来源对话" to it }, draft.planningConversation?.let { "查看整理对话" to it }), onOpen = vm.controller::openConversation)
            Button(onClick = { vm.action(onSuccess = onSaved) { saveDraft() } }, modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp), enabled = !busy) { Text("保存 ${draftPlan.items.size} 条待办") }
        }
        return
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("说一段话，理出要做的事", Modifier.padding(top = 12.dp), style = MaterialTheme.typography.titleLarge)
        OutlinedTextField(text, { value -> if (value.length <= TodoRules.MAX_INPUT) { text = value; vm.saveInput(draft.id, value) } },
            enabled = !busy && draft.phase == DraftPhase.INPUT, modifier = Modifier.fillMaxWidth(), minLines = 6, maxLines = 12,
            label = { Text("你的原话") }, placeholder = { Text("我想给手机端加一个待办，先确认交互，再做清单和任务关系图……") })
        if (draft.phase == DraftPhase.INPUT) {
            TodoSpeechButton(enabled = !busy, onTranscript = { spoken ->
                text = (text + "\n" + spoken).trim().take(TodoRules.MAX_INPUT)
                vm.saveInput(draft.id, text)
            }, onUnavailable = onSpeechError)
            Text("整理后可以改标题、补任务、调整顺序和依赖。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (busy) { LinearProgressIndicator(Modifier.fillMaxWidth()); Text("正在理解你的想法…", style = MaterialTheme.typography.bodyMedium) }
        else if (draft.message.isNotBlank()) Text(draft.message, style = MaterialTheme.typography.bodyMedium)
        Button(onClick = { onOrganize(); vm.action {
            if (draft.phase == DraftPhase.INPUT) updateInput(text)
            if (state.value.error.isBlank()) organize()
        } }, modifier = Modifier.fillMaxWidth(), enabled = !busy && text.isNotBlank() && vm.controller.canPlan) {
            Text(if (draft.phase in setOf(DraftPhase.WAITING, DraftPhase.REQUESTED)) "继续查看整理结果" else "AI 整理")
        }
        draft.planningConversation?.let { ref -> OutlinedButton(onClick = { vm.controller.openConversation(ref) }, modifier = Modifier.fillMaxWidth()) { Text("打开整理对话") } }
        if (draft.phase in setOf(DraftPhase.WAITING, DraftPhase.REQUESTED)) TextButton(enabled = !busy, onClick = { revise = true }, modifier = Modifier.fillMaxWidth()) { Text("修改原话后重新整理") }
        if (!vm.controller.canPlan) Text("连接 WebDCC 后可使用 AI 整理，也可以先手动添加。", style = MaterialTheme.typography.bodySmall)
        if (draft.phase == DraftPhase.INPUT) TextButton(onClick = { manual = true }, modifier = Modifier.fillMaxWidth()) { Text("手动创建计划") }
        Spacer(Modifier.height(16.dp))
    }
    if (revise) AlertDialog(onDismissRequest = { revise = false }, title = { Text("重新整理这段原话？") }, text = { Text("会保留原话供你修改。下次点击 AI 整理会使用当前模型设置发起新请求，可能产生新的模型费用。原请求不会自动重发。") },
        confirmButton = { TextButton(onClick = { vm.action(onSuccess = { revise = false }) { reviseDraft() } }) { Text("修改原话") } }, dismissButton = { TextButton(onClick = { revise = false }) { Text("返回") } })
    if (manual) AlertDialog(onDismissRequest = { manual = false }, title = { Text("创建计划") }, text = {
        OutlinedTextField(manualTitle, { manualTitle = it }, label = { Text("计划名称") }, singleLine = true)
    }, confirmButton = { TextButton(enabled = manualTitle.isNotBlank(), onClick = {
        vm.action(onSuccess = { manual = false }) { updateInput(text); if (state.value.error.isBlank()) makeManualPlan(manualTitle) }
    }) { Text("创建") } }, dismissButton = { TextButton(onClick = { manual = false }) { Text("取消") } })
}

@Composable
private fun BoardPage(board: TodoBoard, vm: TodoViewModel) {
    PlanPage(board.plan, board.originalText, Modifier.fillMaxSize(),
        onUpdate = { plan, after -> vm.action(onSuccess = after) { updateBoard(board.id, plan) } },
        onToggle = { item -> vm.action { toggle(board.id, item.id) } },
        onMove = { id, delta -> vm.action { move(board.id, id, delta) } },
        references = listOfNotNull(board.source?.let { "来源对话" to it }, board.planningConversation?.let { "整理对话" to it }), onOpen = vm.controller::openConversation)
}

@Composable
private fun PlanPage(
    plan: TodoPlan, original: String, modifier: Modifier, onUpdate: (TodoPlan, () -> Unit) -> Unit,
    onToggle: ((TodoItem) -> Unit)?, onMove: (String, Int) -> Unit,
    references: List<Pair<String, ConversationRef>>, onOpen: (ConversationRef) -> Unit,
) {
    var diagram by rememberSaveable { mutableStateOf(false) }
    var source by rememberSaveable { mutableStateOf(false) }
    var editTitle by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<TodoItem?>(null) }
    var adding by remember { mutableStateOf(false) }
    var overflow by remember { mutableStateOf(false) }
    Column(modifier) {
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f).clickable { editTitle = true }) {
                Text(plan.title, style = MaterialTheme.typography.headlineSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (plan.summary.isNotBlank()) Text(plan.summary, Modifier.padding(top = 6.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 3, overflow = TextOverflow.Ellipsis)
            }
            Box {
                IconButton(onClick = { overflow = true }) { Icon(Icons.Outlined.MoreVert, "计划选项") }
                DropdownMenu(overflow, onDismissRequest = { overflow = false }) {
                    DropdownMenuItem(text = { Text("编辑计划名称和说明") }, onClick = { editTitle = true; overflow = false })
                    DropdownMenuItem(text = { Text(if (source) "收起原话与待确认问题" else "查看原话与待确认问题") }, onClick = { source = !source; overflow = false })
                    references.forEach { (label, ref) -> DropdownMenuItem(text = { Text(label) }, onClick = { onOpen(ref); overflow = false }) }
                }
            }
        }
        if (plan.questions.isNotEmpty() && !source) TextButton(onClick = { source = true }) { Text("有 ${plan.questions.size} 个问题待确认") }
        if (source) OutlinedCard(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
            Column(Modifier.heightIn(max = 180.dp).verticalScroll(rememberScrollState()).padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("原话", style = MaterialTheme.typography.labelLarge)
                Text(original.ifBlank { "手动创建" }, style = MaterialTheme.typography.bodySmall)
                if (plan.questions.isNotEmpty()) {
                    Text("待确认 · 可编辑相关任务后勾选", style = MaterialTheme.typography.labelLarge)
                    plan.questions.forEachIndexed { index, question -> Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(question, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                        IconButton(onClick = { onUpdate(plan.copy(questions = plan.questions.filterIndexed { at, _ -> at != index })) {} }) { Icon(Icons.Outlined.Check, "已确认，移除这个问题") }
                    } }
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            FilterChip(selected = !diagram, onClick = { diagram = false }, label = { Text("清单") })
            FilterChip(selected = diagram, onClick = { diagram = true }, label = { Text("关系图") })
            Spacer(Modifier.weight(1f))
            TextButton(enabled = plan.items.size < TodoRules.MAX_TASKS, onClick = { adding = true }) { Icon(Icons.Outlined.Add, null); Text("添加") }
        }
        if (diagram) TodoDiagram(plan, Modifier.weight(1f).fillMaxWidth(), onEdit = { editing = it })
        else TodoTaskList(plan, Modifier.weight(1f), onEdit = { editing = it }, onToggle = onToggle, onMove = onMove)
    }
    if (editing != null || adding) TodoItemEditor(plan, editing, onDismiss = { editing = null; adding = false }, onSave = { next -> onUpdate(next) { editing = null; adding = false } })
    if (editTitle) TodoPlanEditor(plan, onDismiss = { editTitle = false }, onSave = { next -> onUpdate(next) { editTitle = false } })
}
