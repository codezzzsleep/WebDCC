package com.webdcc.todo.android

import android.content.Context
import android.util.AtomicFile
import com.webdcc.todo.PlanningJournal
import com.webdcc.todo.TodoScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest

/** The host retains this command ledger separately from user-editable Todo snapshots. */
class AndroidPlanningJournal(context: Context, scope: TodoScope) : PlanningJournal {
    private fun hash(text: String) = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
    private val folder = File(context.applicationContext.filesDir, "todo-planning-v1/${hash(scope.key)}")
    private fun file(requestId: String) = AtomicFile(File(folder, "${hash(requestId)}.json"))
    override suspend fun read(requestId: String): String? = withContext(Dispatchers.IO) {
        val file = file(requestId)
        val input = try { file.openRead() } catch (e: FileNotFoundException) {
            if (file.baseFile.exists() || File(file.baseFile.path + ".bak").exists()) throw e else return@withContext null
        }
        input.use { source ->
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val size = source.read(buffer)
                if (size < 0) break
                require(output.size() + size <= 128 * 1024) { "规划请求文件过大，已保留原文件" }
                output.write(buffer, 0, size)
            }
            output.toString(Charsets.UTF_8.name())
        }
    }
    override suspend fun write(requestId: String, receipt: String) = withContext(Dispatchers.IO) {
        require(receipt.toByteArray().size <= 128 * 1024)
        check(folder.isDirectory || folder.mkdirs())
        val file = file(requestId)
        var stream: java.io.FileOutputStream? = null
        try { stream = file.startWrite(); stream.write(receipt.toByteArray(Charsets.UTF_8)); file.finishWrite(stream) }
        catch (e: Exception) { stream?.let(file::failWrite); throw e }
    }
}
