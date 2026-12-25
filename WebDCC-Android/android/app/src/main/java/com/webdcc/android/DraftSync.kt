package com.webdcc.android

import com.webdcc.todo.directHash
import org.json.JSONArray
import org.json.JSONObject

fun Draft.inputParts(): JSONObject? {
    val original = contentParts ?: return null
    if (original.items("parts").filter { it.str("type") == "text" }.joinToString("") { it.str("text") } == text) return original.copyJson()
    val references = original.items("parts").filter { it.str("type") != "text" }
    return original.copyJson().put("parts", JSONArray(listOf(obj("type" to "text", "text" to text)) + references))
}
fun Draft.inputFileIds(): List<String> = inputParts()?.items("parts")?.mapNotNull { it.str("fileId").takeIf { id -> id.isNotBlank() } } ?: attachments.filter { it.isImage }.map { it.fileId }
fun Draft.signature() = directHash(obj("text" to text, "fileIds" to JSONArray(inputFileIds()), "contentParts" to inputParts()).toString())

/** Null retains both independent edits for a visible user decision. */
fun mergeRemoteDraft(local: Draft?, remote: Draft): Draft? {
    if (local?.revision != null && remote.revision != null && remote.revision < local.revision) return local
    if (local == null || local.signature() == local.serverBase || local.signature() == remote.signature()) return remote
    val emptyRemote = remote.text.isEmpty() && remote.attachments.isEmpty() && remote.contentParts == null
    return if (local.revision == remote.revision || remote.signature() == local.serverBase || local.revision == null && emptyRemote) local.copy(revision = remote.revision, serverBase = remote.signature()) else null
}
fun workspaceReference(path: String): String = JSONObject.quote(path)
