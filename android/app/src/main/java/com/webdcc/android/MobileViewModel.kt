package com.webdcc.android

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URLEncoder
import java.security.MessageDigest
import com.webdcc.todo.*
import com.webdcc.todo.android.AndroidTodoStorage
import com.webdcc.todo.android.AndroidPlanningJournal
import com.webdcc.todo.android.OkHttpPlanningTransport

class MobileViewModel(app: Application) : AndroidViewModel(app) {
    private val preset = StartupPreset.parse(BuildConfig.DEFAULT_LAUNCH_URL, BuildConfig.DEFAULT_SESSION_ID, BuildConfig.DEFAULT_PRESET_ID)
    private val _state = MutableStateFlow(AppState(route = if (preset == null) "connect" else "preset"))
    val state: StateFlow<AppState> = _state
    private val preferences = app.getSharedPreferences("appearance", Application.MODE_PRIVATE)
    private val _themeMode = MutableStateFlow(startupTheme(preferences.getString("theme_mode", null), BuildConfig.DEFAULT_DARK))
    val themeMode: StateFlow<ThemeMode> = _themeMode
    private val _reviewWrap = MutableStateFlow(preferences.getBoolean("review_wrap", true))
    val reviewWrap: StateFlow<Boolean> = _reviewWrap
    private val _reviewFont = MutableStateFlow(preferences.getInt("review_font", 14).coerceIn(12, 18))
    val reviewFont: StateFlow<Int> = _reviewFont
    private val notificationPreferences = app.getSharedPreferences(TaskMonitorService.PREFS, Application.MODE_PRIVATE)
    private val _notificationsEnabled = MutableStateFlow(notificationPreferences.getBoolean("enabled", true))
    val notificationsEnabled: StateFlow<Boolean> = _notificationsEnabled
    private val _notificationAccess = MutableStateFlow(TaskNotifications(app).allowed())
    val notificationAccess: StateFlow<Boolean> = _notificationAccess
    fun refreshNotificationAccess() { _notificationAccess.value = TaskNotifications(getApplication()).allowed() }
    fun notificationPermissionAsked() = notificationPreferences.getBoolean("permission_asked", false)
    fun markNotificationPermissionAsked() { notificationPreferences.edit().putBoolean("permission_asked", true).apply() }
    fun setNotificationsEnabled(value: Boolean) {
        notificationPreferences.edit().putBoolean("enabled", value).apply(); _notificationsEnabled.value = value
        if (!value) { TaskMonitorService.stop(getApplication()); TaskNotifications(getApplication()).cancelEvents() }
    }
    fun monitorSeed(): JSONObject {
        val s = _state.value
        val tasks = s.tasks.values.filter { it.status in setOf("running", "waiting") }.sortedBy { it.id }.map { task ->
            val thread = s.threads[task.id] ?: ThreadData()
            obj("id" to task.id, "title" to task.title, "status" to task.status, "after" to maxOf(task.lastSeq, thread.afterSeq),
                "pending" to JSONArray(pendingRequests(thread).filter { it.seq > 0 }.map { it.json() }))
        }
        return obj("origin" to s.address, "feedAfter" to feedAfter, "tasks" to JSONArray(tasks))
    }
    fun openNotification(server: String, id: String) {
        pendingStartup = StartupDestination(server, id, true)
        if (!started) start(usePreset = preset?.origin == server, explicit = pendingStartup)
        else if (!_state.value.binding) {
            if (_state.value.route == "preset" && preset?.origin == server) retryStartupPreset()
            else applyStartupDestination()
        }
    }
    fun setReviewWrap(value: Boolean) { preferences.edit().putBoolean("review_wrap", value).apply(); _reviewWrap.value = value }
    fun setReviewFont(value: Int) { val size = value.coerceIn(12, 18); preferences.edit().putInt("review_font", size).apply(); _reviewFont.value = size }
    private val effortPreferences = mutableMapOf<String, String>()
    private val vault = ConnectionVault(app)
    private val _serverProfiles = MutableStateFlow(runCatching { vault.profiles() }.getOrDefault(emptyList()))
    val serverProfiles: StateFlow<List<ServerProfile>> = _serverProfiles
    private val serverSwitches = Mutex()
    fun serverName(origin: String = _state.value.address) = _serverProfiles.value.find { it.origin == origin }?.name ?: defaultServerName(origin)
    private fun reloadServerProfiles() { _serverProfiles.value = vault.profiles() }
    fun refreshServers() { runCatching { reloadServerProfiles() }.onFailure { _state.update { s -> s.copy(notice = "服务器配置暂时无法读取，原数据已保留") } } }
    fun renameServer(origin: String, name: String) { try { vault.rename(origin, name); reloadServerProfiles() } catch (e: Exception) { _state.update { it.copy(notice = e.message.orEmpty()) } } }
    fun removeServer(origin: String) {
        if (_state.value.binding || _state.value.switchingServer) return
        if (_state.value.address == origin) _state.update { it.copy(switchingServer = true) }
        viewModelScope.launch { serverSwitches.withLock {
            try {
                persistCurrentServer()
                vault.remove(origin); reloadServerProfiles()
                TaskNotifications(getApplication()).cancelServer(origin)
                TaskMonitorService.profilesChanged(getApplication())
                if (_state.value.address == origin) activateServer(vault.activeOrigin())
            } catch (e: Exception) { if (e is CancellationException) throw e; _state.update { it.copy(notice = e.message.orEmpty(), switchingServer = false) } }
        } }
    }
    fun switchServer(origin: String) {
        if (_state.value.binding || _state.value.switchingServer) return
        if (origin == _state.value.address) { applyStartupDestination(); return }
        _state.update { it.copy(switchingServer = true) }
        viewModelScope.launch { serverSwitches.withLock {
            try { activateServer(origin) }
            catch (e: Exception) { if (e is CancellationException) throw e; _state.update { it.copy(switchingServer = false, notice = e.message ?: "切换未完成，原数据已保留") }; openSocket() }
        } }
    }
    private suspend fun persistCurrentServer() {
        saveJob?.cancelAndJoin(); draftJob?.cancelAndJoin()
        if (_state.value.address.isBlank()) return
        val key = local.currentKey(); val data = snapshotData()
        check(writes.withLock { withContext(Dispatchers.IO) { local.write(data, key) } }) { "当前草稿未能保存，已暂停切换，请检查手机存储" }
    }
    private suspend fun activateServer(origin: String) {
        epoch++; reconnect?.cancel(); socket?.cancel(); socket = null; draftJob?.cancel()
        persistCurrentServer()
        api?.client?.dispatcher?.cancelAll()
        if (origin.isBlank()) {
            api = null; feedAfter = 0; creation = null; loads.clear(); actionCommands.clear()
            _state.value = AppState(route = "connect", connection = "unbound"); return
        }
        val (address, cookie) = withContext(Dispatchers.IO) { vault.select(origin); vault.address(origin) to vault.cookie(origin) }
        epoch++; reloadServerProfiles(); api = cookie?.let { MobileApi(address, it) }
        local.useServer(origin); feedAfter = 0; creation = null; loads.clear(); catalogLoads.clear(); actionCommands.clear(); retryCount = 0; realtimePaused = false
        _state.value = AppState(route = "home", address = origin, connection = if (cookie == null) "expired" else "connecting")
        restore()
        _state.update { it.copy(route = "home", address = origin, switchingServer = false, connection = if (cookie == null) "expired" else "connecting", connectionError = if (cookie == null) "这台服务器需要更新连接链接，已有数据仍保留" else "") }
        applyStartupDestination()
        if (api != null) { refreshAll(); openSocket() }
    }
    private val local = LocalStore(app)
    private var api: MobileApi? = null
    private val todoControllers = mutableMapOf<String, TodoController>()
    private val todoNotificationIndex = TodoNotificationIndex(app)
    private val directRuntime by lazy { TodoDirectRuntime.get(getApplication()) }
    private val _todoModelSummary = MutableStateFlow(TodoModelSummary())
    val todoModelSummary: StateFlow<TodoModelSummary> = _todoModelSummary
    init { viewModelScope.launch { refreshTodoModelSummary() } }
    suspend fun readTodoModelSettings(): TodoModelSettings = directRuntime.store.settings()
    suspend fun saveTodoModelSettings(settings: TodoModelSettings) { directRuntime.store.saveSettings(settings); refreshTodoModelSummary() }
    private suspend fun refreshTodoModelSummary() {
        try {
            val settings = directRuntime.store.settings(); val c = settings.custom
            _todoModelSummary.value = TodoModelSummary(settings.useWebDcc, c.model, "${c.protocol.label} · 思考 ${c.effort.ifBlank { if (c.thinking == AnthropicThinking.DEFAULT) "模型默认" else if (c.thinking == AnthropicThinking.ADAPTIVE) "自适应" else "预算 ${c.thinkingBudget}" }}")
        } catch (_: Exception) { _todoModelSummary.value = TodoModelSummary(model = "模型设置需检查", detail = "点击重新设置", error = true) }
    }
    suspend fun todoRequestSummary(scope: TodoScope, id: String): TodoModelSummary? {
        val job = directRuntime.store.read(directHash(scope.key + "\n" + id))
        if (job != null) return TodoModelSummary(false, job.config.model, "${job.config.protocol.label} · 思考 ${job.config.effort.ifBlank { "模型默认" }}")
        val record = AndroidPlanningJournal(getApplication(), scope).read(id) ?: return null
        val create = JSONObject(record).optJSONObject("create") ?: return null
        return TodoModelSummary(true, create.str("model").ifBlank { "WebDCC 原生默认" }, "WebDCC · 思考 ${effortLabel(create.str("reasoningEffort"))}")
    }
    private var socket: WebSocket? = null
    private var reconnect: Job? = null
    private var saveJob: Job? = null
    private var draftJob: Job? = null
    private var foreground = true
    private var epoch = 0
    private var feedAfter = 0L
    private var retryCount = 0
    private var realtimePaused = false
    private val catalogLoads = mutableSetOf<String>()
    private val sends = Mutex()
    private val writes = Mutex()
    private val authWrites = Mutex()
    private val loads = mutableSetOf<String>()
    private val clientId = commandId()
    private var creation: JSONObject? = null
    private val actionCommands = mutableMapOf<String, JSONObject>()
    private val startupPreferences = app.getSharedPreferences("startup_defaults", Application.MODE_PRIVATE)
    private var started = false
    private var pendingStartup: StartupDestination? = null
    private var bindingAutomatically = false
    private var presetRetry: Job? = null
    private var presetRetryCount = 0
    private var presetRetryAllowed = false
    private var lastAuthRecovery = 0L
    val hasStartupPreset get() = preset != null
    val startupOrigin get() = preset?.origin.orEmpty()
    val usesStartupServer get() = preset != null && api?.origin == preset.origin

