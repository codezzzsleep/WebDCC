package com.webdcc.android

import org.json.JSONArray
import org.json.JSONObject

/** Local presentation only: never sends ordering commands to the server. */
data class ConversationOrder(val manual: Boolean = false, val ids: List<String> = emptyList()) {
    fun sorted(tasks: Collection<Task>): List<Task> {
        if (!manual) return tasks.sortedWith(compareByDescending<Task> { it.pinned }
            .thenByDescending { it.raw.str("lastUsedAt", it.updatedAt) }.thenByDescending { it.id })
        val ranks = ids.withIndex().associate { it.value to it.index }
        return tasks.sortedWith(compareByDescending<Task> { it.pinned }
            .thenBy { ranks[it.id] ?: Int.MAX_VALUE }
            // Newly discovered conversations append in creation order, unaffected by replies.
            .thenBy { it.raw.str("createdAt", it.id) }.thenBy { it.id })
    }

    fun withMode(value: Boolean, tasks: Collection<Task>) = copy(manual = value,
        ids = if (value && ids.isEmpty()) sorted(tasks).map { it.id } else ids)

    /** Only replace visible slots: search/status filters never reorder hidden conversations. */
    fun reordered(tasks: Collection<Task>, visibleIds: List<String>): ConversationOrder {
        val full = sorted(tasks).map { it.id }
        val byId = tasks.associateBy { it.id }
        val visible = visibleIds.distinct().filter { it in byId }
            .sortedByDescending { byId.getValue(it).pinned }
        val changed = visible.toSet()
        val iterator = visible.iterator()
        return ConversationOrder(true, full.map { if (it in changed) iterator.next() else it })
    }

    fun json() = obj("manual" to manual, "ids" to JSONArray(ids))

    companion object {
        fun parse(value: JSONObject) = ConversationOrder(value.optBoolean("manual"),
            value.optJSONArray("ids")?.let { a -> (0 until a.length()).mapNotNull { a.opt(it) as? String }
                .filter { it.isNotBlank() }.distinct() }.orEmpty())
        // Server isolation is provided by LocalStore. JSON encoding avoids ambiguous project IDs.
        fun scope(projectId: String, archived: Boolean) = JSONArray(listOf(projectId, archived)).toString()
        fun readMap(value: JSONObject?): Map<String, ConversationOrder> = value?.keys()?.asSequence()
            ?.mapNotNull { key -> value.optJSONObject(key)?.let { key to parse(it) } }?.toMap().orEmpty()
        fun writeMap(value: Map<String, ConversationOrder>) = JSONObject().also { json ->
            value.forEach { (key, order) -> json.put(key, order.json()) }
        }
    }
}
