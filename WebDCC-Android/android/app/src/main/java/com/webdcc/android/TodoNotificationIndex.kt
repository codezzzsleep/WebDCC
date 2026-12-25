package com.webdcc.android

import android.content.Context
import org.json.JSONObject
import java.security.MessageDigest

data class TodoNotificationTarget(val workspaceId: String, val planId: String, val requestId: String? = null, val personalCollection: Boolean = false)

/** Opaque local navigation identities only; no authentication material is stored here. */
class TodoNotificationIndex(context: Context) {
    private val preferences = context.getSharedPreferences("todo-notification-index-v1", Context.MODE_PRIVATE)
    private fun key(origin: String, session: String) = MessageDigest.getInstance("SHA-256").digest((origin + "\n" + session).toByteArray()).joinToString("") { "%02x".format(it) }
    fun record(origin: String, session: String, workspace: String, plan: String, requestId: String? = null, personalCollection: Boolean = false) {
        check(preferences.edit().putString(key(origin, session), obj("workspaceId" to workspace, "planId" to plan, "requestId" to requestId, "personalCollection" to personalCollection).toString()).commit()) { "无法保存待办通知入口，请检查手机存储。" }
    }
    fun find(origin: String, session: String): TodoNotificationTarget? = runCatching {
        val text = preferences.getString(key(origin, session), null) ?: return null
        val row = JSONObject(text)
        TodoNotificationTarget(row.getString("workspaceId"), row.getString("planId"), row.str("requestId").ifBlank { null }, row.optBoolean("personalCollection"))
    }.getOrNull()
}
