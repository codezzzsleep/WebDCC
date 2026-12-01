package com.webdcc.android

import com.webdcc.todo.directHash
import org.json.JSONObject

/** Provider DTO changes and server changes invalidate the capability cache. */
fun AppState.modelCatalogKey(agent: String, providerId: String?): String {
    val source = if (providerId == null) agents.find { it.id == agent }?.raw else providers.find { it.id == providerId }?.raw
    return directHash(address + "\n" + agent + "\n" + providerId.orEmpty() + "\n" + source?.toString().orEmpty())
}

/** The observed public turn is fixed before dispatch; an offline replay cannot target its successor. */
fun stopRequest(state: AppState, at: Long = System.currentTimeMillis()): JSONObject? {
    val id = state.sessionId.takeIf { it.isNotBlank() } ?: return null
    val turn = reduceTurns(state.thread).lastOrNull {
        it.state in setOf("running", "waiting") || (it.state == "starting" && (it.live.isNotEmpty() || it.steps.isNotEmpty()))
    }?.id?.takeIf { it.isNotBlank() } ?: return null
    return obj("op" to "interrupt", "sessionId" to id, "expectedTurnId" to turn, "createdAt" to at)
}
