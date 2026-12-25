package com.webdcc.android

import android.annotation.SuppressLint
import android.webkit.*
import android.widget.FrameLayout
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.URI

private const val DIAGRAM_ORIGIN = "https://webdcc-diagram.invalid"
/** The renderer can read only these bundled files; it has no native bridge, cookie or network access. */
fun diagramAssetPath(url: String): String? = runCatching {
    val uri = URI(url)
    if (uri.scheme != "https" || uri.host != "webdcc-diagram.invalid" || uri.port != -1 || uri.userInfo != null || uri.query != null || uri.fragment != null) return null
    when (uri.rawPath) { "/index.html" -> "diagram/index.html"; "/diagram.js" -> "diagram/diagram.js"; else -> null }
}.getOrNull()

@Composable fun DiagramBlock(source: String, kind: String) {
    var open by remember { mutableStateOf(false) }
    OutlinedCard(Modifier.fillMaxWidth()) { Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
        Text(if (kind == "svg") "SVG 图形" else "Mermaid 图形", style = MaterialTheme.typography.titleSmall)
        Text(source.take(180), color = Muted, fontFamily = Mono, maxLines = 3)
        OutlinedButton(onClick = { open = true }) { Text("打开图形预览") }
    } }
    if (open) DiagramDialog(source, kind) { open = false }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable private fun DiagramDialog(source: String, kind: String, close: () -> Unit) {
    val context = LocalContext.current
    val dark = MaterialTheme.colorScheme.background.red < .5f
    var code by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var current by remember { mutableStateOf<WebView?>(null) }
    DisposableEffect(Unit) { onDispose { runCatching { current?.apply { stopLoading(); destroy() } }; current = null } }
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) { Column {
            Row(Modifier.fillMaxWidth().padding(10.dp)) { TextButton(onClick = close) { Text("返回") }; Text(if (kind == "svg") "SVG 图形" else "Mermaid 图形", Modifier.weight(1f).padding(top = 12.dp)); TextButton(onClick = { code = !code }) { Text(if (code) "预览" else "源码") } }
            if (code || error.isNotBlank()) Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(18.dp)) { if (error.isNotBlank()) Text(error, color = Muted); CodeBlock(source, kind) }
            else AndroidView(modifier = Modifier.fillMaxWidth().weight(1f), factory = { viewContext ->
                try {
                    if (WebView.getCurrentWebViewPackage() == null) throw IllegalStateException()
                    WebView(viewContext).apply {
                        current = this
                        settings.javaScriptEnabled = true; settings.domStorageEnabled = false
                        settings.allowFileAccess = false; settings.allowContentAccess = false
                        settings.blockNetworkLoads = true; settings.javaScriptCanOpenWindowsAutomatically = false
                        settings.setSupportMultipleWindows(false); settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                        webChromeClient = object : WebChromeClient() { override fun onPermissionRequest(request: PermissionRequest) { request.deny() } }
                        webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                                val path = diagramAssetPath(request.url.toString())
                                return if (path != null) WebResourceResponse(if (path.endsWith(".js")) "application/javascript" else "text/html", "UTF-8", context.assets.open(path))
                                else WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                            }
                            override fun onPageFinished(view: WebView, url: String) { if (url == "$DIAGRAM_ORIGIN/index.html") view.evaluateJavascript("(function(){if(typeof window.renderDiagram!==\"function\")return false;window.renderDiagram(${JSONObject.quote(kind)},${JSONObject.quote(source.take(64001))},$dark);return true;})()") { result -> if(result != "true") error = "图形组件未能启动，可更新系统 WebView 后重试，或查看源码。" } }
                            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { runCatching { view.destroy() }; current = null; error = "图形排版进程已结束，请查看源码或重新打开。"; return true }
                            override fun onReceivedError(view: WebView, request: WebResourceRequest, e: WebResourceError) { if (request.isForMainFrame) error = "离线图形组件暂不可用，请查看源码。" }
                        }
                        loadUrl("$DIAGRAM_ORIGIN/index.html")
                    }
                } catch (_: Exception) { error = "系统图形预览组件不可用，请查看源码。"; FrameLayout(viewContext) }
            }, onRelease = { view -> if(view is WebView) { if(current === view) current = null; runCatching { view.stopLoading(); view.destroy() } } })
        } }
    }
}
