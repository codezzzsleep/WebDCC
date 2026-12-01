package com.webdcc.todo.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.webdcc.todo.TodoItem
import com.webdcc.todo.TodoPlan
import com.webdcc.todo.TodoRules
import java.util.UUID

@Composable
internal fun TodoItemEditor(plan: TodoPlan, existing: TodoItem?, onDismiss: () -> Unit, onSave: (TodoPlan) -> Unit) {
    val id = remember(existing?.id) { existing?.id ?: UUID.randomUUID().toString() }
    var title by rememberSaveable(id) { mutableStateOf(existing?.title.orEmpty()) }
    var notes by rememberSaveable(id) { mutableStateOf(existing?.notes.orEmpty()) }
    var date by rememberSaveable(id) { mutableStateOf(existing?.dueDate.orEmpty()) }
    var depends by remember(id) { mutableStateOf(existing?.dependsOn.orEmpty()) }
    var error by remember { mutableStateOf("") }
    var confirmDelete by remember { mutableStateOf(false) }
    AlertDialog(onDismissRequest = onDismiss, title = { Text(if (existing == null) "添加待办" else "编辑待办") }, text = {
        Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            OutlinedTextField(title, { title = it }, label = { Text("要做什么") }, modifier = Modifier.fillMaxWidth(), maxLines = 3)
            OutlinedTextField(notes, { notes = it }, label = { Text("备注") }, modifier = Modifier.fillMaxWidth(), minLines = 2, maxLines = 5)
            OutlinedTextField(date, { date = it }, label = { Text("日期（可留空）") }, placeholder = { Text("YYYY-MM-DD") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
            if (plan.items.any { it.id != id }) {
                Text("需要先完成", style = MaterialTheme.typography.labelLarge)
                plan.items.filter { it.id != id }.forEach { task ->
                    Row(Modifier.fillMaxWidth().clickable { depends = if (task.id in depends) depends - task.id else depends + task.id }, verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(task.id in depends, onCheckedChange = null)
                        Text(task.title, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            if (existing != null) TextButton(enabled = plan.items.size > 1, onClick = { confirmDelete = true }) { Text("删除这条待办", color = MaterialTheme.colorScheme.error) }
        }
    }, confirmButton = {
        TextButton(onClick = {
            val item = TodoItem(id, title.trim(), notes.trim(), depends, date.trim().ifBlank { null }, existing?.status ?: com.webdcc.todo.TodoStatus.OPEN)
            val next = if (existing == null) plan.copy(items = plan.items + item) else plan.copy(items = plan.items.map { if (it.id == id) item else it })
            try { TodoRules.validate(next); onSave(next) } catch (e: IllegalArgumentException) { error = e.message.orEmpty() }
        }) { Text("保存") }
    }, dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } })
    if (confirmDelete) AlertDialog(onDismissRequest = { confirmDelete = false }, title = { Text("删除这条待办？") }, text = { Text("其他任务对它的依赖也会移除。") }, confirmButton = {
        TextButton(onClick = { onSave(TodoRules.remove(plan, id)); confirmDelete = false }) { Text("删除") }
    }, dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("保留") } })
}

@Composable
internal fun TodoPlanEditor(plan: TodoPlan, onDismiss: () -> Unit, onSave: (TodoPlan) -> Unit) {
    var title by rememberSaveable { mutableStateOf(plan.title) }
    var summary by rememberSaveable { mutableStateOf(plan.summary) }
    var error by remember { mutableStateOf("") }
    AlertDialog(onDismissRequest = onDismiss, title = { Text("编辑计划") }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            OutlinedTextField(title, { title = it }, label = { Text("计划名称") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(summary, { summary = it }, label = { Text("计划说明") }, modifier = Modifier.fillMaxWidth(), maxLines = 5)
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
        }
    }, confirmButton = { TextButton(onClick = {
        val next = plan.copy(title = title.trim(), summary = summary.trim())
        try { TodoRules.validate(next); onSave(next) } catch (e: IllegalArgumentException) { error = e.message.orEmpty() }
    }) { Text("保存") } }, dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } })
}
