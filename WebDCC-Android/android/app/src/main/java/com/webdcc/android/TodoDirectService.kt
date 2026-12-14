package com.webdcc.android

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import com.webdcc.todo.*
import kotlinx.coroutines.*

/** Owns the direct HTTP call when the Activity is backgrounded; never replays an uncertain POST. */
class TodoDirectService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val running = mutableSetOf<String>()
    private var starters = 0
    private lateinit var runtime: TodoDirectRuntime
    private lateinit var notes: TaskNotifications
    override fun onCreate() {
        super.onCreate(); runtime = TodoDirectRuntime.get(this); notes = TaskNotifications(this)
        val note = notes.directMonitor("", "")
        if (Build.VERSION.SDK_INT >= 29) startForeground(MONITOR_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else startForeground(MONITOR_ID, note)
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val key = intent?.getStringExtra("key")
        starters++
        scope.launch {
            try {
                if (key != null && key.matches(Regex("[a-f0-9]{64}"))) launchJob(key, recovery = false)
                else runtime.store.pending().forEach { launchJob(it.key, recovery = true) }
            } finally { starters--; finishIfIdle() }
        }
        return START_STICKY
    }
    private fun launchJob(key: String, recovery: Boolean) {
        if (!running.add(key)) return
        scope.launch {
            try {
                val saved = runtime.store.read(key) ?: return@launch
                getSystemService(android.app.NotificationManager::class.java).notify(MONITOR_ID, notes.directMonitor(saved.scope.serverOrigin, saved.notificationId))
                val result = when {
                    saved.state == DirectJobState.PREPARED && !recovery -> runtime.engine.execute(key)
                    saved.state in setOf(DirectJobState.PREPARED, DirectJobState.IN_FLIGHT) -> runtime.engine.recoverInterrupted(key)
                    else -> saved
                }
                deliver(result)
            } catch (_: CancellationException) { /* Engine already retained the uncertain request. */ }
            catch (_: Exception) { /* The encrypted record is retained; opening the draft shows its error. */ }
            finally { running.remove(key); finishIfIdle() }
        }
    }
    private suspend fun deliver(job: DirectJob) {
        val claimed = runtime.engine.claimAlert(job.key) ?: return
        val saved = com.webdcc.todo.android.PersonalTodoStorage(this).read()?.let(TodoCodec::decodeSnapshot) ?: return
        fun matches(id: String, context: TodoContext?) = id == claimed.draftId || (context?.legacyScopeHash == directHash(claimed.scope.key) && context.legacyId == claimed.draftId)
        val relevant = saved.allDrafts.any { matches(it.id, it.context) && it.requestId == claimed.requestId } ||
            saved.boards.any { matches(it.id, it.context) && it.planningRequestId == claimed.requestId }
        if (!relevant) return
        if (!TaskMonitorService.enabled(this) || TaskVisibility.viewingTodo(claimed.scope, claimed.draftId)) return
        val kind = when (claimed.state) { DirectJobState.SUCCEEDED -> "todo-completed"; DirectJobState.FAILED -> "todo-failed"; else -> "todo-unknown" }
        notes.post(claimed.scope.serverOrigin, "待办 · ${claimed.config.model}", TaskAlert(claimed.notificationId, claimed.createdAt, kind))
    }
    private fun finishIfIdle() { if (starters == 0 && running.isEmpty()) { stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() } }
    override fun onTimeout(startId: Int, fgsType: Int) { scope.cancel(); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf() }
    override fun onDestroy() { scope.cancel(); super.onDestroy() }
    override fun onBind(intent: Intent?): IBinder? = null
    companion object {
        const val MONITOR_ID = 7401
        fun start(context: Context, key: String) {
            val intent = Intent(context, TodoDirectService::class.java).putExtra("key", key)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }
    }
}
