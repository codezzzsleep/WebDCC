package com.webdcc.android

import android.content.Intent
import android.os.Bundle
import android.os.Build
import android.Manifest
import android.provider.Settings
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.combine
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.enableEdgeToEdge
import androidx.activity.SystemBarStyle
import androidx.activity.viewModels
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.platform.LocalDensity
import androidx.lifecycle.compose.collectAsStateWithLifecycle

class MainActivity : ComponentActivity() {
    private val vm: MobileViewModel by viewModels()
    private var notificationNavigation by mutableIntStateOf(0)
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { vm.refreshNotificationAccess() }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { val theme by vm.themeMode.collectAsStateWithLifecycle(); MobileTheme(theme) { MobileApp(vm, ::requestNotifications, notificationNavigation, ::ensureTaskNotifications) } }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                var viewed = ""
                var monitorKey = ""
                combine(vm.state, vm.notificationsEnabled, vm.notificationAccess) { state, enabled, access -> Triple(state, enabled, access) }.collect { (state, enabled, access) ->
                    val selected = state.visibleSessionId
                    TaskVisibility.origin = if (state.route == "todo") state.todoVisiblePlanningOrigin.orEmpty() else state.address; TaskVisibility.sessionId = if (state.route == "todo") state.todoVisiblePlanningSessionId.orEmpty() else selected
                    TaskVisibility.workspaceId = if (state.route == "todo") com.webdcc.todo.TodoScope.PERSONAL_WORKSPACE else ""
                    TaskVisibility.personalTodo = state.route == "todo"
                    TaskVisibility.todoPlanId = if (state.route == "todo") state.todoVisiblePlanId.orEmpty() else ""
                    if (selected.isNotBlank() && viewed != state.address + selected) {
                        TaskNotifications(this@MainActivity).cancelTask(state.address, selected); viewed = state.address + selected
                    }
                    // Progress cursors change on every streamed item. They must not
                    // trigger preference writes and service starts on the UI thread.
                    if (!enabled || !access) {
                        val key = "disabled:$enabled:$access"
                        if (key != monitorKey) { monitorKey = key; TaskMonitorService.stop(this@MainActivity) }
                    } else if (state.connection == "online") {
                        val seed = vm.monitorSeed()
                        val key = monitorSeedSignature(seed)
                        if (key != monitorKey) { monitorKey = key; TaskMonitorService.reconcile(this@MainActivity, seed, enabled, access) }
                    }
                    if (enabled && !access && Build.VERSION.SDK_INT >= 33 && !vm.notificationPermissionAsked() && state.tasks.values.any { it.status in setOf("running", "waiting") }) {
                        vm.markNotificationPermissionAsked(); notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                }
            }
        }
        if (savedInstanceState == null || intent?.action == TaskNotifications.OPEN_TASK) receive(intent) else vm.start()
    }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); receive(intent) }
    private fun receive(intent: Intent?) {
        if (intent?.action == TaskNotifications.OPEN_TASK) {
            notificationNavigation++; vm.openNotification(intent.getStringExtra("origin").orEmpty(), intent.getStringExtra("sessionId").orEmpty())
            intent.action = Intent.ACTION_MAIN // A later configuration restore must not replay a consumed tap.
            intent.data = null; intent.removeExtra("origin"); intent.removeExtra("sessionId")
        }
        else if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            vm.start(usePreset = false)
            vm.handleIncoming(intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty())
        } else vm.start()
    }
    private fun requestNotifications() {
        vm.refreshNotificationAccess()
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED &&
            (!vm.notificationPermissionAsked() || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))) {
            vm.markNotificationPermissionAsked(); notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
    }
    private fun ensureTaskNotifications() {
        vm.refreshNotificationAccess()
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED && !vm.notificationPermissionAsked()) {
            vm.markNotificationPermissionAsked(); notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
    override fun onStart() { super.onStart(); TaskVisibility.foreground = true; vm.refreshNotificationAccess(); vm.setForeground(true) }
    override fun onStop() { if (!isChangingConfigurations) TaskVisibility.foreground = false; vm.setForeground(false); super.onStop() }
}

