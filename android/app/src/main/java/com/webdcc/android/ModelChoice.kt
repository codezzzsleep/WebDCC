package com.webdcc.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@OptIn(ExperimentalLayoutApi::class)
@Composable fun ColumnScope.CombinedModelSheet(s: AppState, vm: MobileViewModel, close: () -> Unit, open: (String) -> Unit) {
    val newTask = s.configuresSelection
    val agent = if (newTask) s.selection.agent else s.task?.agent.orEmpty()
    val providerId = if (newTask) s.selection.providerId else s.task?.providerId?.ifBlank { null }
    val model = if (newTask) s.selection.model else s.task?.model.orEmpty()
    val effort = if (newTask) s.selection.effort else s.task?.effort.orEmpty()
    val choices = s.currentReasoningChoices()
    val providers = s.providers.filter { it.supports(agent) && (newTask || it.id == providerId) }
    val native = s.agents.find { it.id == agent }?.models.orEmpty()
    val busy = "model" in s.busyActions || "effort:${s.sessionId}" in s.busyActions || s.creating
    var query by rememberSaveable { mutableStateOf("") }
    var custom by rememberSaveable { mutableStateOf("") }
    var editing by rememberSaveable { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var metadataError by remember { mutableStateOf("") }
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val count = providers.sumOf { it.models.size } + if (newTask || providerId == null) native.size else 0
    fun choose(provider: String?, id: String) {
        focus.clearFocus(); keyboard?.hide()
        if (provider != providerId || id != model) { vm.clearError(); vm.selectModel(provider, id) }
    }
    LaunchedEffect(agent, providerId, s.modelCatalogKey(agent, providerId)) {
        loading = true; metadataError = ""
        try { vm.refreshModelCatalog(agent, providerId); if (agent == "dsh") vm.refreshReasoningMetadata() }
        catch (e: Exception) { metadataError = e.message.orEmpty() }
        finally { loading = false }
    }
    Row(Modifier.fillMaxWidth().padding(start = 24.dp, end = 16.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("模型与思考", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
        if (newTask) TextButton(onClick = { open("agentForModel") }, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text(agentLabel(agent), fontSize = 13.sp); Glyph(Icons.Outlined.ExpandMore, null, Muted, 16) }
        else Text(agentLabel(agent), color = Muted, fontSize = 12.sp)
    }
    if (count > 8) OutlinedTextField(query, { query = it }, placeholder = { Text("搜索模型") }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp).semantics { contentDescription = "搜索模型" }, shape = RoundedCornerShape(12.dp))
    LazyColumn(Modifier.weight(1f, fill = false), contentPadding = PaddingValues(bottom = 8.dp)) {
        providers.forEach { provider ->
            val models = provider.modelsFor(agent).filter { query.isBlank() || it.contains(query, true) || provider.modelLabel(it).contains(query, true) }
            if (models.isNotEmpty()) item("group:${provider.id}") { Text(provider.name, color = Muted, fontSize = 11.sp, modifier = Modifier.padding(start = 24.dp, top = 10.dp, bottom = 5.dp)) }
            items(models, key = { "${provider.id}:$it" }) { id ->
                ModelOption(provider.modelLabel(id), if (provider.modelLabel(id) != id) id else "", providerId == provider.id && model == id, !busy) { choose(provider.id, id) }
            }
        }
        if (newTask || providerId == null) {
            val models = native.filter { query.isBlank() || it.str("id").contains(query, true) || it.str("label").contains(query, true) }
            if (models.isNotEmpty()) item("native-label") { Text("${agentLabel(agent)} 本机配置", color = Muted, fontSize = 11.sp, modifier = Modifier.padding(start = 24.dp, top = 10.dp, bottom = 5.dp)) }
            items(models, key = { "native:${it.str("id")}" }) { row ->
                ModelOption(row.str("label", row.str("id")), if (row.str("label") != row.str("id")) row.str("id") else "", providerId == null && model == row.str("id"), !busy) { choose(null, row.str("id")) }
            }
        }
        item("custom") { TextButton(onClick = { custom = model; editing = true }, enabled = !busy, modifier = Modifier.padding(horizontal = 16.dp).heightIn(min = 48.dp)) { Glyph(Icons.Outlined.Edit, null, Muted, 16); Spacer(Modifier.width(7.dp)); Text("填写模型 ID", fontSize = 12.sp) } }
        if (count == 0) item("empty") { Text("没有返回模型列表，可填写电脑支持的模型 ID。", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 24.dp, vertical = 12.dp)) }
    }
    if (!ime) {
        HorizontalDivider(color = Line)
        Column(Modifier.fillMaxWidth().padding(start = 24.dp, end = 24.dp, top = 13.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("思考强度", fontSize = 14.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                Text(if (busy) "正在应用…" else effortLabel(effort), color = Muted, fontSize = 12.sp)
            }
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 8.dp))
            if (choices.values.isEmpty() && !loading) Text(metadataError.ifBlank { "这个模型没有提供可调节的思考等级。" }, color = Muted, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                choices.values.forEach { value ->
                    FilterChip(selected = value == effort, onClick = { if (value != effort) { vm.clearError(); vm.selectEffort(value) } }, enabled = !busy && !loading,
                        label = { Text(effortLabel(value), fontSize = 12.sp) }, modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = "选择思考强度 ${effortLabel(value)} $value" })
                }
            }
            Text("当前模型：${model.ifBlank { "本机默认" }}", fontSize = 11.sp, lineHeight = 16.sp, color = Muted, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 3.dp))
        }
    }
    ErrorStrip(s.actionError, vm::clearError)
    Button(onClick = { if (ime) { focus.clearFocus(); keyboard?.hide() } else close() }, enabled = !busy, modifier = Modifier.fillMaxWidth().padding(start = 24.dp, end = 24.dp, top = 12.dp).heightIn(min = 48.dp), shape = RoundedCornerShape(14.dp)) { Text(if (ime) "收起键盘" else "完成") }
    if (editing) AlertDialog(onDismissRequest = { editing = false }, title = { Text("模型 ID") }, text = { OutlinedTextField(custom, { custom = it }, singleLine = true, label = { Text("电脑支持的完整模型 ID") }, modifier = Modifier.fillMaxWidth()) }, confirmButton = { TextButton(onClick = { choose(providerId, custom.trim()); editing = false }, enabled = custom.isNotBlank()) { Text("选择") } }, dismissButton = { TextButton(onClick = { editing = false }) { Text("取消") } })
}

