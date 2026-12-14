package com.webdcc.android

import android.content.Context
import android.util.AtomicFile
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.webdcc.todo.directHash
import kotlinx.coroutines.*
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.util.UUID

class ArtifactSubmissionStore(context: Context, scope: String) {
    private val file = AtomicFile(File(context.filesDir, "artifact-submission-${directHash(scope)}.json"))
    fun read(): JSONObject? = try { file.openRead().bufferedReader().use { JSONObject(it.readText()) } } catch (_: java.io.FileNotFoundException) { null }
    fun save(value: JSONObject) {
        var output: java.io.FileOutputStream? = null
        try { output = file.startWrite(); output.write(value.toString().toByteArray(Charsets.UTF_8)); file.finishWrite(output) }
        catch (e: Exception) { output?.let { file.failWrite(it) }; throw e }
    }
    fun clear() = file.delete()
}
fun artifactRecordText(form: JSONObject, record: JSONObject): String {
    val values = record.optJSONObject("values") ?: JSONObject()
    val fields = form.items("fields").filter { values.has(it.str("id")) }.joinToString("\n\n") { "${it.str("label")}\n${values.opt(it.str("id"))}" }
    return "${form.str("title")}\n提交时间：${record.str("submittedAt")}\n\n$fields"
}
@Composable fun ArtifactFormView(s: AppState, vm: MobileViewModel, entry: JSONObject) {
    val context = LocalContext.current; val scope = rememberCoroutineScope()
    val base = "/api/sessions/${urlPart(s.sessionId)}/artifacts/${entry.optLong("seq")}/${entry.optInt("offset")}"
    val store = remember(s.address, base) { ArtifactSubmissionStore(context, s.address + base) }
    var state by remember { mutableStateOf<JSONObject?>(null) }
    var fieldsJson by rememberSaveable { mutableStateOf("{}") }
    var pendingJson by rememberSaveable { mutableStateOf("") }
    var error by remember { mutableStateOf("") }; var busy by remember { mutableStateOf(false) }
    var recordsTab by rememberSaveable { mutableStateOf(false) }; var refresh by remember { mutableIntStateOf(0) }
    var saved by remember { mutableStateOf(false) }
    suspend fun read() { state = vm.resourceRequest(s.address, base) }
    LaunchedEffect(s.address, base, refresh) {
        busy = true
        try { val pending = withContext(Dispatchers.IO) { store.read() }
            if (pending != null) { pendingJson = pending.toString(); fieldsJson = pending.optJSONObject("values")?.toString() ?: "{}" }
            read(); error = ""
        } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } finally { busy = false }
    }
    val form = state?.optJSONObject("form"); val values = remember(fieldsJson) { JSONObject(fieldsJson) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { FilterChip(!recordsTab, { recordsTab = false }, label = { Text("填写表单") }); FilterChip(recordsTab, { recordsTab = true }, label = { Text("提交记录") }) }
        if (error.isNotBlank()) { ErrorStrip(error); TextButton(enabled = !busy, onClick = { refresh++ }) { Text("重新读取") } }
        if (form == null) { if (busy) BusyLine("正在读取表单") }
        else if (!recordsTab) {
            Text(form.str("title"), style = MaterialTheme.typography.titleLarge)
            if (form.str("description").isNotBlank()) RichText(form.str("description"))
            for (field in form.items("fields")) {
                val id = field.str("id"); val label = field.str("label") + if (field.optBoolean("required")) " *" else ""
                val enabled = !busy && pendingJson.isBlank()
                fun change(value: Any) { fieldsJson = values.copyJson().put(id, value).toString(); saved = false }
                when (field.str("type")) {
                    "checkbox" -> Row(Modifier.fillMaxWidth()) { Checkbox(values.optBoolean(id), { change(it) }, enabled = enabled); RichText(label, modifier = Modifier.weight(1f).padding(top = 8.dp)) }
                    "select" -> { RichText(label); var expanded by remember(id) { mutableStateOf(false) }; Box {
                        OutlinedButton(enabled = enabled, onClick = { expanded = true }, modifier = Modifier.fillMaxWidth()) { Text(values.str(id, "请选择")) }
                        DropdownMenu(expanded, { expanded = false }) { field.optJSONArray("options").strings().forEach { option -> DropdownMenuItem(text = { Text(option) }, onClick = { change(option); expanded = false }) } }
                    } }
                    else -> { RichText(label); OutlinedTextField(values.str(id), { change(it.take(8000)) }, enabled = enabled,
                        singleLine = field.str("type") != "textarea", minLines = if (field.str("type") == "textarea") 3 else 1,
                        keyboardOptions = KeyboardOptions(keyboardType = if (field.str("type") == "number") KeyboardType.Decimal else KeyboardType.Text), modifier = Modifier.fillMaxWidth()) }
                }
            }
            if (pendingJson.isNotBlank()) Text("上次提交结果待确认，重试将核对同一条记录。", color = Amber, fontSize = 12.sp)
            if (saved) Text("已保存，可在提交记录中查看。", color = Green)
            Button(enabled = !busy, onClick = { scope.launch {
                busy = true; error = ""
                try {
                    val request = if (pendingJson.isNotBlank()) JSONObject(pendingJson) else {
                        val typed = values.copyJson()
                        form.items("fields").filter { it.optBoolean("required") }.forEach { field ->
                            val id = field.str("id")
                            if (if (field.str("type") == "checkbox") !typed.optBoolean(id) else typed.str(id).isBlank()) throw ApiError("请填写 ${field.str("label")}")
                        }
                        form.items("fields").filter { it.str("type") == "number" && typed.has(it.str("id")) }.forEach { field ->
                            val id = field.str("id"); val text = typed.str(id)
                            if (text.isNotBlank()) typed.put(id, text.toDoubleOrNull()?.takeIf { it.isFinite() } ?: throw ApiError("${field.str("label")}需要填写有效数字"))
                        }
                        obj("id" to UUID.randomUUID().toString(), "values" to typed)
                    }
                    withContext(Dispatchers.IO) { store.save(request) }; pendingJson = request.toString()
                    vm.resourceRequest(s.address, "$base/submissions", "POST", request)
                    withContext(Dispatchers.IO) { store.clear() }; pendingJson = ""; saved = true
                    read(); recordsTab = true
                } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty(); if ((e as? ApiError)?.code in listOf("http-400", "http-422")) { withContext(Dispatchers.IO) { store.clear() }; pendingJson = "" } } finally { busy = false }
            } }, modifier = Modifier.fillMaxWidth()) { Text(if (busy) "正在核对…" else if (pendingJson.isNotBlank()) "重试同一提交" else if (saved) "再次提交" else "保存记录") }
        } else {
            val records = state!!.items("submissions")
            if (records.isEmpty()) Text("还没有提交记录", color = Muted)
            records.forEach { record -> OutlinedCard(Modifier.fillMaxWidth()) { Column(Modifier.padding(14.dp)) {
                RichText(artifactRecordText(form, record))
                TextButton(onClick = { vm.handoffArtifact("来源服务器：${s.address}\n来源会话：${s.sessionId}\n来源表单：${entry.optLong("seq")}/${entry.optInt("offset")}\n提交编号：${record.str("id")}\n\n${artifactRecordText(form, record)}") }) { Text("带到对话草稿") }
            } } }
            if (records.size >= 100) TextButton(enabled = !busy, onClick = { scope.launch {
                busy = true
                try { val last = records.last(); val next = vm.resourceRequest(s.address, "$base?before=${urlPart(last.str("submittedAt"))}&beforeId=${urlPart(last.str("id"))}")
                    state = state!!.copyJson().put("submissions", JSONArray((records + next.items("submissions")).distinctBy { it.str("id") }))
                } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message.orEmpty() } finally { busy = false }
            } }) { Text("加载更早记录") }
        }
    }
}
