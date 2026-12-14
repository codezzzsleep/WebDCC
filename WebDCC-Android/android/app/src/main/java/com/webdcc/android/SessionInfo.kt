package com.webdcc.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable fun SessionUsageLine(s: AppState, vm: MobileViewModel, open: () -> Unit) {
    var label by remember(s.address, s.sessionId, s.task?.model, s.task?.providerId) { mutableStateOf("上下文用量未知") }
    LaunchedEffect(s.address, s.sessionId, s.task?.lastSeq, s.task?.model, s.task?.providerId) {
        try {
            val usage = vm.resourceRequest(s.address, "/api/sessions/${urlPart(s.sessionId)}/usage")
            val c = usage.optJSONObject("context")
            label = when {
                c == null || c.str("state") != "sampled" || c.isNull("usedTokens") -> "上下文用量未知"
                c.isNull("capacityTokens") -> "上下文 ${c.optLong("usedTokens")} tokens · 容量未知"
                else -> "上下文 ${c.optLong("usedTokens")} / ${c.optLong("capacityTokens")} tokens"
            }
        } catch (e: Exception) { if (e is CancellationException) throw e; label = "上下文用量未知" }
    }
    TextButton(onClick = open, contentPadding = PaddingValues(horizontal = 8.dp), modifier = Modifier.heightIn(min = 30.dp)) { Text(label, fontSize = 10.sp, color = Muted) }
}
@Composable fun SessionInfoSheet(s: AppState, vm: MobileViewModel) {
    var resources by remember { mutableStateOf<JSONObject?>(null) }; var usage by remember { mutableStateOf<JSONObject?>(null) }
    var native by remember { mutableStateOf<JSONObject?>(null) }; var error by remember { mutableStateOf("") }; var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope(); val base = "/api/sessions/${urlPart(s.sessionId)}"
    LaunchedEffect(s.address, s.sessionId) {
        busy = true
        try { usage = vm.resourceRequest(s.address, "$base/usage"); resources = vm.resourceRequest(s.address, "$base/resources") }
        catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } finally { busy = false }
    }
    Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SheetTitle("上下文与资源", "${agentLabel(s.task?.agent.orEmpty())} · ${s.task?.model.orEmpty().ifBlank { "模型默认" }}")
        if (busy) BusyLine("正在读取资源")
        if (error.isNotBlank()) ErrorStrip(error)
        usage?.let { u ->
            val c = u.optJSONObject("context")
            Text(if (c == null || c.str("state") != "sampled") "上下文尚无有效原生样本" else "上下文：${if (c.isNull("usedTokens")) "未知" else c.optLong("usedTokens")} / ${if (c.isNull("capacityTokens")) "容量未知" else c.optLong("capacityTokens")} tokens")
            Text("累计用量：${if (u.isNull("totalTokens")) "未知" else u.optLong("totalTokens")}${if (u.optBoolean("partial")) " · 部分统计" else ""}", color = Muted, fontSize = 12.sp)
        }
        resources?.let { r ->
            for ((key, title) in listOf("inputs" to "输入文件与引用", "outputs" to "输出文件", "skills" to "Skill 记录", "memory" to "Memory 记录", "mcp" to "MCP 调用记录")) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                val entries = r.items(key)
                if (entries.isEmpty()) Text("暂无记录", color = Muted, fontSize = 12.sp)
                entries.take(100).forEach { entry ->
                    Text(entry.str("name"), fontSize = 13.sp)
                    Text(listOf(entry.str("path", entry.str("reference")), entry.str("source"), entry.str("status")).filter { it.isNotBlank() }.joinToString(" · "), fontSize = 11.sp, color = Muted)
                }
            }
        }
        Text("已记录的调用和当前可用目录分别展示；存在目录项不表示模型本轮使用过。", fontSize = 12.sp, color = Muted)
        OutlinedButton(enabled = !busy, onClick = { scope.launch {
            busy = true; error = ""
            try { native = vm.resourceRequest(s.address, "$base/resources/native") } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } finally { busy = false }
        } }) { Text("查询当前原生目录") }
        native?.let { n -> for (key in listOf("skills", "mcp")) n.optJSONObject(key)?.let { catalog ->
            Text("${if (key == "skills") "Skill" else "MCP"} · ${catalog.optInt("total")} 项${if (catalog.optBoolean("complete")) "" else " · 部分目录"}")
            catalog.items("entries").forEach { Text(it.str("name") + it.str("path").let { path -> if (path.isBlank()) "" else "\n$path" }, fontSize = 12.sp) }
        } }
    }
}
@Composable fun DraftConflictSheet(s: AppState, vm: MobileViewModel, close: () -> Unit) {
    val remote = s.draftConflicts[s.draftKey]
    Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 24.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        SheetTitle("核对草稿", "手机和网页都发生了修改，两个版本均保留。")
        Text("手机草稿"); RichText(s.draft.text.ifBlank { "（空正文）" })
        Text("网页草稿"); RichText(remote?.text.orEmpty().ifBlank { "（空正文）" })
        Button(onClick = { vm.resolveDraftConflict(true); close() }, enabled = remote != null, modifier = Modifier.fillMaxWidth()) { Text("合并两份草稿") }
        OutlinedButton(onClick = { vm.resolveDraftConflict(false); close() }, enabled = remote != null, modifier = Modifier.fillMaxWidth()) { Text("用手机草稿覆盖网页") }
    }
}
