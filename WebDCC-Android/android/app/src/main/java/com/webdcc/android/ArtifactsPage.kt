package com.webdcc.android

import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.File

@Composable fun ArtifactsPage(s: AppState, vm: MobileViewModel) {
    var entries by remember { mutableStateOf(emptyList<JSONObject>()) }; var cursor by remember { mutableStateOf("") }
    var query by rememberSaveable { mutableStateOf(s.artifactPath) }; var selected by remember { mutableStateOf<JSONObject?>(null) }
    var refresh by remember { mutableIntStateOf(0) }; var error by remember { mutableStateOf("") }; var busy by remember { mutableStateOf(false) }
    val requests = remember { java.util.concurrent.atomic.AtomicInteger() }; val scope = rememberCoroutineScope()
    BackHandler(enabled = selected != null) { selected = null }
    val base = "/api/sessions/${urlPart(s.sessionId)}"
    suspend fun load(next: String = "") {
        val request = requests.incrementAndGet(); busy = true; error = ""
        try {
            val result = vm.resourceRequest(s.address, "$base/artifacts?limit=30&q=${urlPart(query)}" + if (next.isBlank()) "" else "&cursor=${urlPart(next)}")
            if (request != requests.get()) return
            if (result.str("sessionId") != s.sessionId) throw ApiError("成果来源不匹配。")
            entries = ((if (next.isBlank()) emptyList() else entries) + result.items("entries")).distinctBy { it.str("id") }; cursor = result.str("next")
            if (s.artifactPath.isNotBlank() && selected == null) selected = entries.find { it.str("path") == s.artifactPath }
        } catch (e: Exception) { if (e is CancellationException) throw e; if (request == requests.get()) error = if ((e as? ApiError)?.code == "http-404") "这台服务器尚未提供成果目录，请更新服务器。" else e.message.orEmpty() }
        finally { if (request == requests.get()) busy = false }
    }
    LaunchedEffect(s.address, s.sessionId, query, refresh) { requests.incrementAndGet(); delay(250); load() }
    Column(Modifier.fillMaxSize()) {
        MobileBar(selected?.str("name") ?: "会话成果", back = { if (selected == null) vm.back() else selected = null }) { RoundButton(Icons.Outlined.Refresh, "刷新成果", { refresh++ }) }
        val current = selected
        if (current == null) {
            OutlinedTextField(query, { query = it }, placeholder = { Text("搜索成果名称或路径") }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp))
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (error.isNotBlank()) item { ErrorStrip(error); TextButton(onClick = { refresh++ }) { Text("重新加载") } }
                items(entries, key = { it.str("id") }) { item -> OutlinedCard(onClick = { selected = item }, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(item.str("name"), fontWeight = FontWeight.SemiBold)
                        Text(if (item.str("kind") == "form") "交互表单 · 记录可保存" else item.str("path"), color = Muted, fontSize = 12.sp)
                    }
                } }
                if (busy) item { BusyLine("正在读取成果") } else if (entries.isEmpty() && error.isBlank()) item { Text("这段对话还没有交付成果", color = Muted) }
                if (cursor.isNotBlank()) item { TextButton(onClick = { scope.launch { load(cursor) } }, enabled = !busy) { Text("加载更多") } }
            }
        } else key(s.address, s.sessionId, current.str("id"), refresh) { if (current.str("kind") == "form") ArtifactFormView(s, vm, current) else ArtifactFileView(s, vm, current) }
    }
}