    /** The activity supplies intent priority before any automatic connection or navigation. */
    fun start(usePreset: Boolean = true, explicit: StartupDestination? = null) {
        if (started) return
        started = true
        val cookie: String?; val address: String
        try { cookie = vault.cookie(); address = vault.address(); reloadServerProfiles() }
        catch (_: Exception) { _state.update { it.copy(route = "connect", connection = "unbound", connectionError = "服务器配置无法读取，原数据已保留。请重新打开后重试。") }; return }
        val origin = notificationOrigin(address)
        pendingStartup = explicit ?: preset?.takeIf { usePreset }?.let { StartupDestination(it.origin, it.sessionId) }
        if (usePreset && preset?.shouldBind(startupPreferences.getString("applied_preset", null), origin, !cookie.isNullOrBlank()) == true) {
            bind(preset.launchUrl, automatic = true)
            return
        }
        if (!cookie.isNullOrBlank() && address.isNotBlank()) {
            api = MobileApi(address, cookie)
            local.useServer(api!!.origin)
            restore()
            _state.update { it.copy(address = api!!.origin, route = "home", connection = "connecting") }
            applyStartupDestination()
            viewModelScope.launch { refreshAll(); openSocket() }
        } else if (address.isNotBlank()) {
            local.useServer(origin); restore(); _state.update { it.copy(address = origin, route = "home", connection = "expired") }; applyStartupDestination()
        } else _state.update { it.copy(route = "connect", connection = "unbound") }
    }
    private fun applyStartupDestination() {
        val target = pendingStartup ?: return
        if (_state.value.address != target.origin) {
            if (_serverProfiles.value.any { it.origin == target.origin }) { switchServer(target.origin); return }
            pendingStartup = null
            if (target.explicit) _state.update { it.copy(notice = "这台服务器已移除，请重新添加连接后查看通知。") }
            return
        }
        if (_state.value.connection == "expired") {
            _state.update { it.copy(notice = "请先更新 ${serverName(target.origin)} 的连接，再打开这条通知。") }; return
        }
        pendingStartup = null
        val generation = epoch
        if (target.sessionId.isBlank()) _state.update { it.copy(route = "home", viewer = null) }
        else {
            val todo = todoNotificationIndex.find(target.origin, target.sessionId)
            if (target.explicit && todo != null) {
                viewModelScope.launch {
                    val controller = todoController(todo.workspaceId)
                    controller.load()
                    if (generation != epoch || _state.value.address != target.origin) return@launch
                    val snapshot = controller.state.value.snapshot
                    val currentRequest = snapshot.draft?.takeIf { it.id == todo.planId }?.requestId
                        ?: snapshot.boards.find { it.id == todo.planId }?.planningRequestId
                    if (todo.requestId != null && currentRequest != null && currentRequest != todo.requestId) {
                        _state.update { it.copy(route = "todo", projectId = todo.workspaceId, viewer = null, notice = "这是早先一次整理的通知，当前草稿已更新。") }
                        return@launch
                    }
                    if (snapshot.draft?.id == todo.planId || snapshot.boards.any { it.id == todo.planId }) {
                        _state.update { it.copy(route = "todo", projectId = todo.workspaceId, todoOpenDraftId = todo.planId, viewer = null) }
                        if (snapshot.draft?.phase in setOf(DraftPhase.WAITING, DraftPhase.REQUESTED)) controller.organize(allowNewCommands = false)
                    } else if (target.sessionId.startsWith("direct-")) _state.update { it.copy(route = "todo", projectId = todo.workspaceId, viewer = null, notice = "这份待办草稿已移除，请查看当前待办。") }
                    else openTask(target.sessionId)
                }
                return
            }
            openTask(target.sessionId)
            _state.update { it.copy(scrollRequests = it.scrollRequests + (target.sessionId to ((it.scrollRequests[target.sessionId] ?: 0L) + 1))) }
        }
    }
    fun retryStartupPreset() {
        val value = preset ?: return
        if (pendingStartup == null) pendingStartup = StartupDestination(value.origin, value.sessionId)
        bind(value.launchUrl, automatic = true)
    }
    private fun schedulePresetRetry(delayMs: Long = presetRetryDelay(presetRetryCount++)) {
        presetRetry?.cancel()
        if (!foreground || !presetRetryAllowed) return
        presetRetry = viewModelScope.launch {
            delay(delayMs)
            presetRetry = null
            if (foreground && _state.value.route == "preset" && !_state.value.binding) retryStartupPreset()
        }
    }
    private fun cancelAutomaticLogin() {
        presetRetry?.cancel(); presetRetry = null; presetRetryAllowed = false
        if (bindingAutomatically && _state.value.binding) { epoch++; _state.update { it.copy(binding = false) } }
        bindingAutomatically = false
    }
    private fun restore() {
        val saved = local.read()
        effortPreferences.clear()
        saved.optJSONObject("effortPreferences")?.let { o -> o.keys().forEach { effortPreferences[it] = o.str(it) } }
        feedAfter = saved.optLong("feedAfter")
        creation = saved.optJSONObject("creation")
        val threads = saved.items("threads").associate { row ->
            row.str("sessionId") to ThreadData(events = row.items("events").map { Event.parse(it) }, hasMore = row.optBoolean("hasMore"), loaded = false)
        }
        val drafts = saved.optJSONObject("drafts")?.let { o -> o.keys().asSequence().associateWith { Draft.parse(o.getJSONObject(it)) } } ?: emptyMap()
        val selection = saved.optJSONObject("selection")
        _state.update { it.copy(
            projects = saved.items("projects").map { Project.parse(it) },
            tasks = saved.items("tasks").map { Task(it.str("id"), sessionMetadata(it.getJSONObject("raw")), it.optLong("feedSeq")) }.associateBy { it.id },
            threads = threads, drafts = drafts, pending = saved.items("pending").map { PendingMessage.parse(it) }.map { p -> if (p.status == "sending") p.copy(status = "pending") else p },
            settingChanges = readSettingChanges(saved.optJSONArray("settingChanges")),
            reviewNotes = saved.items("reviewNotes").map { ReviewNote.parse(it) },
            conversationOrders = ConversationOrder.readMap(saved.optJSONObject("conversationOrders")),
            projectId = saved.str("projectId"), notice = local.readNotice, selection = if (selection == null) Selection() else Selection(selection.str("agent", "codex"), selection.str("providerId").ifBlank { null }, selection.str("model"), selection.str("mode", "workspace"), selection.str("effort"), selection.optBoolean("explicitModel"))
        ) }
    }
    private fun save(immediate: Boolean = false) {
        saveJob?.cancel()
        saveJob = viewModelScope.launch {
            if (!immediate) delay(250)
            val generation = epoch
            val key = local.currentKey()
            val data = snapshotData()
            if (generation != epoch) return@launch
            writes.withLock { withContext(Dispatchers.IO) { local.write(data, key) } }
        }
    }
    private suspend fun snapshotData(): JSONObject {
        val s = _state.value
        val efforts = effortPreferences.toMap()
        val create = creation?.copyJson()
        val feed = feedAfter
        return withContext(Dispatchers.Default) {
            val draftJson = JSONObject().also { o -> s.drafts.forEach { (k, v) -> o.put(k, v.json()) } }
            val data = obj("feedAfter" to feed, "projectId" to s.projectId, "effortPreferences" to JSONObject(efforts as Map<*, *>),
                "reviewNotes" to JSONArray(s.reviewNotes.map { it.json() }),
                "conversationOrders" to ConversationOrder.writeMap(s.conversationOrders),
                "projects" to JSONArray(s.projects.map { obj("id" to it.id, "name" to it.name, "path" to it.path, "archived" to it.archived, "sessionCount" to it.sessionCount) }),
                "tasks" to JSONArray(s.tasks.values.map { obj("id" to it.id, "raw" to it.raw, "feedSeq" to it.feedSeq) }),
                "drafts" to draftJson, "pending" to JSONArray(s.pending.map { it.json() }), "creation" to create,
                "settingChanges" to settingChangesJson(s.settingChanges),
                "selection" to obj("agent" to s.selection.agent, "providerId" to s.selection.providerId, "model" to s.selection.model, "mode" to s.selection.mode, "effort" to s.selection.effort, "explicitModel" to s.selection.explicitModel),
                "threads" to cachedThreads(s.threads, s.sessionId))
            data
        }
    }
    private suspend fun persistBeforeSending() {
        saveJob?.cancel()
        val generation = epoch
        val key = local.currentKey()
        val data = snapshotData()
        if (generation != epoch) throw ApiError("服务器已切换，原输入未发送。", "server-changed")
        val stored = writes.withLock { withContext(Dispatchers.IO) { local.write(data, key) } }
        if (!stored) throw ApiError("无法保存待发送消息，请检查手机存储后重试。", "storage")
    }
    fun setForeground(active: Boolean) {
        foreground = active
        if (active) {
            if (_state.value.route == "preset") {
                if (presetRetryAllowed && !_state.value.binding) retryStartupPreset()
                return
            }
            if (api != null && socket == null) { viewModelScope.launch { refreshAll(); openSocket() } }
        } else {
            presetRetry?.cancel(); presetRetry = null
            reconnect?.cancel(); socket?.close(1000, "background"); socket = null; save(true)
        }
    }
    fun handleIncoming(text: String) {
        if (text.isBlank()) return
        cancelAutomaticLogin()
        pendingStartup = null
        _state.update { it.copy(route = "connect", launchText = text, connectionError = "", actionError = "") }
        val link = runCatching { LaunchLink.fromText(text) }.getOrNull()
        if (link != null && !link.isLocalAddress) bind(text)
    }
    fun showConnection(preserveDestination: Boolean = false) { cancelAutomaticLogin(); if (!preserveDestination) pendingStartup = null; _state.update { it.copy(route = "connect", launchText = "", connectionError = "", actionError = "") } }
    fun bind(text: String, override: String = "", automatic: Boolean = false) {
        realtimePaused = false
        // A newly shared/manual link takes priority over an in-flight automatic preset.
        if (_state.value.binding && (automatic || !bindingAutomatically)) return
        if (!automatic) presetRetryAllowed = false
        presetRetry?.cancel(); presetRetry = null
        val link = try {
            val parsed = LaunchLink.fromText(text)
            if (parsed.isLocalAddress && override.isBlank()) throw ApiError("链接指向电脑本机。请在下方填写这台电脑的局域网 IP 或可访问的服务地址。")
            if (override.isNotBlank()) parsed.withServerAddress(override) else parsed
        } catch (e: Exception) { _state.update { it.copy(connectionError = e.message ?: "请复制完整 token 链接。") }; return }
        reconnect?.cancel(); socket?.cancel(); socket = null; draftJob?.cancel(); saveJob?.cancel()
        _state.update { it.copy(route = if (automatic) "preset" else it.route, binding = true, connection = if (automatic) "connecting" else it.connection, connectionError = "") }
        bindingAutomatically = automatic
        if (!automatic && pendingStartup?.origin != link.origin()) pendingStartup = null
        var generation = ++epoch
        viewModelScope.launch {
            try {
                val result = withContext(Dispatchers.IO) { SessionAuth.bind(link) }
                if (generation != epoch) return@launch
                persistCurrentServer()
                authWrites.withLock {
                    if (generation != epoch) return@launch
                    withContext(Dispatchers.IO) { vault.save(result) }
                }
                if (generation != epoch) return@launch
                reloadServerProfiles()
                presetRetryCount = 0; presetRetryAllowed = false; bindingAutomatically = false
                preset?.let { startupPreferences.edit().putString("applied_preset", it.id).apply() }
                socket?.cancel(); socket = null; reconnect?.cancel(); saveJob?.cancel(); draftJob?.cancel()
                generation = ++epoch
                api = MobileApi(result.cleanUrl, result.cookieHeader)
                local.useServer(api!!.origin)
                feedAfter = 0; creation = null; loads.clear(); catalogLoads.clear(); actionCommands.clear()
                _state.value = AppState(route = "home", address = api!!.origin, connection = "connecting")
                restore()
                _state.update { it.copy(route = "home", address = api!!.origin, binding = false, launchText = "", notice = "已绑定服务器") }
                applyStartupDestination()
                refreshAll(); openSocket()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (generation == epoch) {
                    if (automatic) {
                        presetRetryAllowed = e !is SessionAuth.AuthException || e.retryable
                        _state.update { it.copy(route = "preset", binding = false, connection = if (presetRetryAllowed) "retrying" else "unbound", connectionError = presetLoginError(e)) }
                        if (presetRetryAllowed) schedulePresetRetry()
                    } else _state.update { it.copy(binding = false, connectionError = e.message ?: "绑定失败，请检查服务地址。") }
                }
            }
        }
    }
    fun retryConnection() {
        realtimePaused = false
        if (_state.value.route == "preset" || (_state.value.connection == "expired" && usesStartupServer)) { retryStartupPreset(); return }
        if (api == null && _state.value.address.isNotBlank()) { showConnection(preserveDestination = true); return }
        viewModelScope.launch { reconnect?.cancel(); refreshAll(); openSocket() }
    }
    private fun failure(e: Exception) {
        if (e is CancellationException) throw e
        if (e is ApiError && e.code == "auth") {
            runCatching { vault.invalidate(_state.value.address); reloadServerProfiles() }
            socket?.cancel(); socket = null; reconnect?.cancel()
            if (usesStartupServer) {
                val s = _state.value
                if (pendingStartup == null) pendingStartup = StartupDestination(preset!!.origin, s.sessionId.takeIf { s.route in setOf("chat", "viewer") }.orEmpty())
                _state.update { it.copy(route = "preset", connection = "expired", connectionError = "正在恢复预置登录，无需重新输入链接。") }
                val now = System.currentTimeMillis()
                if (now - lastAuthRecovery >= 30000L) { lastAuthRecovery = now; retryStartupPreset() }
                else { presetRetryAllowed = true; schedulePresetRetry(30000L - (now - lastAuthRecovery).coerceAtLeast(0)) }
                return
            }
            _state.update { it.copy(connection = "expired", connectionError = e.message.orEmpty()) }
        } else {
            _state.update { it.copy(connection = "offline", connectionError = e.message ?: "连接中断") }
        }
    }
    fun refresh() { viewModelScope.launch { refreshAll(); if (_state.value.route == "chat") loadThread(_state.value.sessionId, force = true); if (socket == null) openSocket() } }
    private suspend fun refreshAll() {
        val active = api ?: return
        val generation = epoch
        _state.update { it.copy(refresh = true) }
        try {
            val (projects, meta, providers) = coroutineScope {
                val p = async { active.json("/api/workspaces") as JSONArray }
                val m = async { active.json("/api/meta") as JSONObject }
                val v = async { active.json("/api/providers") as JSONArray }
                Triple(p.await(), m.await(), v.await())
            }
            if (generation != epoch) return
            val ps = projects.objects().map { Project.parse(it) }
            val agentsObject = meta.optJSONObject("agents") ?: JSONObject()
            val agents = agentsObject.keys().asSequence().map { AgentInfo(it, agentsObject.getJSONObject(it)) }.toList().sortedBy { listOf("codex", "claude-code", "dsh").indexOf(it.id) }
            _state.update { s -> s.copy(projects = ps, agents = agents, providers = providers.objects().map { Provider(it.str("id"), it) }, root = meta.optBoolean("runningAsRoot"),
                projectId = s.projectId.takeIf { id -> ps.any { it.id == id } } ?: (ps.firstOrNull { !it.archived } ?: ps.firstOrNull())?.id.orEmpty(), connectionError = "") }
            normalizeSelection()
            // Old parallel socket decoders could advance the cursor before a title/workspace patch.
            // Read only incomplete cached rows; never replay an entire large server history.
            _state.value.tasks.values.filter { !it.raw.has("title") || it.workspaceId.isBlank() }.take(20).forEach { task ->
                try {
                    val detail = active.json("/api/sessions/${URLEncoder.encode(task.id, "UTF-8")}") as JSONObject
                    if (generation != epoch) return
                    _state.update { current -> current.tasks[task.id]?.let { existing -> current.copy(tasks = current.tasks + (task.id to existing.fillMissing(detail))) } ?: current }
                } catch (e: Exception) { if (e is CancellationException) throw e; if (e is ApiError && e.code == "auth") throw e }
            }
            val selected = _state.value.selection
            if (!_state.value.modelCatalogs.containsKey(_state.value.modelCatalogKey(selected.agent, selected.providerId)))
                viewModelScope.launch { runCatching { refreshModelCatalog(selected.agent, selected.providerId) } }
            var cursor = feedAfter
            // REST catches up before WS hello; per-session sequence checks reject stale REST patches.
            while (true) {
                val page = active.json("/api/feed?after=$cursor") as JSONObject
                if (generation != epoch) return
                val entries = page.items("entries")
                entries.forEach { applyFeed(it) }
                val next = entries.maxOfOrNull { it.optLong("feedSeq") } ?: cursor
                if (entries.size < 1000 || next <= cursor) break
                cursor = next
            }
            _state.update { it.copy(connection = if (socket != null) "online" else "connecting", refresh = false) }
            save()
        } catch (e: Exception) { if (generation == epoch) { failure(e); _state.update { it.copy(refresh = false) } } }
    }
    private fun applyFeed(o: JSONObject) {
        val id = o.str("sessionId")
        if (id.isBlank()) return
        val seq = o.optLong("feedSeq")
        val patch = o.optJSONObject("patch") ?: return
        _state.update { s ->
            val task = (s.tasks[id] ?: Task(id, obj("id" to id))).patch(patch, seq)
            s.copy(tasks = s.tasks + (id to task))
        }
        feedAfter = maxOf(feedAfter, seq)
    }
    private fun openSocket() {
        if (realtimePaused || !foreground || socket != null || _state.value.connection == "expired" || _state.value.route == "preset" || _state.value.binding) return
        val active = api ?: return
        val generation = epoch
        val wsRequest = active.request("/api/ws").url(active.origin.replaceFirst("http", "ws") + "/api/ws").build()
        val frames = SocketFrames()
        var connection: WebSocket? = null
        viewModelScope.launch {
            frames.consume { text ->
                if (generation == epoch && connection != null && socket === connection) {
                    try {
                        val frame = withContext(Dispatchers.Default) { TodoCodec.guardJson(text); JSONObject(text) }
                        if (generation == epoch && socket === connection) handleFrame(frame)
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        frames.close()
                        if (generation == epoch && socket === connection) {
                            socket = null; connection?.cancel()
                            _state.update { it.copy(notice = "有一条实时更新未能读取，正在重新同步") }; scheduleReconnect()
                        }
                    }
                }
            }
        }
        connection = active.client.newWebSocket(wsRequest, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { viewModelScope.launch {
                if (generation != epoch || !foreground || socket !== webSocket) { frames.close(); webSocket.cancel(); return@launch }
                socket = webSocket; retryCount = 0
                _state.update { it.copy(connection = "online", connectionError = "") }
                val s = _state.value
                val subscriptions = if (s.sessionId.isNotBlank() && s.threads[s.sessionId]?.loaded == true) listOf(obj("sessionId" to s.sessionId, "afterSeq" to s.thread.afterSeq)) else emptyList()
                webSocket.send(obj("op" to "hello", "clientId" to clientId, "feedAfter" to feedAfter, "subscribe" to JSONArray(subscriptions)).toString())
                flushPending()
            } }
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > ResponseLimits.WS_CHARS) {
                    frames.close()
                    viewModelScope.launch {
                        if (generation != epoch || socket !== webSocket) return@launch
                        realtimePaused = true; reconnect?.cancel(); socket = null; webSocket.close(1009, "message exceeds mobile limit")
                        _state.update { it.copy(connection = "offline", connectionError = "实时消息过大，已暂停自动连接；服务器原文仍保留，可重连或分批查看。") }
                    }; return
                }
                if (!frames.offer(text)) viewModelScope.launch {
                    if (generation != epoch || socket !== webSocket) return@launch
                    frames.close(); socket = null; webSocket.cancel(); scheduleReconnect()
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { viewModelScope.launch {
                frames.close()
                if (generation != epoch || socket !== webSocket) return@launch
                socket = null
                if (response?.code in listOf(401, 403)) failure(ApiError("登录已过期，请重新绑定。", "auth")) else scheduleReconnect()
            } }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { viewModelScope.launch {
                frames.close()
                if (generation == epoch && socket === webSocket) { socket = null; if (foreground) scheduleReconnect() }
            } }
        })
        socket = connection
    }
    private fun scheduleReconnect() {
        if (!foreground || _state.value.connection == "expired") return
        _state.update { it.copy(connection = "offline", connectionError = "实时连接已断开；任务仍在电脑上继续。") }
        reconnect?.cancel()
        reconnect = viewModelScope.launch {
            delay(minOf(20000L, 1200L * (1 shl minOf(retryCount++, 4))))
            refreshAll(); openSocket()
        }
    }
    private fun handleFrame(o: JSONObject) {
        when (o.str("op")) {
            "ping" -> socket?.send(obj("op" to "pong").toString())
            "feed" -> { applyFeed(o); save() }
            "event" -> {
                val event = Event.parse(o.getJSONObject("event"))
                updateThread(event.sessionId) { it.merge(listOf(event)) }
                if (event.kind == "user.message") _state.update { s -> s.copy(pending = s.pending.filterNot { p -> p.id == event.data.str("clientCommandId") || (p.turnId.isNotBlank() && p.turnId == event.turnId) }) }
                save()
            }
            "snapshot" -> {
                val id = o.str("sessionId")
                val items = o.items("items").map { Event.parse(it, id) }
                updateThread(id) { thread ->
                    val persisted = thread.events.map { it.key }.toSet()
                    thread.copy(hot = items.filter { it.key !in persisted }.associateBy { it.key })
                }
            }
            "update" -> {
                val id = o.str("sessionId"); val key = o.str("itemKey")
                val payload = o.optJSONObject("data") ?: return
                updateThread(id) { thread ->
                    if (thread.events.any { it.key == key }) thread else {
                        val old = thread.hot[key]
                        val item = if (payload.optBoolean("started")) Event(id, 0, o.str("turnId", payload.str("turnId")), key, payload.str("kind"), payload.optJSONObject("data") ?: JSONObject())
                            else old?.copy(data = payload, turnId = o.str("turnId", old.turnId))
                        if (item == null) thread else thread.copy(hot = thread.hot + (key to item))
                    }
                }
            }
            "delta" -> {
                val id = o.str("sessionId"); val key = o.str("itemKey")
                updateThread(id) { thread ->
                    val old = thread.hot[key]
                    if (old == null) thread else {
                        val field = if (o.str("field") == "output") "outputTail" else "text"
                        val data = old.data.copyJson().put(field, old.data.str(field) + o.str("append"))
                        thread.copy(hot = thread.hot + (key to old.copy(data = data)))
                    }
                }
            }
        }
    }
    private fun updateThread(id: String, block: (ThreadData) -> ThreadData) { _state.update { s -> s.copy(threads = retainRecentThreads((s.threads - id) + (id to block(s.threads[id] ?: ThreadData())), s.sessionId)) } }
    fun openTask(id: String, returnRoute: String = "home") {
        pendingStartup = null
        api?.let { TaskNotifications(getApplication()).cancelTask(it.origin, id) }
        val old = _state.value.sessionId
        if (old.isNotBlank() && old != id) socket?.send(obj("op" to "unsubscribe", "sessionIds" to JSONArray(listOf(old))).toString())
        val task = _state.value.tasks[id]
        _state.update { it.copy(route = "chat", sessionId = id, projectId = task?.workspaceId ?: it.projectId, viewer = null, actionError = "", chatReturnRoute = returnRoute) }
        viewModelScope.launch { loadThread(id) }
    }
    private suspend fun loadThread(id: String, force: Boolean = false, older: Boolean = false, requireFresh: Boolean = false) {
        val active = api ?: if (requireFresh) throw ApiError("连接尚未恢复，设置结果仍待核对。", "uncertain") else return
        if (id.isBlank() || !loads.add(id)) {
            if (requireFresh) throw ApiError("会话设置仍在读取，请稍后核对。", "uncertain")
            return
        }
        val generation = epoch
        val before = if (older) _state.value.threads[id]?.events?.minOfOrNull { it.seq } else null
        val feedBeforeRead = _state.value.tasks[id]?.feedSeq
        updateThread(id) { it.copy(loading = true, error = "") }
        try {
            val detail = if (!older) active.json("/api/sessions/${enc(id)}") as JSONObject else null
            val upper = detail?.optLong("lastSeq") ?: 0L
            val page = active.events(id, before = before ?: (upper + 1)).data
            if (generation != epoch) return
            val events = page.items("events").map { Event.parse(it) }
            updateThread(id) { thread ->
                // A cached segment and the latest page can have a whole offline interval between them.
                val history = if (older) thread.merge(events).copy(hasMore = page.optBoolean("hasMore"))
                    else thread.replaceTail(events, upper, page.optBoolean("hasMore"))
                var next = history.copy(loading = false, error = "", loaded = true)
                if (detail != null && thread.hot.isEmpty()) next = next.copy(hot = detail.items("snapshot").map { Event.parse(it, id) }.filter { item -> next.events.none { it.key == item.key } }.associateBy { it.key })
                next
            }
            if (detail != null) _state.update { s ->
                // REST detail must never overwrite newer feed changes.
                val existing = s.tasks[id]
                val base = sessionMetadata(detail)
                val merged = if (existing == null) Task(id, base) else if (requireFresh && existing.feedSeq == feedBeforeRead) Task(id, base, existing.feedSeq)
                    else Task(id, base, existing.feedSeq).patch(existing.raw, existing.feedSeq)
                s.copy(tasks = s.tasks + (id to merged), projectId = if (s.route == "chat" && s.sessionId == id) merged.workspaceId.ifBlank { s.projectId } else s.projectId,
                    pending = s.pending.filterNot { p -> p.sessionId == id && events.any { it.kind == "user.message" && (it.data.str("clientCommandId") == p.id || (p.turnId.isNotBlank() && it.turnId == p.turnId)) } })
            }
            if (!older) socket?.send(obj("op" to "subscribe", "subscribe" to JSONArray(listOf(obj("sessionId" to id, "afterSeq" to upper)))).toString())
            if (!_state.value.drafts.containsKey("session:$id")) {
                val remote = runCatching { active.json("/api/sessions/${enc(id)}/draft") as JSONObject }.getOrNull()
                if (remote != null && remote.str("text").isNotBlank()) _state.update { s -> if (s.drafts.containsKey("session:$id")) s else s.copy(drafts = s.drafts + ("session:$id" to Draft(remote.str("text")))) }
            }
            save()
        } catch (e: Exception) {
            if (generation == epoch) { updateThread(id) { it.copy(loading = false, error = e.message ?: "对话加载失败") }; if (e is ApiError && e.code == "auth") failure(e) }
            if (requireFresh) throw e
        } finally { loads.remove(id) }
    }
    fun loadOlder() { val id = _state.value.sessionId; viewModelScope.launch { loadThread(id, older = true) } }
    fun back() {
        val s = _state.value
        if (s.viewer != null) {
            _state.update { if (s.viewerTrail.isNotEmpty()) it.copy(viewer = s.viewerTrail.last(), viewerTrail = s.viewerTrail.dropLast(1)) else it.copy(viewer = null, route = s.viewer.returnRoute) }
            return
        }
        if (s.route == "connect" && s.address.isNotBlank()) { if (s.binding) { epoch++; _state.update { it.copy(binding = false) } }; _state.update { it.copy(route = "home", connectionError = "") }; viewModelScope.launch { refreshAll(); openSocket() } }
        else _state.update { it.copy(route = if (s.route == "chat") s.chatReturnRoute else "home", actionError = "") }
    }
    fun newTask() {
        if (_state.value.project?.archived == true) { _state.update { it.copy(notice = "这个项目已归档，请在项目列表恢复后再新建对话。") }; return }
        _state.update { it.copy(route = "new", sessionId = "", viewer = null, actionError = "") }; normalizeSelection(); save()
    }
    fun selectProject(id: String) { _state.update { it.copy(projectId = id) }; save() }
    fun showConversations() { _state.update { it.copy(route = "home", viewer = null, actionError = "", todoOpenDraftId = null) } }
    fun openTodos(fromConversation: Boolean = false) {
        val before = _state.value
        if (fromConversation) before.task?.let { task ->
            _state.update { it.copy(projectId = task.workspaceId, selection = Selection(task.agent, task.providerId.ifBlank { null }, task.model, task.accessMode, task.effort, true)) }
        }
        _state.update { it.copy(route = "todo", viewer = null, actionError = "") }
        normalizeSelection(); save()
    }
    fun consumeTodoDestination() { _state.update { it.copy(todoOpenDraftId = null) } }
    fun setTodoViewing(planId: String?, sessionId: String?) {
        _state.update { if (it.todoVisiblePlanId == planId && it.todoVisiblePlanningSessionId == sessionId) it else it.copy(todoVisiblePlanId = planId, todoVisiblePlanningSessionId = sessionId) }
    }
    suspend fun captureTodo(text: String, source: ConversationRef) {
        require(text.isNotBlank() && text.length <= TodoRules.MAX_INPUT) { "请填写要整理的内容，最多 ${TodoRules.MAX_INPUT} 字。" }
        val project = _state.value.task?.workspaceId ?: _state.value.projectId
        val controller = todoController(project)
        controller.load()
        require(controller.state.value.loaded) { controller.state.value.error.ifBlank { "待办尚未成功读取，原话未被覆盖。" } }
        require(controller.state.value.snapshot.draft == null) { "已有未保存的待办草稿，请先打开现有待办保存或放弃草稿。" }
        controller.startDraft(source)
        require(controller.state.value.error.isBlank()) { controller.state.value.error }
        controller.updateInput(text)
        require(controller.state.value.error.isBlank()) { controller.state.value.error }
        openTodos(fromConversation = true)
        _state.update { it.copy(todoOpenDraftId = controller.state.value.snapshot.draft?.id) }
    }
    fun todoController(workspaceId: String): TodoController {
        val origin = _state.value.address
        require(origin.isNotBlank() && workspaceId.isNotBlank()) { "请先绑定服务器并选择项目。" }
        val scope = TodoScope(origin, workspaceId)
        return todoControllers.getOrPut(scope.key) {
            lateinit var controller: TodoController
            val transport = object : PlanningTransport {
                override val serverOrigin = scope.serverOrigin
                override suspend fun request(path: String, method: String, body: String?): PlanningHttpReply {
                    require(_state.value.address == scope.serverOrigin) { "服务器已切换，请回到原来的服务器继续查看这份待办。" }
                    val active = api?.takeIf { it.origin == scope.serverOrigin } ?: throw ApiError("请先连接对应的服务器。")
                    val client = OkHttpPlanningTransport(active.origin, active.client) { active.request("/").build().headers }
                    val result = client.request(path, method, body)
                    if (result.status in setOf(401, 403)) withContext(Dispatchers.Main.immediate) { if (api === active) failure(ApiError("登录已过期，请重新绑定后继续查看；待办原话已保留。", "auth")) }
                    if (result.status in 200..299 && (method == "POST" || path.startsWith("/api/commands/"))) {
                        TodoCodec.guardJson(result.body)
                        val response = JSONObject(result.body)
                        val command = if (method == "POST") body?.let { JSONObject(it).optJSONObject("command") } else response.optJSONObject("payload")
                        val value = if (method == "POST") response.optJSONObject("value") else response.optJSONObject("result")?.optJSONObject("value")
                        if (command != null && value != null) {
                            val session = if (command.str("op") == "create-session") value.str("sessionId") else command.str("sessionId")
                            val draft = controller.state.value.snapshot.draft
                            val requestId = draft?.requestId
                            if (session.isNotBlank() && draft != null && requestId != null) {
                                val turn = value.str("turnId").ifBlank { response.str("turnId") }.ifBlank { null }
                                controller.linkPlanningConversation(requestId, ConversationRef(session, turn))
                                todoNotificationIndex.record(scope.serverOrigin, session, scope.workspaceId, draft.id, requestId)
                                withContext(Dispatchers.Main.immediate) {
                                    if (_state.value.address == scope.serverOrigin) {
                                        _state.update { current ->
                                            val visible = if (current.route == "todo" && current.projectId == scope.workspaceId && current.todoVisiblePlanId == draft.id) current.copy(todoVisiblePlanningSessionId = session) else current
                                            val previous = visible.tasks[session]
                                            if (previous != null && (command.str("op") != "send" || previous.lastSeq > 0)) visible else {
                                                val raw = previous?.raw?.copyJson() ?: obj("id" to session, "workspaceId" to workspaceId, "agent" to command.str("agent", visible.selection.agent), "title" to "待办整理")
                                                raw.put("status", if (command.str("op") == "send") "running" else "idle")
                                                visible.copy(tasks = visible.tasks + (session to Task(session, raw, previous?.feedSeq ?: 0)))
                                            }
                                        }
                                        save()
                                    }
                                }
                            }
                        }
                    }
                    return result
                }
            }
            val journal = AndroidPlanningJournal(getApplication(), scope)
            val webHost = WebDccTodoHost(transport, journal, selection = {
                require(_state.value.address == scope.serverOrigin) { "服务器已切换。" }
                todoPlanningSelection(_state.value)
            }, open = { ref ->
                if (_state.value.address == scope.serverOrigin) openTask(ref.sessionId, returnRoute = "todo")
                else _state.update { it.copy(notice = "请先连接这份待办对应的服务器。") }
            })
            val host = object : TodoHost {
                override suspend fun plan(request: PlanningRequest): PlanningReply {
                    if (directRuntime.find(request) != null) return directRuntime.plan(request)
                    if (journal.read(request.requestId) != null) return webHost.plan(request)
                    return if (directRuntime.store.settings().useWebDcc) webHost.plan(request) else directRuntime.plan(request)
                }
                override fun openConversation(conversation: ConversationRef) = webHost.openConversation(conversation)
            }
            controller = TodoController(scope, AndroidTodoStorage(getApplication(), scope), host)
            controller
        }
    }
    fun setArchiveFilter(value: Boolean) { _state.update { it.copy(archiveFilter = value) } }
    fun setConversationSort(manual: Boolean) {
        val s = _state.value
        storeConversationOrder(s.conversationOrder.withMode(manual, s.projectTasks))
    }
    fun reorderConversations(visibleIds: List<String>) {
        val s = _state.value
        storeConversationOrder(s.conversationOrder.reordered(s.projectTasks, visibleIds))
    }
    private fun storeConversationOrder(order: ConversationOrder) {
        val s = _state.value
        val key = s.conversationScope
        val generation = epoch
        val previous = s.conversationOrders[key]
        _state.update { it.copy(conversationOrders = it.conversationOrders + (key to order)) }
        // A dedicated write is not cancelled by subsequent feed/cache updates. Acknowledge only
        // after the existing atomic, server-scoped cache has actually reached disk.
        viewModelScope.launch {
            try {
                persistBeforeSending()
                if (generation == epoch) _state.update { it.copy(notice = if (order.manual) "已保存对话顺序" else "已按最近更新排序") }
            } catch (_: Exception) {
                if (generation == epoch) _state.update { current ->
                    val rollback = if (current.conversationOrders[key] == order) {
                        if (previous == null) current.conversationOrders - key else current.conversationOrders + (key to previous)
                    } else current.conversationOrders
                    current.copy(conversationOrders = rollback, notice = "对话顺序未能保存，请检查手机存储后重试")
                }
            }
        }
    }
    fun setTheme(mode: ThemeMode) { preferences.edit().putString("theme_mode", mode.id).apply(); _themeMode.value = mode }
    private fun normalizeSelection(agentOverride: String? = null) {
        val s = _state.value
        val agent = agentOverride ?: s.selection.agent.takeIf { a -> s.agents.any { it.id == a && it.installed } } ?: s.agents.firstOrNull { it.installed }?.id ?: "codex"
        val providers = s.providers.filter { it.supports(agent) && it.modelsFor(agent).isNotEmpty() }
        val remembered = s.selection.takeIf { it.agent == agent }
        val provider = if (remembered?.explicitModel == true && remembered.providerId == null) {
            null
        } else {
            providers.find { it.id == remembered?.providerId && remembered?.explicitModel == true }
                ?: providers.find { it.isNativeDefaultFor(agent) }
                ?: providers.find { it.id == remembered?.providerId }
                ?: providers.find { it.source == (if (agent == "codex") "codex-config" else "claude-settings") }
                ?: providers.firstOrNull()
        }
        val nativeModels = s.agents.find { it.id == agent }?.models.orEmpty().map { it.str("id") }
        val models = provider?.modelsFor(agent) ?: nativeModels
        val model = remembered?.model?.takeIf { remembered.providerId == provider?.id && (it in models || (remembered.explicitModel && it.isNotBlank())) }
            ?: provider?.nativeDefaultFor(agent)?.takeIf { it in models } ?: models.firstOrNull().orEmpty()
        val modes = s.agents.find { it.id == agent }?.modes.orEmpty().map { it.str("id") }
        val preferred = when (agent) { "codex" -> "workspace"; "claude-code" -> "default"; else -> "workspace-write" }
        val mode = remembered?.mode?.takeIf { it in modes } ?: modes.find { it.removePrefix(":") == preferred } ?: modes.firstOrNull().orEmpty()
        val choices = s.reasoningFor(agent, provider?.id, model)
        val effort = preservedEffort(choices, effortPreferences[agent].orEmpty(), remembered?.effort.orEmpty())
        _state.update { it.copy(selection = Selection(agent, provider?.id, model, mode, effort, remembered?.explicitModel == true && remembered.providerId == provider?.id)) }
    }
    fun selectAgent(id: String) { normalizeSelection(id); save() }
    suspend fun refreshModelCatalog(agent: String, provider: String?) {
        val active = api ?: return
        val generation = epoch
        val key = _state.value.modelCatalogKey(agent, provider)
        if (!catalogLoads.add(key)) return
        try {
            val result = active.json("/api/models?agent=${enc(agent)}" + (provider?.let { "&providerId=${enc(it)}" } ?: "")) as JSONObject
            if (generation != epoch || api !== active || _state.value.modelCatalogKey(agent, provider) != key) return
            _state.update { it.copy(modelCatalogs = (it.modelCatalogs + (key to result.items("options"))).entries.toList().takeLast(32).associate { row -> row.toPair() }) }
            if (_state.value.selection.agent == agent && _state.value.selection.providerId == provider) normalizeSelection()
        } finally { catalogLoads.remove(key) }
    }
    fun selectModel(provider: String?, model: String) {
        val s = _state.value
        if (!s.configuresSelection && s.settingsPending()) { _state.update { it.copy(actionError = "请先核对上一次设置结果，输入仍保留。") }; return }
        if (s.configuresSelection) {
            val effort = preservedEffort(s.reasoningFor(s.selection.agent, provider, model), s.selection.effort, effortPreferences[s.selection.agent].orEmpty())
            _state.update { it.copy(selection = it.selection.copy(providerId = provider, model = model, effort = effort, explicitModel = true)) }; save()
        }
        else if (provider == s.task?.providerId.orEmpty().ifBlank { null }) {
            val task = s.task ?: return
            val choices = s.reasoningFor(task.agent, provider, model)
            val nextEffort = preservedEffort(choices, task.effort, effortPreferences[task.agent].orEmpty())
            perform("model", obj("op" to "set-model", "sessionId" to s.sessionId, "model" to model)) {
                if (task.effort.isNotBlank() && task.effort !in choices.values && nextEffort.isNotBlank()) {
                    perform("effort:${s.sessionId}", obj("op" to "set-reasoning-effort", "sessionId" to s.sessionId, "reasoningEffort" to nextEffort)) {
                        effortPreferences[task.agent] = nextEffort; save()
                    }
                }
            }
        }
    }
    fun selectMode(mode: String) {
        val s = _state.value
        if (!s.configuresSelection && s.settingsPending()) { _state.update { it.copy(actionError = "请先核对上一次设置结果，输入仍保留。") }; return }
        if (s.configuresSelection) { _state.update { it.copy(selection = it.selection.copy(mode = mode)) }; save() }
        else perform("mode", obj("op" to "set-access-mode", "sessionId" to s.sessionId, "accessMode" to mode))
    }
    fun selectEffort(effort: String) {
        val s = _state.value
        if (!s.configuresSelection && s.settingsPending()) { _state.update { it.copy(actionError = "请先核对上一次设置结果，输入仍保留。") }; return }
        if (effort !in s.currentReasoningChoices().values) { _state.update { it.copy(actionError = "这个模型没有提供该思考等级，请重新选择。") }; return }
        val agent = if (s.configuresSelection) s.selection.agent else s.task?.agent.orEmpty()
        if (s.configuresSelection) { effortPreferences[agent] = effort; _state.update { it.copy(selection = it.selection.copy(effort = effort)) }; save() }
        else perform("effort:${s.sessionId}", obj("op" to "set-reasoning-effort", "sessionId" to s.sessionId, "reasoningEffort" to effort)) {
            effortPreferences[agent] = effort; save()
        }
    }
    suspend fun refreshReasoningMetadata() {
        val active = api ?: throw ApiError("请先连接服务器。")
        val generation = epoch
        val config = active.json("/api/dsh/provider") as JSONObject
        if (generation != epoch) return
        _state.update { it.copy(dshSettings = config) }
        if (_state.value.configuresSelection && _state.value.selection.agent == "dsh") normalizeSelection()
    }
    fun editDraft(text: String) { val key = _state.value.draftKey; _state.update { it.copy(drafts = it.drafts + (key to (it.drafts[key] ?: Draft()).copy(text = text))) }; save(); syncDraft(key) }
    fun insertReference(path: String) { val old = _state.value.draft.text; editDraft(old + (if (old.isBlank() || old.endsWith("\n") || old.endsWith(" ")) "" else " ") + "@$path ") }
    fun removeAttachment(fileId: String) {
        val key = _state.value.draftKey
        _state.update { s ->
            val removed = s.draft.attachments.find { it.fileId == fileId }
            val text = if (removed?.reference?.isNotBlank() == true) s.draft.text.replace("@${removed.reference} ", "") else s.draft.text
            s.copy(drafts = s.drafts + (key to s.draft.copy(text = text, attachments = s.draft.attachments.filterNot { it.fileId == fileId })))
        }
        save(); syncDraft(key)
    }
    private fun syncDraft(key: String) {
        if (!key.startsWith("session:")) return
        val active = api ?: return
        val generation = epoch
        val draft = _state.value.drafts[key] ?: Draft()
        draftJob?.cancel()
        draftJob = viewModelScope.launch {
            delay(800)
            if (generation != epoch || api !== active) return@launch
            runCatching { active.json("/api/sessions/${enc(key.removePrefix("session:"))}/draft", "PUT", obj("text" to draft.text, "fileIds" to JSONArray(draft.attachments.map { it.fileId }))) }
        }
    }
    fun send() {
        val s = _state.value
        if (s.route != "new" && s.settingsPending()) { _state.update { it.copy(actionError = "模型、思考或权限设置仍待确认，输入已保留。") }; return }
        if (!s.canSendInput()) return
        if (s.route == "new") createAndSend(s) else enqueue(s.sessionId, s.draft, s.draftKey)
    }
    private fun createAndSend(s: AppState) {
        val active = api ?: return
        if (s.projectId.isBlank()) { _state.update { it.copy(actionError = "先选择或添加一个电脑上的项目。") }; return }
        if (s.project?.archived == true) { _state.update { it.copy(actionError = "这个项目已归档，恢复后再发送；输入已保留。") }; return }
        if (s.connection != "online") { _state.update { it.copy(actionError = "连接恢复后即可创建任务；输入已保存在手机上。") }; return }
        if (s.agents.find { it.id == s.selection.agent }?.installed == false) { _state.update { it.copy(actionError = "电脑上尚未安装 ${agentLabel(s.selection.agent)}，请切换 Agent 或在电脑上安装。") }; return }
        if (s.selection.providerId != null && s.selection.model.isBlank()) { _state.update { it.copy(actionError = "请先选择一个可用模型。") }; return }
        _state.update { it.copy(creating = true, actionError = "") }
        val selection = s.selection
        val create = obj("op" to "create-session", "workspaceId" to s.projectId, "agent" to selection.agent, "providerId" to selection.providerId)
        if (selection.model.isNotBlank()) create.put("model", selection.model)
        if (selection.mode.isNotBlank()) create.put("accessMode", selection.mode)
        if (selection.effort.isNotBlank()) create.put("reasoningEffort", selection.effort)
        val signature = create.toString()
        val existing = creation?.takeIf { it.str("signature") == signature }
        val id = existing?.str("id") ?: commandId()
        creation = obj("signature" to signature, "id" to id)
        save(true)
        create.put("clientCommandId", id)
        val generation = epoch
        viewModelScope.launch {
            try {
                persistBeforeSending()
                val result = active.command(create)
                if (generation != epoch) return@launch
                val sessionId = result.str("sessionId")
                if (sessionId.isBlank()) throw ApiError("服务没有返回任务编号，请重试。")
                val raw = obj("id" to sessionId, "workspaceId" to s.projectId, "agent" to selection.agent, "providerId" to selection.providerId, "model" to selection.model, "accessMode" to selection.mode, "reasoningEffort" to selection.effort, "status" to "idle", "title" to s.draft.text.lineSequence().first().take(50))
                creation = null
                _state.update { current ->
                    val stillComposing = current.route == "new" && current.projectId == s.projectId
                    current.copy(creating = false, route = if (stillComposing) "chat" else current.route, sessionId = if (stillComposing) sessionId else current.sessionId, projectId = if (stillComposing) s.projectId else current.projectId, tasks = if (current.tasks.containsKey(sessionId)) current.tasks else current.tasks + (sessionId to Task(sessionId, raw)))
                }
                enqueue(sessionId, s.draft, s.draftKey)
                loadThread(sessionId)
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (e is ApiError && !e.uncertain) creation = null
                    _state.update { it.copy(creating = false, actionError = e.message ?: "任务创建失败，输入仍然保留。") }
                    if (e is ApiError && e.code == "auth") failure(e)
                    save(true)
                }
            }
        }
    }
    private fun enqueue(session: String, draft: Draft, draftKey: String) {
        if (session.isBlank()) return
        val pending = PendingMessage(commandId(), session, draft.text, draft.attachments.filter { it.isImage }.map { it.fileId })
        _state.update { s -> s.copy(pending = s.pending + pending, drafts = if (s.drafts[draftKey] == draft) s.drafts + (draftKey to Draft()) else s.drafts, actionError = "", scrollRequests = s.scrollRequests + (session to ((s.scrollRequests[session] ?: 0L) + 1))) }
        save(true); syncDraft(draftKey); flushPending()
    }
    private fun flushPending() { viewModelScope.launch { sends.withLock {
        while (_state.value.connection == "online") {
            val p = _state.value.pending.firstOrNull { it.status == "pending" && !_state.value.settingsPending(it.sessionId) } ?: break
            val active = api ?: break
            val generation = epoch
            _state.update { s -> s.copy(pending = s.pending.map { if (it.id == p.id) it.copy(status = "sending", error = "") else it }) }; save(true)
            try {
                persistBeforeSending()
                val result = active.sendMessage(obj("op" to "send", "clientCommandId" to p.id, "sessionId" to p.sessionId, "text" to p.text, "images" to JSONArray(p.images))) { generation == epoch }
                if (generation != epoch) break
                _state.update { s -> s.copy(pending = s.pending.map { if (it.id == p.id) it.copy(status = if (result.optBoolean("queued")) "queued" else "sent", turnId = result.str("turnId")) else it }) }
                // Backfill also reconciles an ack whose event arrived before the local optimistic row.
                loadThread(p.sessionId, force = true)
            } catch (e: Exception) {
                if (generation != epoch) break
                _state.update { s -> s.copy(pending = s.pending.map { if (it.id == p.id) it.copy(status = "failed", error = e.message.orEmpty(), uncertain = (e as? ApiError)?.uncertain ?: true) else it }) }
                if (e is ApiError && e.code == "auth") failure(e)
            }
            save(true)
        }
    } } }
    fun retryMessage(id: String) {
        val message = _state.value.pending.find { it.id == id } ?: return
        if (_state.value.settingsPending(message.sessionId)) { _state.update { it.copy(actionError = "请先核对设置结果，再重试这条消息。") }; return }
        _state.update { s -> s.copy(pending = s.pending.map { if (it.id == id) it.forRetry(::commandId) else it }) }
        save(true); flushPending()
    }
    fun cancelPending(id: String) { _state.update { s -> s.copy(pending = s.pending.filterNot { it.id == id && it.status == "pending" }) }; save(true) }
    fun restoreFailed(id: String) {
        val p = _state.value.pending.find { it.id == id && it.status == "failed" } ?: return
        val key = "session:${p.sessionId}"
        _state.update { s -> s.copy(drafts = s.drafts + (key to Draft(p.text + if ((s.drafts[key]?.text ?: "").isNotBlank()) "\n" + s.drafts[key]!!.text else ""))) }
        // The failed row remains: an uncertain delivery can still arrive later, and retains its idempotency key.
        save(true)
    }
    fun stop() {
        val s = _state.value
        val command = stopRequest(s)
        if (command == null) {
            _state.update { it.copy(actionError = "当前轮次还在同步，请稍后确认后再停止。") }
            viewModelScope.launch { loadThread(s.sessionId, force = true) }; return
        }
        val key = "stop:${s.sessionId}"
        val previous = actionCommands[key]?.optJSONObject("command")
        if (previous?.str("expectedTurnId") == command.str("expectedTurnId")) command.put("createdAt", previous.optLong("createdAt"))
        perform(key, command)
    }
    fun approve(event: Event, optionId: String) { perform("approval:${event.data.str("approvalId")}", obj("op" to "approve", "sessionId" to event.sessionId, "approvalId" to event.data.str("approvalId"), "optionId" to optionId)) }
    fun answer(event: Event, selected: List<String>, custom: String) { perform("question:${event.data.str("questionId")}", obj("op" to "answer", "sessionId" to event.sessionId, "questionId" to event.data.str("questionId"), "answer" to obj("selected" to JSONArray(selected), "custom" to custom))) }
    private fun perform(requestKey: String, cmd: JSONObject, originalCommand: JSONObject? = null, onSuccess: () -> Unit = {}) {
        val setting = isSettingChange(cmd)
        val key = if (setting) "setting:${cmd.str("sessionId")}:${cmd.str("op")}" else requestKey
        if (key in _state.value.busyActions) return
        val active = api ?: return
        val signature = cmd.toString()
        val previous = actionCommands[key]
        val command = originalCommand?.copyJson() ?: if (previous?.str("signature") == signature) previous.getJSONObject("command") else cmd.copyJson().put("clientCommandId", commandId()).also { actionCommands[key] = obj("signature" to signature, "command" to it) }
        val id = command.str("clientCommandId")
        _state.update { it.copy(busyActions = it.busyActions + key, actionError = "", settingChanges = if (setting) it.settingChanges + (id to command.copyJson()) else it.settingChanges) }
        if (setting) save(true)
        val generation = epoch
        viewModelScope.launch {
            try {
                if (setting) persistBeforeSending()
                active.command(command)
                if (generation != epoch) return@launch
                if (setting) {
                    loadThread(cmd.str("sessionId"), force = true, requireFresh = true)
                    if (generation != epoch) return@launch
                    _state.update { it.copy(settingChanges = it.settingChanges - id) }
                }
                onSuccess()
                actionCommands.remove(key)
                _state.update { it.copy(notice = when { key.startsWith("stop:") -> "已请求停止"; key.startsWith("approval:") -> "已提交审批选择"; key.startsWith("question:") -> "已发送回答"; else -> "已更新" }) }
                if (!setting && cmd.str("sessionId").isNotBlank()) loadThread(cmd.str("sessionId"), force = true)
                refreshAll()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (e is ApiError && e.code == "already-resolved") { _state.update { it.copy(notice = "这条请求已在其他端处理") }; loadThread(cmd.str("sessionId"), force = true) }
                    else _state.update { it.copy(actionError = e.message ?: "操作失败，请重试。") }
                    if (e is ApiError && e.code == "auth") failure(e)
                    if (e is ApiError && !e.uncertain) {
                        actionCommands.remove(key)
                        if (setting) {
                            val reread = runCatching { loadThread(cmd.str("sessionId"), force = true, requireFresh = true) }.isSuccess
                            if (reread && generation == epoch) _state.update { it.copy(settingChanges = it.settingChanges - id) }
                        }
                    }
                }
            } finally { if (generation == epoch) { _state.update { it.copy(busyActions = it.busyActions - key) }; if (setting) { save(true); flushPending() } } }
        }
    }
    fun confirmSettings() {
        val active = api ?: return
        val session = _state.value.sessionId
        val commands = _state.value.settingChanges.values.filter { it.str("sessionId") == session }.map { it.copyJson() }
        val key = "setting-check:$session"
        if (key in _state.value.busyActions) return
        val generation = epoch
        _state.update { it.copy(busyActions = it.busyActions + key) }
        viewModelScope.launch {
            try {
                for (command in commands) {
                    val receipt = active.json("/api/commands/${enc(command.str("clientCommandId"))}") as? JSONObject ?: throw ApiError("设置回执无法识别。", "uncertain")
                    if (!confirmedSettingReceipt(command, receipt)) throw ApiError("设置结果仍待确认，原请求编号和输入已保留。", "uncertain")
                    loadThread(session, force = true, requireFresh = true)
                    if (generation != epoch) return@launch
                    _state.update { it.copy(settingChanges = it.settingChanges - command.str("clientCommandId")) }
                }
                if (generation == epoch) _state.update { it.copy(notice = "已核对设置，请确认当前模型与权限后发送。", actionError = "") }
            } catch (e: Exception) { if (generation == epoch) _state.update { it.copy(actionError = e.message ?: "设置结果待确认，输入已保留。") } }
            finally { if (generation == epoch) { _state.update { it.copy(busyActions = it.busyActions - key) }; save(true); flushPending() } }
        }
    }
    fun retrySettings() {
        val session = _state.value.sessionId
        _state.value.settingChanges.values.filter { it.str("sessionId") == session }.toList().forEach { command -> perform("setting-retry", command, originalCommand = command) }
    }
    fun rename(title: String) { val id = _state.value.sessionId; if (title.isNotBlank()) perform("rename", obj("op" to "rename", "sessionId" to id, "title" to title.trim())) }
    fun togglePin() { val s = _state.value; perform("pin", obj("op" to "pin", "sessionId" to s.sessionId, "pinned" to !(s.task?.pinned ?: false))) }
    fun toggleArchive() { val s = _state.value; perform("archive", obj("op" to "archive", "sessionId" to s.sessionId, "archived" to !(s.task?.archived ?: false))) }
    fun clearError() { _state.update { it.copy(actionError = "") } }
    fun clearNotice() { _state.update { it.copy(notice = "") } }
    suspend fun browse(path: String): JSONObject = (api ?: throw ApiError("请先连接服务器。")).json("/api/fs/browse?path=${enc(path)}") as JSONObject
    suspend fun projectFiles(path: String): JSONObject {
        val id = _state.value.task?.workspaceId ?: _state.value.projectId
        return (api ?: throw ApiError("请先连接服务器。")).json("/api/workspaces/${enc(id)}/fs?path=${enc(path)}") as JSONObject
    }
    suspend fun addProject(path: String, name: String) {
        val o = (api ?: throw ApiError("请先连接服务器。")).json("/api/workspaces", "POST", obj("path" to path, "name" to name.ifBlank { path.substringAfterLast('/') })) as JSONObject
        val p = Project.parse(o)
        _state.update { it.copy(projects = it.projects.filterNot { p2 -> p2.id == p.id } + p, projectId = p.id) }
        save(true)
    }
    suspend fun restoreProject(id: String) {
        val active = api ?: throw ApiError("请先连接服务器。")
        val restored = Project.parse(active.json("/api/workspaces/${enc(id)}", "PATCH", obj("archived" to false)) as JSONObject)
        _state.update { it.copy(projects = it.projects.map { p -> if (p.id == id) restored else p }) }; save(true)
    }
    fun showChanges(changes: List<FileChange>) {
        if (changes.isEmpty()) return
        _state.update { it.copy(viewer = Viewer("改动审阅", changes = changes, diffMode = true, returnRoute = it.route, reviewScope = reviewScope(it.sessionId, changes)), viewerTrail = emptyList(), route = "viewer") }
        selectChange(0)
    }
    fun selectChange(index: Int) {
        val generation = epoch
        val active = _state.value
        val viewer = active.viewer?.takeIf { it.diffMode } ?: active.viewerTrail.lastOrNull { it.diffMode } ?: return
        val change = viewer.changes.getOrNull(index) ?: return
        _state.update { it.copy(viewer = viewer.copy(selected = index, title = change.path.substringAfterLast('/'), path = change.path, content = change.diff.ifBlank { change.note }, loading = change.diff.isBlank() && change.diffFileId.isNotBlank(), error = ""), viewerTrail = if (active.viewer?.diffMode == false) emptyList() else it.viewerTrail) }
        if (change.diff.isBlank() && change.diffFileId.isNotBlank()) viewModelScope.launch {
            try { val text = api?.bytes("/files/${enc(change.diffFileId)}").orEmpty(); if (generation == epoch && _state.value.viewer?.changes == viewer.changes && _state.value.viewer?.selected == index) _state.update { it.copy(viewer = it.viewer?.copy(content = text, loading = false)) } }
            catch (e: Exception) { if (generation == epoch && _state.value.viewer?.diffMode == true && _state.value.viewer?.reviewScope == viewer.reviewScope && _state.value.viewer?.path == change.path && _state.value.viewer?.selected == index) _state.update { it.copy(viewer = it.viewer?.copy(error = e.message.orEmpty(), loading = false)) } }
        }
    }
    fun showFile(path: String) {
        val s = _state.value
        val generation = epoch
        val returnRoute = s.viewer?.returnRoute ?: s.route
        _state.update { it.copy(viewer = Viewer(path.substringAfterLast('/'), loading = true, path = path, returnRoute = returnRoute, reviewScope = s.viewer?.reviewScope.orEmpty()), viewerTrail = if (s.route == "viewer" && s.viewer != null) s.viewerTrail + s.viewer else emptyList(), route = "viewer") }
        viewModelScope.launch {
            try {
                val file = projectFiles(path)
                if (generation == epoch && _state.value.viewer?.path == path && _state.value.viewer?.diffMode == false) _state.update { it.copy(viewer = it.viewer?.copy(content = file.str("content") + if (file.optBoolean("truncated")) "\n\n[服务端已截断文件]" else "", loading = false)) }
            } catch (e: Exception) { if (generation == epoch && _state.value.viewer?.path == path) _state.update { it.copy(viewer = it.viewer?.copy(error = e.message.orEmpty(), loading = false)) } }
        }
    }
    fun reviewComment(line: String, comment: String) {
        val path = _state.value.viewer?.path.orEmpty()
        closeViewerToComposer()
        val s = _state.value
        val prefix = s.draft.text.let { if (it.isBlank()) "" else "$it\n\n" }
        editDraft(prefix + "请检查 @$path" + if (line.isNotBlank()) " 的第 $line 行：\n$comment" else "：\n$comment")
        _state.update { it.copy(notice = "审阅意见已放入输入框，确认后发送") }
    }
    fun saveReviewNote(note: ReviewNote, stage: Boolean = false) {
        val s = _state.value
        if (note.text.isBlank() || note.scope.isBlank() || note.sessionId != s.sessionId || s.viewer?.reviewScope != note.scope) return
        val saved = note.copy(id = note.id.ifBlank { commandId() }, text = note.text.trim())
        _state.update { it.copy(reviewNotes = if (it.reviewNotes.any { n -> n.id == saved.id }) it.reviewNotes.map { n -> if (n.id == saved.id) saved else n } else it.reviewNotes + saved, notice = if (stage) "" else "审阅意见已保存") }
        save(true)
        if (stage) stageReviewNotes()
    }
    fun removeReviewNote(id: String) { _state.update { it.copy(reviewNotes = it.reviewNotes.filterNot { n -> n.id == id }) }; save(true) }
    fun stageReviewNotes() {
        val s = _state.value; val v = s.viewer ?: return
        val notes = s.reviewNotes.filter { it.scope == v.reviewScope && it.sessionId == s.sessionId }
        if (notes.isEmpty()) return
        val key = "session:${s.sessionId}"
        val draft = appendReviewNotes(s.drafts[key] ?: Draft(), notes)
        val ids = notes.map { it.id }.toSet()
        _state.update { it.copy(drafts = it.drafts + (key to draft), reviewNotes = it.reviewNotes.filterNot { n -> n.id in ids }, viewer = null, viewerTrail = emptyList(), route = v.returnRoute, notice = "${notes.size} 条审阅意见已放入输入框，确认后发送") }
        save(true); syncDraft(key)
    }
    private fun closeViewerToComposer() { val v = _state.value.viewer ?: return; _state.update { it.copy(route = v.returnRoute, viewer = null, viewerTrail = emptyList()) } }
    fun referenceViewedFile() { val path = _state.value.viewer?.path.orEmpty(); closeViewerToComposer(); insertReference(path) }
    fun upload(uri: Uri, targetKey: String = "", targetProject: String = "", targetOrigin: String = "") {
        val s = _state.value
        val active = api ?: return
        if (s.uploading) return
        if (targetOrigin.isNotBlank() && targetOrigin != active.origin) { _state.update { it.copy(actionError = "服务器已切换，请在当前任务中重新选择附件。") }; return }
        val key = targetKey.ifBlank { s.draftKey }
        val project = targetProject.ifBlank { s.task?.workspaceId ?: s.projectId }
        if (project.isBlank()) { _state.update { it.copy(actionError = "请先选择项目。") }; return }
        val generation = epoch
        _state.update { it.copy(uploading = true, uploadProgress = "正在读取附件", actionError = "", projectId = project, route = if (key.startsWith("new:")) "new" else "chat", sessionId = if (key.startsWith("session:")) key.removePrefix("session:") else "") }
        viewModelScope.launch {
            var temp: File? = null
            try {
                val resolver = getApplication<Application>().contentResolver
                var name = "attachment"; var size = -1L
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) { val ni = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME); val si = cursor.getColumnIndex(OpenableColumns.SIZE); if (ni >= 0) name = cursor.getString(ni); if (si >= 0 && !cursor.isNull(si)) size = cursor.getLong(si) }
                }
                if (size > 100L * 1024 * 1024) throw ApiError("单个附件最大 100 MB。")
                val mime = resolver.getType(uri) ?: "application/octet-stream"
                val tempFile = File.createTempFile("upload-", ".bin", getApplication<Application>().cacheDir)
                temp = tempFile
                val sha = withContext(Dispatchers.IO) {
                    val digest = MessageDigest.getInstance("SHA-256")
                    resolver.openInputStream(uri).use { input ->
                        if (input == null) throw ApiError("无法读取所选文件。")
                        tempFile.outputStream().use { out ->
                            val buffer = ByteArray(64 * 1024); var total = 0L
                            while (true) { val count = input.read(buffer); if (count < 0) break; total += count; if (total > 100L * 1024 * 1024) throw ApiError("单个附件最大 100 MB。"); out.write(buffer, 0, count); digest.update(buffer, 0, count) }
                        }
                    }
                    digest.digest().joinToString("") { "%02x".format(it) }
                }
                val init = active.json("/api/uploads", "POST", obj("name" to name, "size" to tempFile.length(), "sha256" to sha, "mime" to mime)) as JSONObject
                var fileId = init.str("existingFileId")
                if (fileId.isBlank()) {
                    val uploadId = init.str("uploadId"); val chunkSize = init.optInt("chunkSize", 1048576)
                    val received = init.optJSONArray("received").let { a -> if (a == null) emptySet() else (0 until a.length()).map { a.optInt(it) }.toSet() }
                    withContext(Dispatchers.IO) {
                        tempFile.inputStream().use { input ->
                            var index = 0; var sent = 0L
                            while (true) {
                                val buffer = ByteArray(chunkSize)
                                var count = 0
                                while (count < chunkSize) { val n = input.read(buffer, count, chunkSize - count); if (n < 0) break; count += n }
                                val data = buffer.copyOf(count)
                                if (data.isEmpty()) break
                                if (index !in received) active.chunk("/api/uploads/${enc(uploadId)}/chunks/$index", data)
                                sent += data.size; index++
                                _state.update { it.copy(uploadProgress = "正在上传 ${(sent * 100 / maxOf(1, tempFile.length())).toInt()}%") }
                            }
                        }
                    }
                    fileId = (active.json("/api/uploads/${enc(uploadId)}/complete", "POST") as JSONObject).str("fileId")
                }
                var reference = ""
                if (!mime.startsWith("image/")) reference = (active.json("/api/workspaces/${enc(project)}/attach", "POST", obj("fileId" to fileId, "name" to name)) as JSONObject).str("path")
                if (generation != epoch) return@launch
                val attachment = Attachment(fileId, name, mime, reference, uri.toString())
                _state.update { current ->
                    val d = current.drafts[key] ?: Draft()
                    current.copy(drafts = current.drafts + (key to d.copy(text = d.text + if (reference.isNotBlank()) (if (d.text.isBlank()) "" else "\n") + "@$reference " else "", attachments = d.attachments + attachment)), uploading = false, uploadProgress = "")
                }
                save(true); syncDraft(key)
            } catch (e: Exception) { if (generation == epoch) _state.update { it.copy(uploading = false, uploadProgress = "", actionError = e.message ?: "附件上传失败，请重试。") } }
            finally { temp?.delete() }
        }
    }
    fun authenticatedImage(fileId: String): coil.request.ImageRequest = coil.request.ImageRequest.Builder(getApplication<Application>()).data(api?.origin.orEmpty() + "/files/" + enc(fileId)).addHeader("Cookie", api?.cookie.orEmpty()).build()
    suspend fun dshStatus(): JSONObject = (api ?: throw ApiError("请先连接服务器。")).json("/api/dsh") as JSONObject
    suspend fun connectDsh(link: String) { (api ?: throw ApiError("请先连接服务器。")).json("/api/dsh/connect", "POST", obj("link" to link)); refreshAll() }
    suspend fun scanProviders(): JSONObject { val result = (api ?: throw ApiError("请先连接服务器。")).json("/api/providers/scan", "POST") as JSONObject; refreshAll(); return result }
    suspend fun saveProvider(data: JSONObject, id: String = "") { (api ?: throw ApiError("请先连接服务器。")).json(if (id.isBlank()) "/api/providers" else "/api/providers/${enc(id)}", if (id.isBlank()) "POST" else "PATCH", data); refreshAll() }
    private fun enc(text: String): String = URLEncoder.encode(text, "UTF-8")
    override fun onCleared() { socket?.cancel(); api?.client?.dispatcher?.executorService?.shutdown(); super.onCleared() }
}
