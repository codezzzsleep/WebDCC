package com.webdcc.android

import org.json.JSONArray
import org.json.JSONObject

data class ServerProfile(val origin: String, val name: String, val expiresAt: Long) {
    val needsLogin get() = expiresAt <= System.currentTimeMillis()
}

/** Only ciphertext is serialized. Preserve the exact old address: it is the cookie's GCM AAD. */
data class ServerRecord(val origin: String, val address: String, val name: String, val cookie: String, val iv: String, val expires: Long, val addedAt: Long) {
    override fun toString() = "ServerRecord(origin=$origin, credentials=[encrypted])"
    fun publicProfile() = ServerProfile(origin, name, expires)
    fun json() = obj("origin" to origin, "address" to address, "name" to name, "cookie" to cookie, "iv" to iv, "expires" to expires, "addedAt" to addedAt)
}

data class ServerBook(val active: String = "", val records: List<ServerRecord> = emptyList()) {
    fun selected() = records.find { it.origin == active }
    fun select(origin: String): ServerBook { require(records.any { it.origin == origin }) { "这台服务器尚未绑定" }; return copy(active = origin) }
    fun put(record: ServerRecord): ServerBook {
        require(records.size < 32 || records.any { it.origin == record.origin }) { "最多保存 32 台服务器" }
        val old = records.find { it.origin == record.origin }
        val next = record.copy(name = old?.name ?: record.name, addedAt = old?.addedAt ?: record.addedAt)
        return copy(active = record.origin, records = if (old == null) records + next else records.map { if (it.origin == next.origin) next else it })
    }
    fun rename(origin: String, name: String): ServerBook {
        require(name.trim().length in 1..60) { "服务器名称需为 1–60 字" }
        require(records.any { it.origin == origin }) { "服务器已移除" }
        return copy(records = records.map { if (it.origin == origin) it.copy(name = name.trim()) else it })
    }
    fun remove(origin: String): ServerBook {
        val next = records.filterNot { it.origin == origin }
        return copy(active = if (active == origin) next.firstOrNull()?.origin.orEmpty() else active, records = next)
    }
    fun json(): String = obj("version" to 1, "active" to active, "servers" to JSONArray(records.map { it.json() })).toString()
    companion object {
        fun parse(text: String): ServerBook {
            require(text.toByteArray().size <= 1024 * 1024) { "服务器配置过大，原文件已保留" }
            val o = JSONObject(text); require(o.optInt("version") == 1) { "服务器配置版本暂不支持" }
            val records = o.items("servers").map { r ->
                val address = r.getString("address"); val origin = LaunchLink.saved(address).origin()
                require(origin == r.str("origin")) { "服务器配置身份无法核对" }
                ServerRecord(origin, address, r.str("name").ifBlank { defaultServerName(origin) }, r.getString("cookie"), r.getString("iv"), r.getLong("expires"), r.optLong("addedAt"))
            }
            require(records.size <= 32 && records.map { it.origin }.distinct().size == records.size) { "服务器配置重复或过多" }
            val active = o.str("active")
            require(active.isEmpty() && records.isEmpty() || records.any { it.origin == active }) { "当前服务器配置无法核对" }
            return ServerBook(active, records)
        }
        fun migrate(address: String, cookie: String, iv: String, expires: Long): ServerBook {
            if (address.isBlank()) return ServerBook()
            val origin = LaunchLink.saved(address).origin()
            return ServerBook(origin, listOf(ServerRecord(origin, address, defaultServerName(origin), cookie, iv, expires, 0)))
        }
    }
}
fun defaultServerName(origin: String): String = runCatching { java.net.URI(origin).let { it.host + if (it.port >= 0) ":${it.port}" else "" } }.getOrDefault("服务器")
fun projectChoices(projects: List<Project>, archived: Boolean, query: String) = projects.filter { it.archived == archived && (query.isBlank() || it.name.contains(query, true) || it.path.contains(query, true)) }
