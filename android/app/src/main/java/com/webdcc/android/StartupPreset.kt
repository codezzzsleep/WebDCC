package com.webdcc.android

/** A personal build can authenticate once, then use the normal encrypted cookie vault. */
class StartupPreset private constructor(val launchUrl: String, val origin: String, val sessionId: String, val id: String) {
    fun shouldBind(appliedId: String?, savedOrigin: String, hasCookie: Boolean) =
        appliedId != id || (savedOrigin == origin && !hasCookie)
    override fun toString() = "StartupPreset(origin=$origin, sessionId=$sessionId, credentials=<redacted>)"
    companion object {
        fun parse(url: String, sessionId: String, id: String): StartupPreset? = runCatching {
            if (url.isBlank() || sessionId.isBlank() || id.isBlank()) return null
            require(sessionId.matches(Regex("[A-Za-z0-9_-]+")))
            val link = LaunchLink.fromText(url)
            StartupPreset(link.launchUrl(), link.origin(), sessionId, id)
        }.getOrNull()
    }
}

data class StartupDestination(val origin: String, val sessionId: String, val explicit: Boolean = false)
fun startupTheme(stored: String?, darkDefault: Boolean) = ThemeMode.parse(stored ?: if (darkDefault) "dark" else null)

fun presetLoginError(error: Exception): String = when {
    error is SessionAuth.AuthException && error.httpStatus in setOf(401, 403) -> "服务器拒绝了预置凭据（HTTP ${error.httpStatus}）。可重试，或在更换服务器中更新连接。"
    error is SessionAuth.AuthException && error.retryable -> "暂时无法连接预置服务器，恢复网络后会自动重试。"
    else -> "预置登录暂未完成。连接信息已保留，请重试或检查电脑端服务。"
}

fun presetRetryDelay(attempt: Int) = when (attempt.coerceAtLeast(0)) { 0 -> 2000L; 1 -> 5000L; 2 -> 10000L; 3 -> 20000L; else -> 30000L }
