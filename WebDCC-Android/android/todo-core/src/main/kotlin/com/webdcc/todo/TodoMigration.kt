package com.webdcc.todo

data class LegacyTodos(val storageHash: String, val snapshot: TodoSnapshot)

/** Import each old file exactly once; never combine identities from different servers/projects. */
object TodoMigration {
    fun merge(current: TodoSnapshot, entries: List<LegacyTodos>): TodoSnapshot {
        var result = current
        for ((hash, old) in entries.sortedBy { it.storageHash }) {
            require(hash.matches(Regex("[a-f0-9]{64}")))
            if (hash in result.legacyImports) continue
            fun ref(ref: ConversationRef?) = ref?.copy(legacyScopeHash = ref.legacyScopeHash ?: hash)
            fun context(id: String, oldContext: TodoContext?) = oldContext ?: TodoContext(legacyScopeHash = hash, legacyId = id)
            fun imported(d: TodoDraft) = d.copy(id = "$hash:${d.id}", source = ref(d.source), planningConversation = ref(d.planningConversation), context = if (d.requestId != null) context(d.id, d.context) else d.context)
            val drafts = old.allDrafts.map(::imported)
            val all = result.allDrafts + drafts
            result = result.copy(
                boards = result.boards + old.boards.map { it.copy(id = "$hash:${it.id}", source = ref(it.source), planningConversation = ref(it.planningConversation), context = context(it.id, it.context)) },
                draft = all.firstOrNull(), pendingDrafts = all.drop(1), legacyImports = result.legacyImports + hash,
            )
        }
        require(result.boards.size <= TodoRules.MAX_BOARDS && result.pendingDrafts.size <= TodoRules.MAX_BOARDS) { "旧待办总量超过存储上限，原文件已保留，尚未覆盖" }
        TodoCodec.encodeSnapshot(result) // Validate the complete atomic import before touching storage.
        return result
    }
}
