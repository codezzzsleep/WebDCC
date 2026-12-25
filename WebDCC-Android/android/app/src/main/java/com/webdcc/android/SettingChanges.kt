package com.webdcc.android

import org.json.JSONArray
import org.json.JSONObject

private val settingOps = mapOf("set-model" to "model", "set-reasoning-effort" to "reasoningEffort", "set-access-mode" to "accessMode")
fun isSettingChange(command: JSONObject) = command.str("op") in settingOps && command.str("sessionId").isNotBlank()
fun AppState.settingsPending(id: String = sessionId) = settingChanges.values.any { it.str("sessionId") == id }
fun AppState.canSendInput() = !creating && !uploading && (draft.text.isNotBlank() || draft.attachments.any { it.isImage }) && (route == "new" || !settingsPending())
fun settingChangesJson(changes: Map<String, JSONObject>) = JSONArray(changes.values.toList())
fun readSettingChanges(value: JSONArray?) = value.objects().filter { isSettingChange(it) && it.str("clientCommandId").isNotBlank() }.associateBy { it.str("clientCommandId") }

/** Only an exact durable command result resolves an unknown setting change. */
fun confirmedSettingReceipt(command: JSONObject, receipt: JSONObject): Boolean {
    if (receipt.str("commandId") != command.str("clientCommandId") || receipt.str("sessionId") != command.str("sessionId") || receipt.str("op") != command.str("op")) return false
    val payload = receipt.optJSONObject("payload") ?: return false
    val field = settingOps[command.str("op")] ?: return false
    if (listOf("clientCommandId", "sessionId", "op", field).any { payload.str(it) != command.str(it) }) return false
    val result = receipt.optJSONObject("result") ?: return false
    return receipt.str("state") == "completed" && result.opt("ok") == true
        || receipt.str("state") == "failed" && result.opt("ok") == false && result.str("code") != "uncertain"
}

fun PendingMessage.forRetry(nextId: () -> String) = copy(id = if (uncertain) id else nextId(), status = "pending", error = "")
