package com.webdcc.todo

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

enum class DirectProtocol(val label: String) { OPENAI("OpenAI 兼容"), ANTHROPIC("Anthropic 兼容") }
enum class DirectAuth { DEFAULT, BEARER, API_KEY, NONE }
enum class OutputLimitField { MAX_TOKENS, MAX_COMPLETION_TOKENS }
enum class AnthropicThinking { DEFAULT, ADAPTIVE, BUDGET }

/** Never include this object in the app's plain conversation cache or saved UI state. */
data class DirectModelConfig(
    val protocol: DirectProtocol = DirectProtocol.OPENAI,
    val baseUrl: String = "",
    val apiKey: String = "",
    val model: String = "",
    val auth: DirectAuth = DirectAuth.DEFAULT,
    val maxTokens: Int? = null,
    val outputLimitField: OutputLimitField = OutputLimitField.MAX_TOKENS,
    val effort: String = "",
    val thinking: AnthropicThinking = AnthropicThinking.DEFAULT,
    val thinkingBudget: Int? = null,
    val anthropicVersion: String = "2023-06-01",
) {
    override fun toString() = "DirectModelConfig(protocol=$protocol, model=$model, apiKey=[redacted])"
    fun endpoint(): String {
        val value = baseUrl.trim().trimEnd('/')
        val uri = runCatching { URI(value) }.getOrNull()
        require(uri != null && uri.scheme in setOf("http", "https") && !uri.host.isNullOrBlank()) { "接口地址请填写完整 HTTP 或 HTTPS 地址" }
        require(uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null) { "接口地址不要包含账号、查询参数或密钥，请将密钥填在 API Key 中" }
        val suffix = if (protocol == DirectProtocol.OPENAI) "/chat/completions" else "/messages"
        val other = if (protocol == DirectProtocol.OPENAI) "/messages" else "/chat/completions"
        require(!value.endsWith(other) && !value.endsWith("/responses")) { "接口路径与所选格式不同，请检查接口格式和地址" }
        return when {
            value.endsWith(suffix) -> value
            value.endsWith("/v1") -> value + suffix
            else -> "$value/v1$suffix"
        }
    }
    fun validate() {
        endpoint()
        require((auth == DirectAuth.NONE || apiKey.isNotBlank()) && apiKey.length <= 8_192 && apiKey.none { it == '\n' || it == '\r' }) { "请填写有效的 API Key" }
        require(model.isNotBlank() && model.length <= 256 && model.none { it.isISOControl() }) { "请填写模型名称" }
        require(maxTokens == null || maxTokens in 1..131_072) { "最大输出 Token 请输入 1–131072，或留空" }
        require(effort.length <= 80 && effort.none { it.isISOControl() }) { "思考强度格式不正确" }
        require(anthropicVersion.matches(Regex("\\d{4}-\\d{2}-\\d{2}"))) { "Anthropic 版本请使用 YYYY-MM-DD" }
        if (protocol == DirectProtocol.ANTHROPIC && thinking == AnthropicThinking.BUDGET) {
            require(thinkingBudget != null && thinkingBudget >= 1_024 && thinkingBudget < (maxTokens ?: 8_192)) { "思考预算至少 1024，且必须小于最大输出 Token（留空时为 8192）" }
        }
    }
    fun json(): JSONObject = JSONObject().put("protocol", protocol.name).put("baseUrl", baseUrl).put("apiKey", apiKey).put("model", model)
        .put("auth", auth.name).put("maxTokens", maxTokens ?: JSONObject.NULL).put("outputLimitField", outputLimitField.name)
        .put("effort", effort).put("thinking", thinking.name).put("thinkingBudget", thinkingBudget ?: JSONObject.NULL).put("anthropicVersion", anthropicVersion)
    companion object {
        fun parse(o: JSONObject) = DirectModelConfig(
            protocol = DirectProtocol.valueOf(o.optString("protocol", "OPENAI")), baseUrl = o.optString("baseUrl"), apiKey = o.optString("apiKey"), model = o.optString("model"),
            auth = DirectAuth.valueOf(o.optString("auth", "DEFAULT")), maxTokens = if (o.isNull("maxTokens")) null else o.getInt("maxTokens"),
            outputLimitField = OutputLimitField.valueOf(o.optString("outputLimitField", "MAX_TOKENS")), effort = o.optString("effort"),
            thinking = AnthropicThinking.valueOf(o.optString("thinking", "DEFAULT")), thinkingBudget = if (o.isNull("thinkingBudget")) null else o.getInt("thinkingBudget"),
            anthropicVersion = o.optString("anthropicVersion", "2023-06-01"),
        )
    }
}

data class TodoModelSettings(val useWebDcc: Boolean = true, val custom: DirectModelConfig = DirectModelConfig()) {
    fun json() = JSONObject().put("useWebDcc", useWebDcc).put("custom", custom.json())
    companion object { fun parse(o: JSONObject) = TodoModelSettings(o.getBoolean("useWebDcc"), DirectModelConfig.parse(o.getJSONObject("custom"))) }
}

