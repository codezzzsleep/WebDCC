package com.webdcc.android

import org.json.JSONArray
import org.json.JSONObject

/** Same origin used by MobileApi; the vault deliberately retains the saved URL for cookie AAD. */
fun notificationOrigin(savedAddress: String): String = runCatching { LaunchLink.saved(savedAddress).origin() }.getOrDefault("")

/** Durable session event cursor. UI history loading never feeds this reducer. */
data class TaskAlert(val sessionId: String, val seq: Long, val kind: String, val turnId: String = "") {
    val waiting get() = kind == "approval" || kind == "question"
}

class AlertWatch(val id: String, var title: String, var status: String, var after: Long = 0) {
    val pending = linkedMapOf<String, Event>()
    var notifiedThrough = 0L
    var shownKind = ""
    var terminal: TaskAlert? = null
    var needsPendingSnapshot = false
    var dirty = true

    fun merge(events: List<Event>) {
        events.sortedBy { it.seq }.forEach { event ->
            if (event.sessionId != id || event.seq <= after) return@forEach
            when (event.kind) {
                "turn.started" -> { terminal = null; pending.clear(); status = "running" }
                "approval.request" -> { pending["approval:" + event.data.str("approvalId")] = event; status = "waiting" }
                "approval.resolved" -> pending.remove("approval:" + event.data.str("approvalId"))
                "question" -> {
                    val key = "question:" + event.data.str("questionId")
                    if (event.data.str("status") in setOf("answered", "skipped")) pending.remove(key)
                    else { pending[key] = event; status = "waiting" }
                }
                "turn.completed" -> {
                    pending.clear()
                    val state = event.data.str("status")
                    terminal = when (state) {
                        "completed" -> TaskAlert(id, event.seq, "completed", event.turnId)
                        "failed" -> TaskAlert(id, event.seq, "failed", event.turnId)
                        else -> null // An intentional interruption is not a completion alert.
                    }
                    status = if (state == "failed") "error" else "idle"
                }
            }
            after = event.seq
        }
    }

    /** Reconstruct only unresolved requests, without replaying historical completions. */
    fun seedPending(events: List<Event>) {
        pendingRequests(ThreadData(events = events)).filter { it.sessionId == id }.forEach {
            pending[(if (it.kind == "question") "question:" + it.data.str("questionId") else "approval:" + it.data.str("approvalId"))] = it
        }
    }

    fun replacePending(events: List<Event>) { pending.clear(); seedPending(events) }

    fun nextAlert(): TaskAlert? = pending.values.maxByOrNull { it.seq }?.let {
        TaskAlert(id, it.seq, if (it.kind == "question") "question" else "approval", it.turnId)
    }?.takeIf { it.seq > notifiedThrough } ?: terminal?.takeIf { it.seq > notifiedThrough }

    fun consume(alert: TaskAlert) { notifiedThrough = maxOf(notifiedThrough, alert.seq); terminal = null }
    val active get() = status in setOf("running", "waiting") || pending.isNotEmpty()
    fun json() = obj("id" to id, "title" to title, "status" to status, "after" to after, "notifiedThrough" to notifiedThrough,
        "shownKind" to shownKind, "pending" to JSONArray(pending.values.map { it.json() }), "needsPendingSnapshot" to needsPendingSnapshot)

    companion object {
        fun parse(o: JSONObject) = AlertWatch(o.str("id"), o.str("title"), o.str("status"), o.optLong("after")).apply {
            notifiedThrough = o.optLong("notifiedThrough"); shownKind = o.str("shownKind")
            needsPendingSnapshot = o.optBoolean("needsPendingSnapshot")
            seedPending(o.items("pending").map { Event.parse(it) })
        }
    }
}
