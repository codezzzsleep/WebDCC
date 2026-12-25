package com.webdcc.todo.android

import android.content.Context
import android.util.AtomicFile
import com.webdcc.todo.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileNotFoundException

/** One personal collection, independent of server bindings. Legacy files stay as recovery copies. */
class PersonalTodoStorage(context: Context) : TodoStorage {
    private val root = context.applicationContext.filesDir
    private val base = File(root, "todo-v2/personal.json")
    private fun readFile(base: File): String? {
        val input = try { AtomicFile(base).openRead() } catch (e: FileNotFoundException) {
            if (base.exists() || File(base.path + ".bak").exists()) throw e else return null
        }
        return input.use {
            val out = java.io.ByteArrayOutputStream(); val buffer = ByteArray(8192)
            while (true) {
                val n = it.read(buffer); if (n < 0) break
                require(out.size() + n <= TodoRules.MAX_SNAPSHOT_BYTES) { "待办文件过大，原文件已保留" }
                out.write(buffer, 0, n)
            }
            out.toString(Charsets.UTF_8.name())
        }
    }
    override suspend fun read(): String? = withContext(Dispatchers.IO) { lock.withLock {
        val raw = readFile(base)
        val current = raw?.let(TodoCodec::decodeSnapshot) ?: TodoSnapshot()
        val oldFiles = File(root, "todo-v1").listFiles().orEmpty().map { if (it.name.endsWith(".json.bak")) File(it.path.removeSuffix(".bak")) else it }
            .filter { it.name.matches(Regex("[a-f0-9]{64}\\.json")) }.distinctBy { it.name }.filterNot { it.nameWithoutExtension in current.legacyImports }
        if (oldFiles.isEmpty()) return@withLock raw
        val entries = oldFiles.map { LegacyTodos(it.nameWithoutExtension, TodoCodec.decodeSnapshot(requireNotNull(readFile(it)))) }
        val merged = TodoCodec.encodeSnapshot(TodoMigration.merge(current, entries))
        store(merged)
        merged
    } }
    private fun store(value: String) {
        TodoCodec.decodeSnapshot(value)
        check(base.parentFile!!.isDirectory || base.parentFile!!.mkdirs()) { "无法创建独立待办目录" }
        val file = AtomicFile(base); var stream: java.io.FileOutputStream? = null
        try { stream = file.startWrite(); stream.write(value.toByteArray(Charsets.UTF_8)); file.finishWrite(stream) }
        catch (e: Exception) { stream?.let(file::failWrite); throw e }
    }
    override suspend fun write(value: String) = withContext(Dispatchers.IO) { lock.withLock { store(value) } }
    companion object { private val lock = Mutex() }
}
