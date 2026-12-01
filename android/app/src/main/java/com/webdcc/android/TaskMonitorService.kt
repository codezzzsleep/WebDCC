package com.webdcc.android

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.AtomicFile
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URLEncoder

/** One foreground service, isolated read-only cursors and clients for every saved server. */
class TaskMonitorService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val network = Semaphore(2)
    private lateinit var notifications: TaskNotifications
    private lateinit var vault: ConnectionVault
    private val trackers = linkedMapOf<String, WatchServer>()
    private var starters = 0
    private var lastStatus = ""
    override fun onCreate() {
        super.onCreate(); notifications = TaskNotifications(this); vault = ConnectionVault(this); running = true; requested = false
        val initial = notifications.monitor(vault.activeOrigin(), "", 0)
        if (Build.VERSION.SDK_INT >= 29) startForeground(TaskNotifications.MONITOR_ID, initial, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else startForeground(TaskNotifications.MONITOR_ID, initial)
        scope.launch {
            var emptySince = 0L
            while (isActive) {
                if (!enabled(this@TaskMonitorService) || !notifications.allowed()) { stopSelf(); return@launch }
                val count = trackers.values.filterNot { it.authFailed }.sumOf { it.activeCount() }
                val offline = trackers.values.any { it.offline && !it.authFailed }
                val target = trackers.values.firstOrNull { it.activeCount() > 0 && !it.authFailed }
                val signature = "$count:$offline:${trackers.size}:${target?.origin}"
                if (signature != lastStatus) {
                    lastStatus = signature
                    getSystemService(android.app.NotificationManager::class.java).notify(TaskNotifications.MONITOR_ID,
                        notifications.monitor(target?.origin ?: vault.activeOrigin(), target?.firstActive().orEmpty(), count, offline, trackers.size))
                }
                val now = android.os.SystemClock.elapsedRealtime()
                if (count > 0 || starters > 0 || trackers.values.any { it.initializing && now < it.initializationDeadline }) emptySince = 0
                else if (emptySince == 0L) emptySince = now
                else if (now - emptySince >= 15_000L) { stopSelf(); return@launch }
                delay(1000)
            }
        }
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!enabled(this) || !notifications.allowed()) { stopSelf(); return START_NOT_STICKY }
        starters++
        scope.launch {
            try {
                val profiles = withContext(Dispatchers.IO) { vault.profiles().mapNotNull { p -> vault.cookie(p.origin)?.let { p.origin to (vault.address(p.origin) to it) } }.toMap() }
                trackers.keys.filter { it !in profiles }.toList().forEach { trackers.remove(it)?.close() }
                for ((origin, pair) in profiles) {
                    val old = trackers[origin]
                    if (old == null || old.client.cookie != pair.second || old.authFailed) {
                        old?.close()
                        val tracker = WatchServer(origin, MobileApi(pair.first, pair.second))
                        trackers[origin] = tracker; tracker.initialize(intent?.getStringExtra("origin").orEmpty())
                    } else old.mergeSeed(fresh = false)
                }
            } catch (_: Exception) { notifications.paused(vault.activeOrigin(), "服务器连接暂时无法读取，请打开应用检查"); stopSelf() }
            finally { starters-- }
        }
        return START_STICKY
    }
    private inner class WatchServer(val origin: String, val client: MobileApi) {
        private var feedAfter = 0L
        private val watches = linkedMapOf<String, AlertWatch>()
        private var loop: Job? = null
        private var baseline = false
        var authFailed = false
        var offline = false
        var initializing = true
        val initializationDeadline = android.os.SystemClock.elapsedRealtime() + 60_000L
        fun activeCount() = watches.values.count { it.active }
        fun firstActive() = watches.values.firstOrNull { it.active }?.id.orEmpty()
        fun initialize(freshOrigin: String) {
            val saved = readState(); baseline = !saved && readSeed(this@TaskMonitorService, origin) == null
            mergeSeed(fresh = origin == freshOrigin && !saved)
            loop = scope.launch {
                var failures = 0
                while (isActive) {
                    try {
                        network.withPermit {
                            if (vault.address(origin).isBlank()) return@launch
                            pollFeed(client)
                            watches.values.toList().forEach { watch ->
                                try { if (watch.active || watch.dirty || baseline) { pollEvents(client, watch); watch.dirty = false }; deliver(watch) }
                                catch (e: ApiError) { if (e.code == "http-404") { watches.remove(watch.id); notifications.cancelTask(origin, watch.id) } else throw e }
                            }
                            baseline = false; persist()
                            writeSeed(this@TaskMonitorService, obj("origin" to origin, "feedAfter" to feedAfter, "tasks" to JSONArray(watches.values.filter { it.active }.map {
                                obj("id" to it.id, "title" to it.title, "status" to it.status, "after" to it.after, "pending" to JSONArray(it.pending.values.map { e -> e.json() }))
                            })))
                        }
                        initializing = false; offline = false; failures = 0
                        if (watches.size > 100) watches.values.filterNot { it.active }.take(watches.size - 100).map { it.id }.forEach { watches.remove(it) }
                        delay(5000)
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) {
                        initializing = false; offline = true
                        if (e is ApiError && e.code == "auth") {
                            authFailed = true; vault.invalidate(origin)
                            notifications.paused(origin, "${vault.profiles().find { it.origin == origin }?.name ?: "服务器"} 登录已过期，其他服务器继续监听")
                            return@launch
                        }
                        delay(minOf(60_000L, 3_000L * (1 shl minOf(failures++, 4))))
                    }
                }
            }
        }
        fun close() { loop?.cancel(); client.client.dispatcher.cancelAll(); client.client.connectionPool.evictAll() }
    private fun stateFile() = AtomicFile(File(filesDir, "task-monitor-${TaskNotifications.key(origin)}.json"))
    private fun readState(): Boolean {
        watches.clear(); feedAfter = 0
        val saved = runCatching { JSONObject(stateFile().openRead().bufferedReader().use { it.readText() }) }.getOrNull() ?: return false
        if (saved.str("origin") != origin) return false
        feedAfter = saved.optLong("feedAfter")
        saved.items("watches").map { AlertWatch.parse(it) }.forEach { watches[it.id] = it }
        return true
    }
    private suspend fun persist() {
        val data = obj("origin" to origin, "feedAfter" to feedAfter, "watches" to JSONArray(watches.values.map { it.json() })).toString()
        val file = stateFile()
        withContext(Dispatchers.IO) {
            var stream: java.io.FileOutputStream? = null
            try { stream = file.startWrite(); stream.write(data.toByteArray()); file.finishWrite(stream) }
            catch (_: Exception) { if (stream != null) file.failWrite(stream) }
        }
    }

    fun mergeSeed(fresh: Boolean) {
        val seed = readSeed(this@TaskMonitorService, origin) ?: return
        if (seed.str("origin") != origin) return
        val rows = seed.items("tasks")
        if (fresh) {
            // The foreground UI already caught up. Do not replay an old monitor's idle history.
            watches.keys.retainAll(rows.map { it.str("id") }.toSet())
            feedAfter = maxOf(feedAfter, seed.optLong("feedAfter"))
        }
        rows.forEach { row ->
            val id = row.str("id")
            if (id.isBlank()) return@forEach
            val existing = watches[id]
            val watch = existing ?: AlertWatch(id, row.str("title"), row.str("status"), row.optLong("after")).also {
                it.needsPendingSnapshot = row.str("status") == "waiting" || row.items("pending").isNotEmpty()
                watches[id] = it
            }
            watch.title = row.str("title", watch.title)
            if (existing == null) watch.seedPending(row.items("pending").map { Event.parse(it) })
        }
    }

    private suspend fun pollFeed(active: MobileApi) {
        while (true) {
            val page = active.json("/api/feed?after=$feedAfter") as JSONObject
            val entries = page.items("entries").sortedBy { it.optLong("feedSeq") }
            entries.forEach { entry ->
                val seq = entry.optLong("feedSeq")
                if (seq <= feedAfter) return@forEach
                val id = entry.str("sessionId")
                val patch = entry.optJSONObject("patch") ?: JSONObject()
                val watch = watches[id] ?: if (patch.str("status") in setOf("running", "waiting"))
                    AlertWatch(id, patch.str("title", "WebDCC 任务"), patch.str("status")).also { it.needsPendingSnapshot = true; watches[id] = it } else null
                if (watch != null) {
                    watch.dirty = true
                    if (patch.has("title")) watch.title = patch.str("title")
                    if (patch.has("status")) watch.status = patch.str("status")
                }
                feedAfter = seq
            }
            if (entries.size < 1000) return
        }
    }

    private suspend fun pollEvents(active: MobileApi, watch: AlertWatch) {
        val id = URLEncoder.encode(watch.id, "UTF-8")
        if (baseline || watch.needsPendingSnapshot) {
            val detail = active.json("/api/sessions/$id") as JSONObject
            watch.title = detail.str("title", watch.title)
            watch.status = detail.str("status", watch.status)
            val page = active.events(watch.id, before = detail.optLong("lastSeq") + 1, initialLimit = 500).data
            watch.replacePending(page.items("events").map { Event.parse(it) })
            watch.needsPendingSnapshot = false
            if (baseline) { watch.after = maxOf(watch.after, detail.optLong("lastSeq")); return }
        }
        while (true) {
            val page = active.events(watch.id, after = watch.after, initialLimit = 500)
            val events = page.data.items("events").map { Event.parse(it) }
            val old = watch.after
            watch.merge(events)
            if (events.size < page.limit || watch.after <= old) return
        }
    }

    private fun deliver(watch: AlertWatch) {
        if (vault.address(origin).isBlank()) return
        if (watch.pending.isEmpty() && watch.shownKind in setOf("approval", "question")) {
            notifications.cancelTask(origin, watch.id); watch.shownKind = ""
        }
        val alert = watch.nextAlert() ?: return
        if (TaskVisibility.viewing(origin, watch.id)) {
            // A still-pending request is reminded once the user leaves this task.
            if (!alert.waiting) watch.consume(alert)
            return
        }
        if (notifications.post(origin, watch.title, alert)) { watch.consume(alert); watch.shownKind = alert.kind }
    }


    }
    override fun onTimeout(startId: Int, fgsType: Int) {
        notifications.paused(vault.activeOrigin()); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
    }
    override fun onDestroy() {
        running = false; requested = false; lastSeed = ""; scope.cancel(); trackers.values.forEach { it.close() }; trackers.clear()
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy()
    }
    override fun onBind(intent: Intent?): IBinder? = null
    companion object {
        const val PREFS = "task_notifications"
        @Volatile private var running = false
        @Volatile private var requested = false
        private var lastSeed = ""
        fun enabled(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("enabled", true)
        private fun seedKey(origin: String) = "seed:" + TaskNotifications.key(origin)
        private fun readSeed(context: Context, origin: String): JSONObject? {
            val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val text = p.getString(seedKey(origin), null) ?: p.getString("seed", null) ?: return null
            return runCatching { JSONObject(text) }.getOrNull()?.takeIf { it.str("origin") == origin }
        }
        private fun writeSeed(context: Context, seed: JSONObject) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(seedKey(seed.str("origin")), seed.toString()).apply()
        }
        fun stop(context: Context) { context.stopService(Intent(context, TaskMonitorService::class.java)); requested = false; lastSeed = "" }
        fun profilesChanged(context: Context) {
            if (running) runCatching { context.startService(Intent(context, TaskMonitorService::class.java).setAction("profiles")) }
        }
        /** Foreground-only start. Empty active-server seeds never erase another server's task. */
        fun reconcile(context: Context, seed: JSONObject, enabled: Boolean, allowed: Boolean) {
            if (!enabled || !allowed) { stop(context); return }
            val origin = seed.str("origin"); if (origin.isBlank()) return
            writeSeed(context, seed)
            val profiles = runCatching { ConnectionVault(context).profiles() }.getOrDefault(emptyList())
            val needed = profiles.any { readSeed(context, it.origin)?.items("tasks")?.isNotEmpty() == true && !it.needsLogin }
            if (!needed && !running) return
            val signature = seed.toString() + profiles.joinToString { it.origin + ":" + it.expiresAt }
            if (signature == lastSeed && (running || requested)) return
            lastSeed = signature
            val intent = Intent(context, TaskMonitorService::class.java).setAction("ui-seed").putExtra("origin", origin)
            try {
                if (!running && !requested) { requested = true; context.startForegroundService(intent) } else if (running) context.startService(intent)
            } catch (_: IllegalStateException) { requested = false; lastSeed = "" }
              catch (_: SecurityException) { requested = false; lastSeed = "" }
        }
    }
}