@Composable private fun ArtifactFileView(s: AppState, vm: MobileViewModel, entry: JSONObject) {
    val scope = rememberCoroutineScope()
    var observation by remember { mutableStateOf<JSONObject?>(null) }; var error by remember { mutableStateOf("") }; var busy by remember { mutableStateOf(false) }
    var previewUrl by remember { mutableStateOf("") }; var source by remember { mutableStateOf<String?>(null) }
    var revision by remember { mutableIntStateOf(0) }; var changedVersion by remember { mutableStateOf(false) }
    val path = entry.str("path"); val base = "/api/sessions/${urlPart(s.sessionId)}"
    val raw = "/api/workspaces/${urlPart(observation?.str("workspaceId") ?: s.task?.workspaceId.orEmpty())}/raw?path=${urlPart(path)}"
    val extension = path.substringAfterLast('.', "").lowercase()
    val download = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri -> if (uri != null) scope.launch {
        busy = true; error = ""
        try { vm.saveResource(s.address, raw, uri) } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } finally { busy = false }
    } }
    LaunchedEffect(s.address, s.sessionId, path, revision) {
        busy = true; if (!changedVersion) error = ""; previewUrl = ""; observation = null
        try {
            val result = vm.resourceRequest(s.address, "$base/artifact-file?seq=${entry.optLong("seq")}&path=${urlPart(path)}")
            if (result.str("sessionId") != s.sessionId || result.str("path") != path || result.optLong("seq") != entry.optLong("seq") || result.str("workspaceId") != s.task?.workspaceId) throw ApiError("成果身份不匹配，请重新打开。")
            observation = result
            if (result.str("status") == "available" && extension in setOf("html", "htm")) {
                val preview = vm.resourceRequest(s.address, "/api/workspaces/${urlPart(result.str("workspaceId"))}/preview", "POST", obj("path" to path, "external" to false))
                previewUrl = s.address + preview.str("url")
            }
        } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } finally { busy = false }
    }
    val file = observation?.optJSONObject("file"); val available = observation?.str("status") == "available"
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(path, color = Muted, fontSize = 12.sp)
            Text(when { busy -> "正在核对当前文件…"; available -> "当前工作区文件可读取"; else -> observation?.str("reason").orEmpty().ifBlank { "尚未确认文件可读取" } }, fontSize = 12.sp, color = if (available) Muted else Amber)
            if (error.isNotBlank()) ErrorStrip(error)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(enabled = !busy, onClick = { revision++ }) { Text("重新核对") }
                TextButton(enabled = available && !busy, onClick = { download.launch(entry.str("name")) }) { Text("下载") }
                TextButton(enabled = !busy, onClick = { scope.launch {
                    try { val page = vm.resourceRequest(s.address, "$base/events?before=${entry.optLong("seq") + 1}&limit=1")
                        val event = page.items("events").singleOrNull()?.takeIf { it.optLong("seq") == entry.optLong("seq") } ?: throw ApiError("原消息尚未找到，请重新加载。")
                        source = event.optJSONObject("data")?.str("text").orEmpty()
                    } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() }
                } }) { Text("来源") }
            }
            if (!file?.str("version").isNullOrBlank()) Button(enabled = !busy, onClick = { scope.launch {
                busy = true
                try { val response = vm.resourceRequest(s.address, "$base/artifact-file/continue", "POST", obj("seq" to entry.optLong("seq"), "path" to path, "version" to file!!.str("version")))
                    vm.handoffArtifact("来源服务器：${s.address}\n${response.str("text")}")
                } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty(); if ((e as? ApiError)?.code == "http-409") { changedVersion = true; observation = null; revision++ } } finally { busy = false }
            } }, modifier = Modifier.fillMaxWidth()) { Text(if (changedVersion) "确认当前版本并继续修改" else "继续修改 · 放入草稿") }
        }
        when {
            previewUrl.isNotBlank() -> IsolatedArtifactWebView(previewUrl, Modifier.fillMaxWidth().weight(1f))
            available && extension == "pdf" -> NativeArtifactPdf(s.address, raw, vm, Modifier.weight(1f))
            available && extension in setOf("png", "jpg", "jpeg", "gif", "webp") -> AsyncImage(vm.resourceImage(s.address, raw), "成果图片", modifier = Modifier.fillMaxWidth().weight(1f))
            available && file != null -> Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(18.dp)) {
                if (file.str("content").isNotEmpty()) { if (extension in setOf("md", "markdown")) RichText(file.str("content")) else if(extension in setOf("svg", "mmd", "mermaid")) DiagramBlock(file.str("content"), if(extension=="svg") "svg" else "mermaid") else CodeBlock(file.str("content"), extension) } else Text(file.str("readOnlyReason", "请下载原件查看"), color = Muted)
            }
            busy -> BusyLine("正在打开成果")
        }
    }
    source?.let { text -> AlertDialog(onDismissRequest = { source = null }, title = { Text("来源消息") }, text = { Column(Modifier.heightIn(max = 500.dp).verticalScroll(rememberScrollState())) { RichText(text) } }, confirmButton = { TextButton(onClick = { source = null }) { Text("关闭") } }) }
}

@Composable private fun NativeArtifactPdf(origin: String, raw: String, vm: MobileViewModel, modifier: Modifier) {
    var file by remember { mutableStateOf<File?>(null) }; var page by remember { mutableIntStateOf(0) }; var count by remember { mutableIntStateOf(0) }
    var bitmap by remember { mutableStateOf<Bitmap?>(null) }; var error by remember { mutableStateOf("") }
    LaunchedEffect(origin, raw) { try { file = vm.downloadResource(origin, raw) } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } }
    DisposableEffect(Unit) { onDispose { file?.delete() } }
    LaunchedEffect(file, page) {
        val current = file ?: return@LaunchedEffect
        try { val result = withContext(Dispatchers.IO) { PdfRenderer(ParcelFileDescriptor.open(current, ParcelFileDescriptor.MODE_READ_ONLY)).use { renderer -> renderer.openPage(page).use { pdf ->
            val scale = minOf(1200f / pdf.width.coerceAtLeast(1), 1600f / pdf.height.coerceAtLeast(1))
            val image = Bitmap.createBitmap((pdf.width * scale).toInt().coerceAtLeast(1), (pdf.height * scale).toInt().coerceAtLeast(1), Bitmap.Config.ARGB_8888)
            image.eraseColor(android.graphics.Color.WHITE); pdf.render(image, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY); image to renderer.pageCount
        } } }; bitmap = result.first; count = result.second
        } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() }
    }
    Column(modifier.fillMaxWidth()) {
        Row { TextButton(enabled = page > 0, onClick = { page-- }) { Text("上一页") }; Text("${page + 1} / $count", modifier = Modifier.padding(top = 12.dp)); TextButton(enabled = page + 1 < count, onClick = { page++ }) { Text("下一页") } }
        if (error.isNotBlank()) ErrorStrip(error)
        bitmap?.let { Image(it.asImageBitmap(), "PDF 第 ${page + 1} 页", Modifier.fillMaxWidth().weight(1f)) }
        if (bitmap == null && error.isBlank()) BusyLine("正在打开 PDF")
    }
}
