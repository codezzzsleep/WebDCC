package com.webdcc.todo.android

import android.content.Context
import android.util.AtomicFile
import com.webdcc.todo.TodoRules
import com.webdcc.todo.TodoScope
import com.webdcc.todo.TodoStorage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest

class AndroidTodoStorage(context: Context, scope: TodoScope) : TodoStorage {
    private val personal = if (scope.isPersonal) PersonalTodoStorage(context) else null
    private val folder = File(context.applicationContext.filesDir, "todo-v1")
    private val key = MessageDigest.getInstance("SHA-256").digest(scope.key.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    private val base = File(folder, "$key.json")
    private val atomic = AtomicFile(base)

    override suspend fun read(): String? = if (personal != null) personal.read() else withContext(Dispatchers.IO) {
        val input = try { atomic.openRead() } catch (e: FileNotFoundException) {
            if (base.exists() || File(base.path + ".bak").exists()) throw e else return@withContext null
        }
        input.use { source ->
            val buffer = ByteArray(8192)
            val output = ByteArrayOutputStream()
            while (true) {
                val n = source.read(buffer)
                if (n < 0) break
                require(output.size() + n <= TodoRules.MAX_SNAPSHOT_BYTES) { "待办文件过大，原文件已保留" }
                output.write(buffer, 0, n)
            }
            output.toString(Charsets.UTF_8.name())
        }
    }
    override suspend fun write(value: String) = if (personal != null) personal.write(value) else withContext(Dispatchers.IO) {
        check(folder.isDirectory || folder.mkdirs()) { "无法创建待办目录" }
        var stream: java.io.FileOutputStream? = null
        try {
            stream = atomic.startWrite()
            stream.write(value.toByteArray(Charsets.UTF_8))
            atomic.finishWrite(stream)
        } catch (e: Exception) {
            stream?.let(atomic::failWrite)
            throw e
        }
    }
}
