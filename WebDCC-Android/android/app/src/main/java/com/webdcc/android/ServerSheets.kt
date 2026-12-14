package com.webdcc.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable fun ServerSwitcher(s: AppState, vm: MobileViewModel, open: () -> Unit) {
    val profiles by vm.serverProfiles.collectAsStateWithLifecycle()
    Row(Modifier.fillMaxWidth().heightIn(min = 40.dp).clickable(enabled = !s.binding && !s.switchingServer, onClick = open).padding(horizontal = 20.dp, vertical = 6.dp)
        .semantics { contentDescription = "切换服务器" }, verticalAlignment = Alignment.CenterVertically) {
        Glyph(Icons.Outlined.Dns, null, Muted, 17); Spacer(Modifier.width(9.dp))
        Text(if (s.switchingServer) "正在切换服务器…" else vm.serverName(), fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        Text("${profiles.size} 台", fontSize = 11.sp, color = Muted); Spacer(Modifier.width(7.dp)); Glyph(Icons.Outlined.ExpandMore, null, Muted, 18)
    }
}

@Composable fun ColumnScope.ServersSheet(s: AppState, vm: MobileViewModel, close: () -> Unit) {
    val profiles by vm.serverProfiles.collectAsStateWithLifecycle()
    var menu by remember { mutableStateOf("") }
    var rename by remember { mutableStateOf<ServerProfile?>(null) }
    var name by remember { mutableStateOf("") }
    var remove by remember { mutableStateOf<ServerProfile?>(null) }
    LaunchedEffect(Unit) { vm.refreshServers() }
    SheetTitle("服务器", "分别保存连接，切换时保留各自的项目与输入。")
    LazyColumn(Modifier.weight(1f, fill = false).heightIn(min = 100.dp)) {
        items(profiles, key = { it.origin }) { server ->
            Row(Modifier.fillMaxWidth().padding(start = 22.dp, end = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f).clickable(enabled = !s.binding && !s.switchingServer) { vm.switchServer(server.origin); close() }.padding(vertical = 15.dp), verticalAlignment = Alignment.CenterVertically) {
                    Glyph(Icons.Outlined.Dns, null, Muted, 20); Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(server.name, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(server.origin, fontSize = 12.sp, color = Muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(if (server.needsLogin) "需要更新连接" else if (server.origin == s.address) when (s.connection) { "online" -> "当前使用 · 已连接"; "offline" -> "当前使用 · 实时更新正在恢复"; else -> "当前使用" } else "已保存连接", fontSize = 11.sp, color = if (server.needsLogin) Amber else Muted)
                    }
                    if (server.origin == s.address) Glyph(Icons.Outlined.Check, null, Blue, 20)
                }
                Box {
                    IconButton(enabled = !s.binding && !s.switchingServer, onClick = { menu = server.origin }) { Glyph(Icons.Outlined.MoreVert, "服务器选项：${server.name}") }
                    DropdownMenu(menu == server.origin, { menu = "" }) {
                        DropdownMenuItem(text = { Text("重命名") }, onClick = { menu = ""; rename = server; name = server.name })
                        DropdownMenuItem(text = { Text("更新连接链接") }, onClick = { menu = ""; close(); vm.showConnection() })
                        DropdownMenuItem(text = { Text("移除绑定") }, onClick = { menu = ""; remove = server })
                    }
                }
            }
        }
    }
    HorizontalDivider(color = Line)
    TextButton(enabled = !s.binding && !s.switchingServer, onClick = { close(); vm.showConnection() }, modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 10.dp).heightIn(min = 48.dp)) {
        Glyph(Icons.Outlined.Add, null, Ink, 19); Spacer(Modifier.width(9.dp)); Text("添加服务器")
    }
    rename?.let { target -> AlertDialog(onDismissRequest = { rename = null }, title = { Text("服务器名称") }, text = {
        OutlinedTextField(name, { if (it.length <= 60) name = it }, singleLine = true, label = { Text("名称") })
    }, confirmButton = { TextButton(enabled = name.isNotBlank(), onClick = { vm.renameServer(target.origin, name); rename = null }) { Text("保存") } }, dismissButton = { TextButton(onClick = { rename = null }) { Text("取消") } }) }
    remove?.let { target -> AlertDialog(onDismissRequest = { remove = null }, title = { Text("移除 ${target.name} 的绑定？") }, text = {
        Text("只移除手机保存的登录连接，服务器上的内容不会删除。本机草稿、待办和排序仍保留，重新添加同一地址后可继续查看。")
    }, confirmButton = { TextButton(onClick = { vm.removeServer(target.origin); remove = null; close() }) { Text("移除绑定") } }, dismissButton = { TextButton(onClick = { remove = null }) { Text("保留") } }) }
}
