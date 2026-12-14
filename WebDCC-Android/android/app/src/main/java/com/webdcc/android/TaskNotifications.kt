package com.webdcc.android

import android.Manifest
import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import java.security.MessageDigest

/** The activity updates these values; a notification never opens a screen on its own. */
object TaskVisibility {
    @Volatile var foreground = false
    @Volatile var origin = ""
    @Volatile var sessionId = ""
    @Volatile var workspaceId = ""
    @Volatile var todoPlanId = ""
    @Volatile var personalTodo = false
    fun viewing(server: String, id: String) = foreground && origin == server && sessionId == id
    fun viewingTodo(scope: com.webdcc.todo.TodoScope, id: String) = foreground && (personalTodo || (origin == scope.serverOrigin && workspaceId == scope.workspaceId)) && (todoPlanId == id || todoPlanId == com.webdcc.todo.directHash(scope.key) + ":" + id)
}

class TaskNotifications(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    init {
        manager.createNotificationChannel(NotificationChannel(EVENTS, "任务完成与待处理", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "任务完成、执行失败、等待审批或回答时提醒"; lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        })
        manager.createNotificationChannel(NotificationChannel(MONITOR, "后台任务监听", NotificationManager.IMPORTANCE_LOW).apply {
            description = "有任务执行或等待处理时保持后台提醒"; setShowBadge(false)
        })
    }

    fun allowed(): Boolean = manager.areNotificationsEnabled() &&
        (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
        manager.getNotificationChannel(EVENTS)?.importance != NotificationManager.IMPORTANCE_NONE

    private fun pendingIntent(origin: String, id: String): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).setAction(OPEN_TASK)
            .setData(Uri.Builder().scheme("webdcc").authority("task").appendPath(key(origin)).appendPath(id).build())
            .putExtra("origin", origin).putExtra("sessionId", id)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun monitor(origin: String, sessionId: String, count: Int, offline: Boolean = false, servers: Int = 1): Notification = Notification.Builder(context, MONITOR)
        .setSmallIcon(com.webdcc.android.R.drawable.ic_notification)
        .setContentTitle(if (offline) "后台提醒正在重连" else "后台任务提醒已开启")
        .setContentText(if (offline) "$servers 台服务器 · 部分连接正在重试" else "$servers 台服务器 · $count 个任务执行中或等待处理")
        .setContentIntent(pendingIntent(origin, sessionId)).setOngoing(true).setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_SERVICE).setVisibility(Notification.VISIBILITY_PRIVATE).build()

    fun directMonitor(origin: String, id: String): Notification = Notification.Builder(context, MONITOR)
        .setSmallIcon(com.webdcc.android.R.drawable.ic_notification).setContentTitle("待办正在整理")
        .setContentText("正在等待自定义模型回复 · 点此返回")
        .setContentIntent(if (origin.isNotBlank()) pendingIntent(origin, id) else PendingIntent.getActivity(context, 1,
            Intent(context, MainActivity::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
        .setOngoing(true).setOnlyAlertOnce(true).setCategory(Notification.CATEGORY_SERVICE).setVisibility(Notification.VISIBILITY_PRIVATE).build()

    fun post(origin: String, title: String, alert: TaskAlert): Boolean {
        if (!allowed()) return false
        val profiles = runCatching { ConnectionVault(context).profiles() }.getOrDefault(emptyList())
        val profile = profiles.find { it.origin == origin }
        val personal = origin == com.webdcc.todo.TodoScope.PERSONAL_ORIGIN && alert.kind.startsWith("todo-")
        val retainedTodo = alert.sessionId.startsWith("direct-") && alert.kind.startsWith("todo-") && TodoNotificationIndex(context).find(origin, alert.sessionId) != null
        if (profile == null && !personal && !retainedTodo) return false
        val displayTitle = if (profiles.size > 1 && profile != null) "${profile.name} · $title" else title
        val tag = tag(origin, alert.sessionId)
        if (manager.activeNotifications.any { it.tag == tag && it.id == EVENT_ID && it.notification.extras.getLong("webdcc_event_seq", -1) == alert.seq && it.notification.extras.getString("webdcc_alert_kind") == alert.kind }) return true
        val message = when (alert.kind) {
            "approval" -> "需要你批准后才能继续，点此处理"
            "question" -> "需要你回答后才能继续，点此处理"
            "failed" -> "任务执行失败，点此查看原因"
            "attention" -> "任务需要处理，点此查看审批或问题"
            "ended" -> "任务已结束，点此核对结果"
            "todo-completed" -> "待办已整理好，点此确认保存"
            "todo-failed" -> "待办整理失败，点此查看原因"
            "todo-unknown" -> "待办整理结果尚未确认，点此查看"
            else -> "任务已完成，点此查看结果"
        }
        val public = Notification.Builder(context, EVENTS).setSmallIcon(com.webdcc.android.R.drawable.ic_notification)
            .setContentTitle("WebDCC 任务有新状态").setContentText("解锁后查看").build()
        val notification = Notification.Builder(context, EVENTS).setSmallIcon(com.webdcc.android.R.drawable.ic_notification)
            .setContentTitle(displayTitle.ifBlank { "WebDCC 任务" }).setContentText(message)
            .setContentIntent(pendingIntent(origin, alert.sessionId)).setAutoCancel(true)
            .addExtras(Bundle().apply { putLong("webdcc_event_seq", alert.seq); putString("webdcc_alert_kind", alert.kind) })
            .setCategory(if (alert.waiting) Notification.CATEGORY_REMINDER else Notification.CATEGORY_STATUS)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(public).build()
        return try { manager.notify(tag, EVENT_ID, notification); true } catch (_: SecurityException) { false }
    }

    fun paused(origin: String, reason: String = "系统限制了本次后台同步时长，请打开 WebDCC 恢复") {
        if (!allowed()) return
        val note = Notification.Builder(context, EVENTS).setSmallIcon(com.webdcc.android.R.drawable.ic_notification)
            .setContentTitle("后台提醒已暂停").setContentText(reason)
            .setContentIntent(pendingIntent(origin, "")).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PRIVATE).build()
        manager.notify("monitor-timeout:" + key(origin), EVENT_ID, note)
    }
    fun cancelTask(origin: String, id: String) { manager.cancel(tag(origin, id), EVENT_ID) }
    fun cancelServer(origin: String) { manager.activeNotifications.filter { it.tag?.startsWith("task:${key(origin)}:") == true || it.tag == "monitor-timeout:${key(origin)}" }.forEach { manager.cancel(it.tag, it.id) } }
    fun cancelEvents() { manager.activeNotifications.filter { it.id == EVENT_ID }.forEach { manager.cancel(it.tag, it.id) } }

    companion object {
        const val OPEN_TASK = "com.webdcc.android.OPEN_TASK"
        const val EVENTS = "task_events_v1"
        const val MONITOR = "task_monitor_v1"
        const val MONITOR_ID = 7301
        const val EVENT_ID = 7302
        fun key(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).joinToString("") { "%02x".format(it) }.take(24)
        private fun tag(origin: String, id: String) = "task:${key(origin)}:$id"
    }
}