@Composable private fun ModelOption(title: String, subtitle: String, selected: Boolean, enabled: Boolean, click: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(if (selected) Soft else Paper).clickable(enabled = enabled, onClick = click).padding(horizontal = 24.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, fontSize = 14.sp, fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal, color = if (enabled) Ink else Muted)
            if (subtitle.isNotBlank()) Text(subtitle, fontSize = 11.sp, lineHeight = 16.sp, color = Muted)
        }
        Spacer(Modifier.width(12.dp)); Glyph(if (selected) Icons.Outlined.CheckCircle else Icons.Outlined.RadioButtonUnchecked, null, if (selected) Blue else Muted, 20)
    }
}

@Composable fun ComposerPermissionButton(mode: String, enabled: Boolean = true, click: () -> Unit) {
    val full = mode.removePrefix(":") in setOf("danger-full-access", "bypassPermissions")
    OutlinedButton(onClick = click, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = "权限：${modeLabel(mode)}" }, shape = RoundedCornerShape(12.dp), border = BorderStroke(1.dp, if (full) Amber else Line), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 5.dp)) {
        Glyph(if (mode.removePrefix(":") in setOf("read-only", "plan")) Icons.Outlined.Lock else Icons.Outlined.Shield, null, if (full) Amber else Muted, 15)
        Spacer(Modifier.width(5.dp))
        Column(horizontalAlignment = Alignment.Start) {
            Text("权限", color = Muted, fontSize = 10.sp, lineHeight = 13.sp)
            Text(compactModeLabel(mode), color = if (full) Amber else Ink, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 1)
        }
        Spacer(Modifier.width(2.dp)); Glyph(Icons.Outlined.ExpandMore, null, Muted, 12)
    }
}
