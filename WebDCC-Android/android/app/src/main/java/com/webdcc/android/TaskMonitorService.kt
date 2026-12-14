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
    /** Notification cursors contain status metadata only. Never fetch a hidden transcript. */
    private inner class WatchServer(val origin: String, val client: MobileApi) {
        private var feedAfter = 0L; private var feedEpoch = ""
        private val watches = linkedMapOf<String, TaskStatusWatch>()
        private var loop: Job? = null; private var baseline = true
        var authFailed = false; var offline = false; var initializing = true
        val initializationDeadline = android.os.SystemClock.elapsedRealtime() + 60_000L
        fun activeCount() = watches.values.count { it.active }
        fun firstActive() = watches.values.firstOrNull { it.active }?.id.orEmpty()
        fun initialize(freshOrigin: String) {
            val saved = readState(); baseline = !saved
            mergeSeed(fresh = !saved)
            loop = scope.launch {
                var failures = 0
                while (isActive) {
                    try {
                        network.withPermit {
                            if (vault.address(origin).isBlank()) return@launch
                            var caughtUp = false
                            // A busy server cannot monopolize this service's two network slots.
                            for (pageNumber in 0 until 2) {
                                val before = feedAfter
                                val page = client.json("/api/feed?after=$before") as JSONObject
                                page.items("entries").sortedBy { it.optLong("feedSeq") }.forEach { entry ->
                                    val seq = entry.optLong("feedSeq"); if (seq <= feedAfter) return@forEach
                                    val id = entry.str("sessionId"); val patch = entry.optJSONObject("patch") ?: JSONObject()
                                    val watch = watches[id] ?: if (patch.str("status") in setOf("running", "waiting")) TaskStatusWatch(id,patch.str("title","WebDCC 任务"),"").also { watches[id] = it } else null
                                    watch?.apply(seq,patch,!baseline); feedAfter = seq
                                }
                                if (page.items("entries").size < 1000 || feedAfter <= before) { caughtUp = true; break }
                            }
                            watches.values.forEach { deliver(it) }
                            if (caughtUp) baseline = false
                            persist()
                        }
                        initializing = false; offline = false; failures = 0
                        if (watches.size > 100) watches.values.filter { !it.active && it.pending == null }.take(watches.size-100).map { it.id }.forEach { watches.remove(it) }
                        delay(5000)
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) {
                        initializing = false; offline = true
                        if (e is ApiError && e.code == "auth") {
                            authFailed = true; vault.invalidate(origin); notifications.paused(origin,"登录已过期，其他服务器继续监听"); return@launch
                        }
                        delay(minOf(60_000L,3000L*(1 shl minOf(failures++,4))))
                    }
                }
            }
        }
        fun close() { loop?.cancel(); client.close() }
        private fun stateFile() = AtomicFile(File(filesDir,"task-monitor-${TaskNotifications.key(origin)}.json"))
        private fun readState(): Boolean {
            val saved = runCatching { JSONObject(stateFile().openRead().bufferedReader().use { it.readText() }) }.getOrNull() ?: return false
            if (saved.str("origin") != origin) return false
            feedAfter = saved.optLong("feedAfter"); feedEpoch = saved.str("feedEpoch")
            if (saved.optInt("schema") == 2) saved.items("watches").map { TaskStatusWatch.parse(it) }.forEach { watches[it.id] = it }
            else saved.items("watches").forEach { watches[it.str("id")] = TaskStatusWatch(it.str("id"),it.str("title"),it.str("status")) }
            return true
        }
        private suspend fun persist() {
            val text = obj("schema" to 2,"origin" to origin,"feedAfter" to feedAfter,"feedEpoch" to feedEpoch,"watches" to JSONArray(watches.values.map { it.json() })).toString()
            withContext(Dispatchers.IO) {
                val file = stateFile(); var stream: java.io.FileOutputStream? = null
                try { stream = file.startWrite(); stream.write(text.toByteArray()); file.finishWrite(stream) }
                catch (_: Exception) { stream?.let { file.failWrite(it) } }
            }
        }
        fun mergeSeed(fresh: Boolean) {
            val seed = readSeed(this@TaskMonitorService,origin) ?: return
            val nextEpoch = seed.str("feedEpoch")
            val reset = nextEpoch.isNotBlank() && nextEpoch != feedEpoch
            if (fresh || reset) { watches.clear(); feedAfter = seed.optLong("feedAfter"); feedEpoch = nextEpoch; baseline = false }
            seed.items("tasks").forEach { row ->
                val id = row.str("id"); if (id.isBlank()) return@forEach
                val watch = watches.getOrPut(id) { TaskStatusWatch(id,row.str("title"),"").also { it.apply(maxOf(1, row.optLong("feedSeq",seed.optLong("feedAfter"))),obj("status" to row.str("status"))) } }
                watch.title = row.str("title",watch.title)
            }
        }
        private fun deliver(watch: TaskStatusWatch) {
            if (vault.address(origin).isBlank()) return
            if (watch.status != "waiting" && watch.shownKind == "attention") { notifications.cancelTask(origin,watch.id); watch.shownKind = "" }
            val alert = watch.pending ?: return
            if (TaskVisibility.viewing(origin,watch.id)) { if (!alert.waiting) watch.consume(); return }
            if (notifications.post(origin,watch.title,alert)) { watch.shownKind = alert.kind; watch.consume() }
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
