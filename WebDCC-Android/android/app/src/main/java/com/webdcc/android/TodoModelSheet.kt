package com.webdcc.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.webdcc.todo.*
import kotlinx.coroutines.launch

data class TodoModelSummary(val useWebDcc: Boolean = true, val model: String = "", val detail: String = "", val error: Boolean = false)

/** Secret fields deliberately use remember, never rememberSaveable / Android saved-state bundles. */
@OptIn(ExperimentalLayoutApi::class)
@Composable fun ColumnScope.TodoModelSheet(s: AppState, vm: MobileViewModel, close: () -> Unit, open: (String) -> Unit) {
    var settings by remember { mutableStateOf(TodoModelSettings()) }
    var loaded by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var advanced by remember { mutableStateOf(false) }
    var showKey by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(Unit) {
        try { settings = vm.readTodoModelSettings() } catch (e: Exception) { error = e.message.orEmpty() }
        loaded = true
    }
    fun change(value: DirectModelConfig) { settings = settings.copy(custom = value); error = "" }
    fun save(after: () -> Unit) {
        saving = true; error = ""
        scope.launch {
            try { vm.saveTodoModelSettings(settings); after() }
            catch (e: Exception) { error = e.message ?: "模型设置保存失败，请重试" }
            finally { saving = false }
        }
    }
    SheetTitle("待办模型", "选择待办整理使用的模型来源")
    Column(Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth().clickable(enabled = loaded && !saving) { settings = settings.copy(useWebDcc = true) }, verticalAlignment = Alignment.CenterVertically) {
            RadioButton(selected = settings.useWebDcc, enabled = loaded && !saving, onClick = { settings = settings.copy(useWebDcc = true) })
            Column { Text("使用 WebDCC 模型"); Text("${s.selection.model.ifBlank { agentLabel(s.selection.agent) }} · 思考 ${effortLabel(s.selection.effort)}", style = MaterialTheme.typography.bodySmall, color = Muted) }
        }
        Row(Modifier.fillMaxWidth().clickable(enabled = loaded && !saving) { settings = settings.copy(useWebDcc = false) }, verticalAlignment = Alignment.CenterVertically) {
            RadioButton(selected = !settings.useWebDcc, enabled = loaded && !saving, onClick = { settings = settings.copy(useWebDcc = false) })
            Column { Text("使用自定义接口"); Text("手机直接连接你的模型服务", style = MaterialTheme.typography.bodySmall, color = Muted) }
        }
        if (settings.useWebDcc) {
            Text("待办独立保存在手机上，整理无需选择工作区。", style = MaterialTheme.typography.bodySmall, color = Muted)
            OutlinedButton(enabled = loaded && !saving, onClick = { save { if (s.address.isBlank()) { close(); vm.showConnection() } else open("servers") } }, modifier = Modifier.fillMaxWidth()) {
                Text(if (s.address.isBlank()) "连接整理服务器" else "整理服务器：${vm.serverName()}")
            }
            OutlinedButton(enabled = loaded && !saving, onClick = { save { open("model") } }, modifier = Modifier.fillMaxWidth()) { Text("选择 WebDCC 模型与思考") }
        } else {
            val config = settings.custom
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                DirectProtocol.entries.forEach { protocol -> FilterChip(selected = config.protocol == protocol, enabled = !saving,
                    onClick = { change(config.copy(protocol = protocol)) }, label = { Text(protocol.label) }) }
            }
            Text(if (config.protocol == DirectProtocol.OPENAI) "使用 Chat Completions 格式" else "使用 Messages 格式", style = MaterialTheme.typography.bodySmall, color = Muted)
            OutlinedTextField(config.baseUrl, { change(config.copy(baseUrl = it)) }, label = { Text("接口地址") }, placeholder = { Text(if (config.protocol == DirectProtocol.OPENAI) "https://api.example.com/v1" else "https://api.example.com") },
                supportingText = { Text("可填 Base URL 或完整接口路径") }, singleLine = true, enabled = !saving, modifier = Modifier.fillMaxWidth(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
            CompositionLocalProvider(LocalSaveableStateRegistry provides null) {
                OutlinedTextField(config.apiKey, { change(config.copy(apiKey = it)) }, label = { Text("API Key") }, singleLine = true, enabled = !saving, modifier = Modifier.fillMaxWidth(),
                    visualTransformation = if (showKey) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    trailingIcon = { TextButton(onClick = { showKey = !showKey }) { Text(if (showKey) "隐藏" else "显示") } })
            }
            OutlinedTextField(config.model, { change(config.copy(model = it)) }, label = { Text("模型名称") }, placeholder = { Text("填写服务商提供的完整模型 ID") }, singleLine = true, enabled = !saving, modifier = Modifier.fillMaxWidth())
            Text("API Key 加密保存在这台手机上。设置只用于待办整理。", style = MaterialTheme.typography.bodySmall, color = Muted)
            TextButton(onClick = { advanced = !advanced }) { Text(if (advanced) "收起高级参数" else "高级参数：思考与输出") }
            if (advanced) {
                OutlinedTextField(config.effort, { change(config.copy(effort = it)) }, label = { Text("思考强度（可选）") }, placeholder = { Text("例如 high；不设置请留空") },
                    supportingText = { Text(if (config.protocol == DirectProtocol.OPENAI) "按原值发送 reasoning_effort" else "按原值发送 output_config.effort；需模型支持") }, singleLine = true, enabled = !saving, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(config.maxTokens?.toString().orEmpty(), { value -> if (value.length <= 6 && value.all { it in '0'..'9' }) change(config.copy(maxTokens = value.toIntOrNull())) },
                    label = { Text("最大输出 Token（可选）") }, placeholder = { Text(if (config.protocol == DirectProtocol.OPENAI) "留空使用接口默认" else "留空为 8192") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), enabled = !saving, modifier = Modifier.fillMaxWidth())
                if (config.protocol == DirectProtocol.OPENAI) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutputLimitField.entries.forEach { field -> FilterChip(selected = field == config.outputLimitField, onClick = { change(config.copy(outputLimitField = field)) },
                        label = { Text(if (field == OutputLimitField.MAX_TOKENS) "max_tokens" else "max_completion_tokens", style = MaterialTheme.typography.labelSmall) }) }
                }
                if (config.protocol == DirectProtocol.ANTHROPIC) {
                    Text("Anthropic 思考模式", style = MaterialTheme.typography.labelLarge)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { AnthropicThinking.entries.forEach { mode ->
                        FilterChip(selected = mode == config.thinking, onClick = { change(config.copy(thinking = mode)) }, label = { Text(when (mode) { AnthropicThinking.DEFAULT -> "模型默认"; AnthropicThinking.ADAPTIVE -> "自适应"; AnthropicThinking.BUDGET -> "指定预算" }) })
                    } }
                    if (config.thinking == AnthropicThinking.BUDGET) OutlinedTextField(config.thinkingBudget?.toString().orEmpty(), { value -> if (value.length <= 6 && value.all { it in '0'..'9' }) change(config.copy(thinkingBudget = value.toIntOrNull())) },
                        label = { Text("思考预算 Token") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(config.anthropicVersion, { change(config.copy(anthropicVersion = it)) }, label = { Text("Anthropic API 版本") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                }
                Text("未知或不支持的思考参数请留空，避免接口拒绝请求。", style = MaterialTheme.typography.bodySmall, color = Muted)
                Text("鉴权方式", style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) { DirectAuth.entries.forEach { auth ->
                    FilterChip(selected = auth == config.auth, onClick = { change(config.copy(auth = auth)) }, label = { Text(when (auth) { DirectAuth.DEFAULT -> "协议默认"; DirectAuth.BEARER -> "Bearer"; DirectAuth.API_KEY -> "x-api-key"; DirectAuth.NONE -> "无需鉴权" }, style = MaterialTheme.typography.labelSmall) })
                } }
            }
        }
        if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
        Spacer(Modifier.height(8.dp))
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedButton(onClick = close, enabled = !saving, modifier = Modifier.weight(1f)) { Text("取消") }
        Button(onClick = { save(close) }, enabled = loaded && !saving, modifier = Modifier.weight(1f)) { Text(if (saving) "正在保存…" else "保存模型设置") }
    }
}
