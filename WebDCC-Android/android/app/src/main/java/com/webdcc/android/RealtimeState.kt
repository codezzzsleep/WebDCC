package com.webdcc.android

import org.json.JSONObject

fun ThreadData.approvalPending(e: Event) = e.seq == 0L || e.seq > approvalSnapshotSeq || e.data.str("approvalId") in approvalIds
fun ThreadData.withPendingApprovals(snapshot: PendingApprovalSnapshot): ThreadData =
    if (snapshot.throughSeq < approvalSnapshotSeq) this else copy(interactions = snapshot.events, approvalSnapshotSeq = snapshot.throughSeq, approvalIds = snapshot.events.map { it.data.str("approvalId") }.toSet())

fun ThreadData.withSnapshot(items: List<Event>): ThreadData {
    val persisted = events.map { it.identity }.toSet()
    val ended = events.filter { it.kind == "turn.completed" }.map { it.turnId }.toSet()
    return copy(hot = items.filter { it.identity !in persisted && it.turnId !in ended }.associateBy { it.identity })
}
fun ThreadData.withStreamUpdate(frame: JSONObject): ThreadData {
    val payload = frame.optJSONObject("data") ?: return this
    val key = frame.str("itemKey")
    val candidates = hot.values.filter { it.key == key }
    val turn = if (frame.has("turnId")) frame.str("turnId") else payload.str("turnId", candidates.singleOrNull()?.turnId.orEmpty())
    if (key.isBlank() || events.any { it.turnId == turn && (it.key == key || it.kind == "turn.completed") }) return this
    val old = candidates.find { it.turnId == turn }
    if (old?.observationLost == true && !payload.optBoolean("started")) return this
    val item = if (payload.optBoolean("started")) Event(frame.str("sessionId"), 0, turn, key, payload.str("kind"), payload.optJSONObject("data") ?: JSONObject()) else old?.copy(data = payload)
    return if (item == null) this else copy(hot = hot + (item.identity to item))
}
fun ThreadData.withStreamDelta(frame: JSONObject): ThreadData {
    val candidates = hot.values.filter { it.key == frame.str("itemKey") }
    val item = if (frame.has("turnId")) candidates.find { it.turnId == frame.str("turnId") } else candidates.singleOrNull()
    if (item == null || item.observationLost) return this
    val field = when (frame.str("field")) { "output" -> "outputTail"; "text" -> "text"; else -> return this }
    return copy(hot = hot + (item.identity to item.copy(data = item.data.copyJson().put(field, item.data.str(field) + frame.str("append")))))
}
