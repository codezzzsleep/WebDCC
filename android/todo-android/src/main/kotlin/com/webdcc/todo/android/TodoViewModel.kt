package com.webdcc.todo.android

import android.app.Application
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.webdcc.todo.TodoController
import com.webdcc.todo.TodoHost
import com.webdcc.todo.TodoScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay

class TodoViewModel(val controller: TodoController) : ViewModel() {
    private var inputSave: Job? = null
    private var pendingInput: Pair<String, String>? = null
    init { action { load() } }
    fun saveInput(draftId: String, text: String) {
        inputSave?.cancel()
        pendingInput = draftId to text
        inputSave = viewModelScope.launch { delay(350); persistInput() }
    }
    private suspend fun persistInput() {
        val pending = pendingInput ?: return
        val draft = controller.state.value.snapshot.draft
        if (draft?.id == pending.first && draft.phase == com.webdcc.todo.DraftPhase.INPUT) controller.updateInput(pending.second)
        if (pendingInput == pending && controller.state.value.error.isBlank()) pendingInput = null
    }
    fun flushInput() {
        inputSave?.cancel()
        inputSave = viewModelScope.launch { persistInput() }
    }
    fun action(onSuccess: () -> Unit = {}, block: suspend TodoController.() -> Unit) {
        inputSave?.cancel()
        viewModelScope.launch {
            controller.clearError()
            persistInput()
            if (controller.state.value.error.isNotBlank()) return@launch
            controller.block()
            if (controller.state.value.error.isBlank()) onSuccess()
        }
    }
    class Factory(private val app: Application, private val scope: TodoScope, private val host: TodoHost?) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            require(modelClass.isAssignableFrom(TodoViewModel::class.java))
            return TodoViewModel(TodoController(scope, AndroidTodoStorage(app, scope), host)) as T
        }
    }
}
