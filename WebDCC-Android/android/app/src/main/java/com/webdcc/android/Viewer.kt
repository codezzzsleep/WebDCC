package com.webdcc.android

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.*
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable fun ViewerScreen(s: AppState, vm: MobileViewModel) {
    val v = s.viewer ?: return
    val wrap by vm.reviewWrap.collectAsStateWithLifecycle()
    val font by vm.reviewFont.collectAsStateWithLifecycle()
    val clipboard = LocalClipboardManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val focus = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val list = rememberLazyListState()
    val horizontal = rememberScrollState()
    val editorStates = rememberSaveableStateHolder()
    var panel by rememberSaveable { mutableStateOf<String?>(null) }
    var editorJson by rememberSaveable { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    var hit by rememberSaveable { mutableIntStateOf(0) }
    val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val review = if (v.diffMode) v else s.viewerTrail.lastOrNull { it.diffMode && it.reviewScope == v.reviewScope }
    val changes = review?.changes.orEmpty()
    val selected = review?.selected ?: 0
    val notes = s.reviewNotes.filter { it.scope == v.reviewScope && it.sessionId == s.sessionId }
    val lines = remember(v.content, v.diffMode) { if (v.diffMode) diffLines(v.content) else v.content.lines().mapIndexed { i, text -> CodeLine(text, "", (i + 1).toString(), ' ') } }
    val rows = remember(lines, v.diffMode) { displayCodeLines(lines, v.diffMode) }
    val hits = remember(rows, query) { if (query.isBlank()) emptyList() else rows.indices.filter { rows[it].code.contains(query, true) } }
    val hunkRows = remember(rows) { rows.indices.filter { rows[it].line.kind == '@' && !rows[it].continuation } }
    val width = LocalConfiguration.current.screenWidthDp
    val fontScale = LocalDensity.current.fontScale
    val codeWidth = remember(rows, font, fontScale, width) { maxOf(width.toFloat(), minOf(16000f, (rows.maxOfOrNull { it.code.length } ?: 0) * font * fontScale + 80f)).dp }
    fun openPanel(name: String) { focus.clearFocus(); keyboard?.hide(); panel = name }
    fun edit(note: ReviewNote) { panel = null; focus.clearFocus(); keyboard?.hide(); editorJson = note.json().toString() }
    fun newNote(line: CodeLine? = null) = ReviewNote(sessionId = s.sessionId, scope = v.reviewScope, path = v.path,
        line = line?.number.orEmpty(), side = line?.side ?: "new", excerpt = line?.let { if (v.diffMode) it.code else it.text }?.take(320).orEmpty())
    LaunchedEffect(query, hits) { hit = 0; if (hits.isNotEmpty()) list.scrollToItem(hits.first()) }
    BackHandler(enabled = searching && panel == null && editorJson == null) { searching = false; query = ""; focus.clearFocus(); keyboard?.hide() }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 62.dp).padding(start = 4.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            RoundButton(Icons.AutoMirrored.Outlined.ArrowBack, "返回", vm::back)
            Column(Modifier.weight(1f).then(if (changes.isNotEmpty()) Modifier.clickable(role = Role.Button) { openPanel("files") }.semantics { contentDescription = "选择审阅文件" } else Modifier).padding(horizontal = 8.dp, vertical = 8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(v.path.substringAfterLast('/').ifBlank { "改动审阅" }, fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    if (changes.isNotEmpty()) { Spacer(Modifier.width(4.dp)); Glyph(Icons.Outlined.ExpandMore, null, Muted, 17) }
                }
                Text(if (v.diffMode) "改动审阅 · ${selected + 1} / ${changes.size} 个文件" else if (review != null) "当前源文件 · 点文件名切换" else v.path.substringBeforeLast('/', ""), color = Muted, fontSize = 11.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Box {
                RoundButton(Icons.Outlined.MoreHoriz, "审阅更多选项", { menu = true })
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, containerColor = Paper) {
                    DropdownMenuItem(text = { Text("查找代码") }, leadingIcon = { Glyph(Icons.Outlined.Search) }, onClick = { menu = false; searching = true })
                    DropdownMenuItem(text = { Text("显示设置") }, leadingIcon = { Glyph(Icons.Outlined.FormatSize) }, onClick = { menu = false; openPanel("display") })
                    DropdownMenuItem(text = { Text("复制" + if (v.diffMode) "差异" else "文件内容") }, leadingIcon = { Glyph(Icons.Outlined.ContentCopy) }, enabled = !v.loading && v.content.isNotEmpty(), onClick = { menu = false; clipboard.setText(AnnotatedString(v.content)) })
                    if (v.diffMode) DropdownMenuItem(text = { Text("查看源文件") }, leadingIcon = { Glyph(Icons.Outlined.Code) }, enabled = changes.getOrNull(selected)?.kind !in setOf("delete", "deleted"), onClick = { menu = false; vm.showFile(v.path) })
                    else if (review != null) DropdownMenuItem(text = { Text("返回差异") }, leadingIcon = { Glyph(Icons.Outlined.Difference) }, onClick = { menu = false; vm.back() })
                    if (hunkRows.size > 1) DropdownMenuItem(text = { Text("跳到下一处修改") }, leadingIcon = { Glyph(Icons.Outlined.ArrowDownward) }, onClick = { menu = false; scope.launch { list.scrollToItem(hunkRows.firstOrNull { it > list.firstVisibleItemIndex } ?: hunkRows.first()) } })
                }
            }
        }
        Row(Modifier.fillMaxWidth().background(Soft.copy(alpha = .55f)).padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            if (v.diffMode) {
                val change = changes.getOrNull(selected)
                Text("+${change?.added ?: 0}", color = Green, fontFamily = Mono, fontSize = 12.sp)
                Spacer(Modifier.width(8.dp)); Text("−${change?.removed ?: 0}", color = Red, fontFamily = Mono, fontSize = 12.sp)
            } else Text("${lines.size} 行", color = Muted, fontSize = 12.sp)
            Spacer(Modifier.weight(1f))
            FilterChip(selected = wrap, onClick = { vm.setReviewWrap(!wrap) }, label = { Text("换行", fontSize = 12.sp) }, leadingIcon = { Glyph(Icons.Outlined.WrapText, null, if (wrap) Blue else Muted, 17) }, modifier = Modifier.heightIn(min = 48.dp).semantics { contentDescription = if (wrap) "自动换行已开启" else "自动换行已关闭" })
            if (changes.size > 1) {
                Spacer(Modifier.width(8.dp))
                RoundButton(Icons.Outlined.ChevronLeft, "上一个文件", { vm.selectChange(selected - 1) }, enabled = selected > 0)
                RoundButton(Icons.Outlined.ChevronRight, "下一个文件", { vm.selectChange(selected + 1) }, enabled = selected < changes.lastIndex)
            }
        }
        if (searching) Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(query, { query = it }, placeholder = { Text("查找代码", fontSize = 13.sp) }, singleLine = true, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), modifier = Modifier.weight(1f).semantics { contentDescription = "查找代码输入框" }, shape = RoundedCornerShape(12.dp), textStyle = MaterialTheme.typography.bodyMedium)
            Text(if (hits.isEmpty()) "0/0" else "${hit + 1}/${hits.size}", fontSize = 11.sp, color = Muted, modifier = Modifier.padding(horizontal = 6.dp))
            RoundButton(Icons.Outlined.ArrowDownward, "下一个匹配", { if (hits.isNotEmpty()) { hit = (hit + 1) % hits.size; scope.launch { list.scrollToItem(hits[hit]) } } }, enabled = hits.isNotEmpty())
            RoundButton(Icons.Outlined.Close, "关闭查找", { searching = false; query = ""; focus.clearFocus(); keyboard?.hide() })
        }
        HorizontalDivider(color = Line)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                v.loading -> BusyLine("正在读取文件…")
                v.error.isNotBlank() -> Column { ErrorStrip(v.error); TextButton(onClick = { if (v.diffMode) vm.selectChange(selected) else vm.showFile(v.path) }) { Text("重试") } }
                v.content.isBlank() -> Column(Modifier.padding(24.dp)) { Text(if (v.diffMode) "这个文件没有可显示的文本差异。" else "这个文件是空的。", color = Muted); if (v.diffMode) Text("可以从底部添加整个文件的审阅意见。", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp)) }
                else -> {
                    val container = if (wrap) Modifier.fillMaxSize() else Modifier.fillMaxSize().horizontalScroll(horizontal)
                    Box(container) {
                        LazyColumn(state = list, modifier = (if (wrap) Modifier.fillMaxWidth() else Modifier.width(codeWidth)).fillMaxHeight().semantics { contentDescription = if (v.diffMode) "差异代码" else "源文件代码" }, contentPadding = PaddingValues(vertical = 8.dp)) {
                            itemsIndexed(rows, key = { index, _ -> index }) { index, display ->
                                val line = display.line
                                val background = if (!v.diffMode) Paper else when (line.kind) { '+' -> DiffAdd; '-' -> DiffRemove; '@' -> Soft; else -> Paper }
                                if (v.diffMode && line.kind in listOf('@', '!')) {
                                    Text(display.code, fontFamily = Mono, fontSize = 11.sp, lineHeight = 18.sp, color = Muted, modifier = Modifier.fillMaxWidth().background(background).padding(horizontal = 14.dp, vertical = 9.dp))
                                } else Row(Modifier.fillMaxWidth().background(background).then(if (index in hits) Modifier.border(1.dp, Blue.copy(alpha = .6f)) else Modifier), verticalAlignment = Alignment.Top) {
                                    val lineNotes = notes.filter { it.path == v.path && it.line == line.number && it.side == line.side }
                                    val marked = lineNotes.isNotEmpty()
                                    val canComment = v.reviewScope.isNotBlank() && line.number.isNotBlank()
                                    Box(Modifier.width(44.dp).heightIn(min = 32.dp).then(if (canComment) Modifier.clickable(role = Role.Button) { edit(lineNotes.firstOrNull() ?: newNote(line)) }.semantics { contentDescription = "审阅${if (line.side == "old") "旧" else "新"}第 ${line.number} 行" } else Modifier).padding(top = 6.dp, end = 5.dp), contentAlignment = Alignment.TopEnd) {
                                        Text(if (display.continuation) "↳" else (if (v.diffMode && line.side == "old") "旧" else "") + line.number, fontFamily = Mono, fontSize = 10.sp, lineHeight = 17.sp, color = if (marked) Blue else Muted)
                                        if (marked && !display.continuation) Box(Modifier.size(4.dp).background(Blue).align(Alignment.TopStart))
                                    }
                                    if (v.diffMode) Text(when (line.kind) { '+' -> "+"; '-' -> "−"; else -> " " }, color = when (line.kind) { '+' -> Green; '-' -> Red; else -> Muted }, fontFamily = Mono, fontSize = font.sp, lineHeight = (font + 7).sp, modifier = Modifier.width(18.dp).padding(top = 4.dp))
                                    SelectionContainer(Modifier.weight(1f)) { Text(display.code.ifEmpty { " " }, fontFamily = Mono, fontSize = font.sp, lineHeight = (font + 7).sp, color = Ink, softWrap = wrap, modifier = Modifier.fillMaxWidth().padding(start = 2.dp, end = 12.dp, top = 4.dp, bottom = 5.dp)) }
                                }
                            }
                        }
                    }
                }
            }
        }
        if (!(searching && ime)) {
            if (v.reviewScope.isNotBlank()) {
                HorizontalDivider(color = Line)
                Text("点左侧行号写意见 · 长按代码可复制", color = Muted, fontSize = 10.sp, lineHeight = 14.sp, modifier = Modifier.padding(start = 16.dp, top = 7.dp))
                Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedButton(onClick = { edit(newNote()) }, enabled = v.path.isNotBlank(), modifier = Modifier.weight(1f).heightIn(min = 48.dp), shape = RoundedCornerShape(14.dp)) { Glyph(Icons.Outlined.AddComment, null, Ink, 18); Spacer(Modifier.width(7.dp)); Text("文件意见", fontSize = 13.sp) }
                    Button(onClick = { openPanel("notes") }, enabled = notes.isNotEmpty(), modifier = Modifier.weight(1f).heightIn(min = 48.dp), shape = RoundedCornerShape(14.dp)) { Text("审阅意见 ${notes.size}", fontSize = 13.sp) }
                }
            } else Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) { Text("长按代码可复制", color = Muted, fontSize = 11.sp, modifier = Modifier.weight(1f)); TextButton(onClick = vm::referenceViewedFile) { Text("引用到消息") } }
        }
    }
    when (panel) {
        "files" -> ReviewFilesSheet(changes, selected, { panel = null }) { vm.selectChange(it); panel = null }
        "display" -> ModalBottomSheet(onDismissRequest = { panel = null }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Paper) {
            Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 24.dp, end = 24.dp, bottom = 24.dp)) {
                Text("阅读设置", style = MaterialTheme.typography.titleLarge)
                Row(Modifier.fillMaxWidth().heightIn(min = 58.dp), verticalAlignment = Alignment.CenterVertically) { Column(Modifier.weight(1f)) { Text("自动换行"); Text("适合手机竖屏阅读", fontSize = 12.sp, color = Muted) }; Switch(wrap, vm::setReviewWrap) }
                Text("代码字号 · $font", fontSize = 14.sp, modifier = Modifier.padding(top = 12.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) { listOf(12 to "小", 14 to "标准", 16 to "大", 18 to "更大").forEach { (size, label) -> FilterChip(selected = font == size, onClick = { vm.setReviewFont(size) }, label = { Text(label) }, modifier = Modifier.heightIn(min = 48.dp)) } }
                Text("设置会保留到下次打开。", color = Muted, fontSize = 12.sp, modifier = Modifier.padding(top = 10.dp))
            }
        }
        "notes" -> ReviewNotesSheet(notes, { panel = null }, { edit(it) }, vm::removeReviewNote) { panel = null; vm.stageReviewNotes() }
    }
    editorJson?.let { raw ->
        val target = ReviewNote.parse(JSONObject(raw))
        editorStates.SaveableStateProvider(target.editorKey) {
            ReviewEditorSheet(target, notes.size, { editorJson = null }) { text, stage -> vm.saveReviewNote(target.copy(text = text), stage); editorJson = null }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun ReviewFilesSheet(changes: List<FileChange>, selected: Int, close: () -> Unit, choose: (Int) -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    val max = (LocalConfiguration.current.screenHeightDp * .85f).dp
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Paper) {
        val keyboard = LocalSoftwareKeyboardController.current
        val focus = LocalFocusManager.current
        Column(Modifier.fillMaxWidth().heightIn(max = max).navigationBarsPadding()) {
            SheetTitle("改动文件", "${changes.size} 个文件 · 点击文件继续审阅")
            OutlinedTextField(query, { query = it }, singleLine = true, placeholder = { Text("搜索文件名或路径") }, modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp).semantics { contentDescription = "搜索审阅文件" }, shape = RoundedCornerShape(12.dp))
            Spacer(Modifier.height(8.dp))
            LazyColumn(Modifier.weight(1f, fill = false), contentPadding = PaddingValues(bottom = 24.dp)) {
                val visible = changes.withIndex().filter { query.isBlank() || it.value.path.contains(query, true) }
                items(visible, key = { it.index }) { (index, change) ->
                    Row(Modifier.fillMaxWidth().background(if (index == selected) Soft else Paper).clickable { focus.clearFocus(); keyboard?.hide(); choose(index) }.semantics { contentDescription = "选择文件：${change.path}" }.padding(horizontal = 24.dp, vertical = 15.dp), verticalAlignment = Alignment.CenterVertically) {
                        Glyph(if (index == selected) Icons.Outlined.CheckCircle else Icons.Outlined.InsertDriveFile, null, if (index == selected) Blue else Muted, 20)
                        Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                            Text(change.path.substringAfterLast('/'), fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Text(change.path, color = Muted, fontSize = 11.sp, lineHeight = 16.sp)
                            if (change.kind in setOf("delete", "deleted")) Text("已删除", color = Red, fontSize = 11.sp)
                        }
                        Column(horizontalAlignment = Alignment.End) { Text("+${change.added}", color = Green, fontFamily = Mono, fontSize = 11.sp); Text("−${change.removed}", color = Red, fontFamily = Mono, fontSize = 11.sp) }
                    }
                }
                if (visible.isEmpty()) item { Text("没有匹配的文件", color = Muted, modifier = Modifier.padding(24.dp)) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun ReviewEditorSheet(note: ReviewNote, savedCount: Int, close: () -> Unit, save: (String, Boolean) -> Unit) {
    var text by rememberSaveable { mutableStateOf(note.text) }
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Paper) {
        val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
        Column(Modifier.fillMaxWidth().heightIn(max = (LocalConfiguration.current.screenHeightDp * .86f).dp).imePadding().navigationBarsPadding()) {
            Column(Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
            Text(note.location, style = if (ime) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge)
            Text(if (ime) note.path.substringAfterLast('/') else note.path, fontSize = 12.sp, lineHeight = 17.sp, color = Muted, maxLines = if (ime) 1 else 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 6.dp))
            if (!ime && note.excerpt.isNotBlank()) SelectionContainer { Text(note.excerpt, fontFamily = Mono, fontSize = 12.sp, lineHeight = 18.sp, maxLines = 4, overflow = TextOverflow.Ellipsis, modifier = Modifier.fillMaxWidth().padding(top = 12.dp).background(Soft, RoundedCornerShape(10.dp)).padding(12.dp)) }
            Spacer(Modifier.height(14.dp))
            OutlinedTextField(text, { text = it }, label = { Text("需要检查或修改什么？") }, minLines = if (ime) 2 else 3, maxLines = if (ime) 4 else 6, modifier = Modifier.fillMaxWidth().semantics { contentDescription = "审阅意见输入框" }, shape = RoundedCornerShape(12.dp))
            Text(if (savedCount == 0) "暂存后继续审阅，放入对话后由你发送。" else "本次已有 $savedCount 条暂存意见，放入对话时一并带回。", color = Muted, fontSize = 11.sp, lineHeight = 17.sp, modifier = Modifier.padding(top = 10.dp))
            }
            Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 10.dp, bottom = 20.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { text = note.text; close() }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp), modifier = Modifier.heightIn(min = 48.dp)) { Text("取消") }
                Spacer(Modifier.weight(1f))
                TextButton(onClick = { val value = text; text = if (note.id.isBlank()) "" else value; save(value, true) }, enabled = text.isNotBlank(), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp), modifier = Modifier.heightIn(min = 48.dp)) { Text("放入对话", fontSize = 13.sp) }
                Button(onClick = { val value = text; text = if (note.id.isBlank()) "" else value; save(value, false) }, enabled = text.isNotBlank(), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp), modifier = Modifier.heightIn(min = 48.dp), shape = RoundedCornerShape(12.dp)) { Text("暂存意见", fontSize = 13.sp) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable private fun ReviewNotesSheet(notes: List<ReviewNote>, close: () -> Unit, edit: (ReviewNote) -> Unit, remove: (String) -> Unit, stage: () -> Unit) {
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Paper) {
        Column(Modifier.fillMaxWidth().heightIn(max = (LocalConfiguration.current.screenHeightDp * .85f).dp).navigationBarsPadding()) {
            SheetTitle("审阅意见", "${notes.size} 条 · 放入输入框后由你发送")
            LazyColumn(Modifier.weight(1f, fill = false)) {
                items(notes, key = { it.id }) { note ->
                    Column(Modifier.fillMaxWidth().padding(start = 24.dp, end = 12.dp, bottom = 14.dp)) {
                        Text(note.path, fontSize = 12.sp, color = Blue)
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(note.location, color = Muted, fontSize = 11.sp, modifier = Modifier.weight(1f))
                            RoundButton(Icons.Outlined.Edit, "编辑意见 ${note.id}", { edit(note) })
                            RoundButton(Icons.Outlined.DeleteOutline, "删除意见 ${note.id}", { remove(note.id) })
                        }
                        Text(note.text, fontSize = 14.sp, lineHeight = 22.sp)
                    }
                    HorizontalDivider(color = Line)
                }
                if (notes.isEmpty()) item { Text("暂时没有审阅意见", color = Muted, modifier = Modifier.padding(24.dp)) }
            }
            Button(onClick = stage, enabled = notes.isNotEmpty(), modifier = Modifier.fillMaxWidth().padding(20.dp).heightIn(min = 48.dp), shape = RoundedCornerShape(14.dp)) { Text("放入输入框（${notes.size} 条）") }
        }
    }
}