data class SheetTarget(val name: String, val event: Event? = null, val turn: Turn? = null)

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun MobileApp(vm: MobileViewModel, requestNotifications: () -> Unit, notificationNavigation: Int, ensureTaskNotifications: () -> Unit = {}) {
    val s by vm.state.collectAsStateWithLifecycle()
    var sheet by remember { mutableStateOf<SheetTarget?>(null) }
    LaunchedEffect(notificationNavigation) { if (notificationNavigation > 0) sheet = null }
    val snackbar = remember { SnackbarHostState() }
    val pages = rememberSaveableStateHolder()
    val imeVisible = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    var pickKey by rememberSaveable { mutableStateOf("") }
    var pickProject by rememberSaveable { mutableStateOf("") }
    var pickOrigin by rememberSaveable { mutableStateOf("") }
    // Registration outlives the sheet and survives the system document picker.
    val documentPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) vm.upload(uri, pickKey, pickProject, pickOrigin)
        pickKey = ""; pickProject = ""; pickOrigin = ""
    }
    LaunchedEffect(s.notice) { if (s.notice.isNotBlank()) { snackbar.showSnackbar(s.notice, duration = SnackbarDuration.Short); vm.clearNotice() } }
    BackHandler(enabled = s.route !in setOf("home", "preset") && sheet == null && !(s.route == "connect" && s.address.isBlank())) { vm.back() }
    Surface(color = Paper, modifier = Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding()) {
            Column(Modifier.fillMaxSize()) {
                if (s.route !in setOf("connect", "preset", "todo")) ConnectionBanner(s, vm)
                if (s.route in setOf("chat", "new", "viewer", "artifacts")) ServerSwitcher(s, vm) { sheet = SheetTarget("servers") }
                Box(Modifier.weight(1f)) { when (s.route) {
                    "preset" -> PresetConnectionScreen(s, vm) { sheet = SheetTarget(it) }
                    "connect" -> ConnectScreen(s, vm) { sheet = SheetTarget(it) }
                    "home" -> pages.SaveableStateProvider("home:${s.address}") { HomeScreen(s, vm) { sheet = SheetTarget(it) } }
                    "todo" -> pages.SaveableStateProvider("todo:personal") { NativeTodoPage(s, vm, sheet = { sheet = SheetTarget(it) }, ensureNotifications = ensureTaskNotifications) }
                    "new" -> pages.SaveableStateProvider("new:${s.address}:${s.projectId}") { NewTaskScreen(s, vm) { sheet = SheetTarget(it) } }
                    "chat" -> pages.SaveableStateProvider("chat:${s.address}:${s.sessionId}") { ChatScreen(s, vm, { sheet = SheetTarget(it) }, { sheet = SheetTarget("activity", turn = it) }, { sheet = SheetTarget("request", event = it) }) }
                    "artifacts" -> pages.SaveableStateProvider("artifacts:${s.address}:${s.sessionId}") { ArtifactsPage(s, vm) }
                    "viewer" -> s.viewer?.let { v -> pages.SaveableStateProvider("viewer:${s.address}:${s.sessionId}:${v.reviewScope}:${v.diffMode}:${v.path}:${v.changes.hashCode()}") { ViewerScreen(s, vm) } }
                } }
                if (s.route in setOf("home", "todo") && !imeVisible) RootNavigation(s.route, vm)
            }
            SnackbarHost(snackbar, modifier = Modifier.align(androidx.compose.ui.Alignment.BottomCenter).padding(bottom = if (s.route in setOf("new", "chat")) 145.dp else if (s.route == "viewer" && !s.viewer?.reviewScope.isNullOrBlank()) 100.dp else 12.dp))
        }
    }
    if (s.switchingServer) Dialog(onDismissRequest = {}, properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false)) {
        Surface(shape = MaterialTheme.shapes.large, color = Paper) {
            Row(Modifier.padding(24.dp), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(16.dp)); Text("正在保存输入并切换服务器…")
            }
        }
    }
    sheet?.let { target ->
        ModalBottomSheet(onDismissRequest = { sheet = null }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Paper, dragHandle = { BottomSheetDefaults.DragHandle(color = Line) }) {
            val requestId = target.event?.let { it.data.str(if (it.kind == "question") "questionId" else "approvalId") }.orEmpty()
            pages.SaveableStateProvider("sheet:${s.address}:${target.name}:${s.projectId}:${s.sessionId}:$requestId") {
                SheetContent(target, s, vm, { sheet = null }, { sheet = SheetTarget(it) }, { types ->
                    pickKey = s.draftKey; pickProject = s.task?.workspaceId ?: s.projectId; pickOrigin = s.address
                    documentPicker.launch(types)
                }, requestNotifications)
            }
        }
    }
}
