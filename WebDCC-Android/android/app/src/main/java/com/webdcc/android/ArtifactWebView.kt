package com.webdcc.android

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.widget.FrameLayout
import android.view.ViewGroup
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import android.webkit.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import java.io.ByteArrayInputStream
import java.net.URI
import java.net.URLDecoder

fun previewRequestAllowed(entry: String, target: String): Boolean = try {
    val a = URI(entry); val b = URI(target)
    fun port(u: URI) = if (u.port >= 0) u.port else if (u.scheme == "https") 443 else 80
    val prefix = a.path.split('/').let { if (it.size < 4 || it[1] != "workspace-preview") "" else "/workspace-preview/${it[2]}/" }
    var path = b.rawPath.orEmpty()
    repeat(3) { path = URLDecoder.decode(path.replace("+", "%2B"), "UTF-8") }
    prefix.isNotEmpty() && b.scheme in setOf("http", "https") && a.scheme == b.scheme && a.host == b.host && port(a) == port(b) && b.userInfo == null && path.startsWith(prefix) && '\\' !in path && path.split('/').none { it == ".." || it == "." }
} catch (_: Exception) { false }

/** The only embedded HTML surface: a grant-scoped artifact with no native bridge or auth cookies. */
@SuppressLint("SetJavaScriptEnabled")
@Composable fun IsolatedArtifactWebView(url: String, modifier: Modifier) {
    val context = LocalContext.current
    var current by remember { mutableStateOf<WebView?>(null) }
    var error by remember(url) { mutableStateOf(if (runCatching { WebView.getCurrentWebViewPackage() }.getOrNull() == null) "此设备没有可用的系统 Web 预览组件，可启用或更新 Android System WebView 后重试。" else "") }
    DisposableEffect(url) { onDispose { runCatching { current?.apply { stopLoading(); destroy() } }; current = null } }
    if (error.isNotBlank()) {
        Column(modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(error)
            OutlinedButton(onClick = { try { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: Exception) { error = "当前设备没有可用的浏览器，请下载原件或在电脑上打开。" } }) { Text("在浏览器打开预览") }
        }
        return
    }
    AndroidView(modifier = modifier, factory = { viewContext ->
        try { WebView(viewContext).apply {
            current = this
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = false
            settings.allowFileAccess = false; settings.allowContentAccess = false
            settings.allowFileAccessFromFileURLs = false; settings.allowUniversalAccessFromFileURLs = false
            settings.javaScriptCanOpenWindowsAutomatically = false; settings.setSupportMultipleWindows(false)
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            CookieManager.getInstance().setAcceptCookie(false)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
            webChromeClient = object : WebChromeClient() { override fun onPermissionRequest(request: PermissionRequest) { request.deny() } }
            webViewClient = object : WebViewClient() {
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    (view.parent as? ViewGroup)?.removeView(view)
                    view.destroy(); if (current === view) current = null
                    error = "预览进程已停止，请刷新成果后重试。"
                    return true
                }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, detail: WebResourceError) { if (request.isForMainFrame) error = "预览页面打开失败，请检查连接后刷新成果。" }
                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) { if (request.isForMainFrame && response.statusCode >= 400) error = "预览返回 HTTP ${response.statusCode}，请刷新成果后重试。" }
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = !previewRequestAllowed(url, request.url.toString())
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = if (previewRequestAllowed(url, request.url.toString())) null else WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))
            }
            setDownloadListener { _, _, _, _, _ -> }
            loadUrl(url)
        } } catch (_: Exception) { runCatching { current?.destroy() }; current = null; error = "系统 Web 预览组件无法启动，可更新组件或在浏览器打开。"; FrameLayout(viewContext) }
    })
}
