package com.webdcc.android

import org.json.JSONObject

/** Match the WebDCC skill's declarative form contract; invalid blocks remain readable code. */
fun artifactFormTitle(source: String): String? = runCatching {
    if (source.length > 64000) return null
    val form = JSONObject(source)
    if (form.str("type") != "form") return null
    if (form.opt("title") !is String) return null
    val title = form.str("title"); if (title.isBlank() || title.length > 160) return null
    if (form.has("description") && (form.opt("description") !is String || form.str("description").isBlank() || form.str("description").length > 12000)) return null
    val fields = form.optJSONArray("fields") ?: return null
    if (fields.length() !in 1..40) return null
    val ids = hashSetOf<String>()
    for (i in 0 until fields.length()) {
        val f = fields.optJSONObject(i) ?: return null
        if (f.opt("id") !is String || f.opt("label") !is String || f.opt("type") !is String) return null
        val id = f.str("id"); val label = f.str("label"); val type = f.str("type")
        if (!id.matches(Regex("[a-zA-Z][a-zA-Z0-9_-]{0,63}")) || !ids.add(id) || label.isBlank() || label.length > 4000) return null
        if (f.has("required") && f.opt("required") !is Boolean) return null
        if (type !in setOf("text", "textarea", "number", "select", "checkbox")) return null
        if (type == "select") {
            val options = f.optJSONArray("options") ?: return null
            if (options.length() !in 2..50) return null
            val seen = hashSetOf<String>()
            for (j in 0 until options.length()) { val v = options.opt(j) as? String ?: return null; if (v.isBlank() || v.length > 300 || !seen.add(v)) return null }
        }
    }
    title
}.getOrNull()