object DirectApiProtocol {
    const val MAX_HTTP_BYTES = 512 * 1024
    fun headers(config: DirectModelConfig): Map<String, String> {
        val mode = if (config.auth == DirectAuth.DEFAULT) if (config.protocol == DirectProtocol.OPENAI) DirectAuth.BEARER else DirectAuth.API_KEY else config.auth
        return buildMap {
            put("Accept", "application/json")
            if (mode == DirectAuth.BEARER) put("Authorization", "Bearer ${config.apiKey}") else if (mode == DirectAuth.API_KEY) put("x-api-key", config.apiKey)
            if (config.protocol == DirectProtocol.ANTHROPIC) put("anthropic-version", config.anthropicVersion)
        }
    }
    fun body(config: DirectModelConfig, prompt: String): String {
        config.validate()
        val o = JSONObject().put("model", config.model.trim()).put("stream", false)
            .put("messages", JSONArray().put(JSONObject().put("role", "user").put("content", prompt)))
        if (config.protocol == DirectProtocol.OPENAI) {
            config.maxTokens?.let { o.put(if (config.outputLimitField == OutputLimitField.MAX_TOKENS) "max_tokens" else "max_completion_tokens", it) }
            if (config.effort.isNotBlank()) o.put("reasoning_effort", config.effort.trim())
        } else {
            o.put("max_tokens", config.maxTokens ?: 8_192)
            when (config.thinking) {
                AnthropicThinking.DEFAULT -> Unit
                AnthropicThinking.ADAPTIVE -> o.put("thinking", JSONObject().put("type", "adaptive"))
                AnthropicThinking.BUDGET -> o.put("thinking", JSONObject().put("type", "enabled").put("budget_tokens", config.thinkingBudget))
            }
            if (config.effort.isNotBlank()) o.put("output_config", JSONObject().put("effort", config.effort.trim()))
        }
        return o.toString()
    }
    fun safeMessage(config: DirectModelConfig, text: String): String = text
        .let { if (config.apiKey.isNotEmpty()) it.replace(config.apiKey, "[密钥已隐藏]") else it }
        .replace(Regex("(?i)Bearer\\s+[^\\s\"']+"), "Bearer [已隐藏]")
        .filter { !it.isISOControl() || it == '\n' }.take(500)

    fun result(config: DirectModelConfig, response: PlanningHttpReply): String {
        require(response.body.toByteArray(Charsets.UTF_8).size <= MAX_HTTP_BYTES) { "接口回复超过读取上限，原话已保留，请减少任务数量后重新整理" }
        val parsed = runCatching { TodoCodec.guardJson(response.body); JSONObject(response.body) }.getOrNull()
        if (response.status !in 200..299) {
            val detail = parsed?.optJSONObject("error")?.optString("message")?.takeIf(String::isNotBlank)
                ?: (parsed?.opt("error") as? String)?.takeIf(String::isNotBlank)
                ?: parsed?.optString("message")?.takeIf(String::isNotBlank)
            val hint = when (response.status) {
                401, 403 -> "请检查 API Key 和模型使用权限"
                404 -> "请检查接口地址和模型名称"
                429 -> "接口限流或额度不足，请稍后重试"
                else -> "接口未能完成整理"
            }
            throw IllegalArgumentException("${config.protocol.label} HTTP ${response.status}：${safeMessage(config, detail ?: hint)}")
        }
        require(parsed != null) { "接口没有返回有效 JSON，请检查地址是否为模型 API" }
        val text: String
        if (config.protocol == DirectProtocol.OPENAI) {
            val choice = parsed.optJSONArray("choices")?.optJSONObject(0)
            require(choice != null) { "接口回复缺少 choices，请确认选择了 OpenAI Chat Completions 格式" }
            require(choice.optString("finish_reason") != "length") { "模型输出达到上限，请调高输出 Token 或减少任务后重新整理" }
            val message = choice.optJSONObject("message") ?: throw IllegalArgumentException("模型没有返回消息内容")
            require(message.optString("refusal").isBlank()) { "模型拒绝了这次整理，请调整原话后再试" }
            text = when (val content = message.opt("content")) {
                is String -> content
                is JSONArray -> (0 until content.length()).mapNotNull { content.optJSONObject(it)?.takeIf { block -> block.optString("type") == "text" }?.optString("text") }.joinToString("\n")
                else -> ""
            }
        } else {
            require(parsed.optString("stop_reason") != "max_tokens") { "模型输出达到上限，请调高输出 Token 或减少任务后重新整理" }
            val content = parsed.optJSONArray("content") ?: throw IllegalArgumentException("接口回复缺少 content，请确认选择了 Anthropic Messages 格式")
            text = (0 until content.length()).mapNotNull { content.optJSONObject(it)?.takeIf { block -> block.optString("type") == "text" }?.optString("text") }.joinToString("\n")
        }
        require(text.isNotBlank()) { "模型没有返回可用文字，原话已保留，请检查模型或接口格式" }
        TodoCodec.parseAiReply(text)
        return text
    }
}
