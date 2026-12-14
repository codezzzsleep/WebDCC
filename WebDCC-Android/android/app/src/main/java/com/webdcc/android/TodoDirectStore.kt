package com.webdcc.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import com.webdcc.todo.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Settings, request credentials and cached results are authenticated encrypted app-private files. */
class TodoDirectStore(context: Context) : DirectJobStore {
    private val appContext = context.applicationContext
    private val folder = File(context.applicationContext.filesDir, "todo-direct-v1")
    private val jobs = File(folder, "jobs")
    private val ioLock = Any()
    private val recordLock = Mutex()
    private fun key(create: Boolean): SecretKey = synchronized(KEY_LOCK) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(ALIAS)) {
            check(create) { "模型设置的手机密钥不可用" }
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
                generateKey()
            }
        }
        store.getKey(ALIAS, null) as SecretKey
    }
    private fun readSecret(file: File): String? = synchronized(ioLock) {
        val atomic = AtomicFile(file)
        val source = try { atomic.openRead() } catch (e: FileNotFoundException) {
            if (file.exists() || File(file.path + ".bak").exists()) throw IOException("模型记录无法读取，原文件已保留")
            return@synchronized null
        }
        try {
            val bytes = source.use { input ->
                val output = ByteArrayOutputStream(); val buffer = ByteArray(8192)
                while (true) {
                    val n = input.read(buffer); if (n < 0) break
                    require(output.size() + n <= 256 * 1024 + 64)
                    output.write(buffer, 0, n)
                }
                output.toByteArray()
            }
            require(bytes.size >= 30 && bytes[0].toInt() == 1)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, bytes.copyOfRange(1, 13)))
            cipher.updateAAD(file.name.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(bytes.copyOfRange(13, bytes.size)), Charsets.UTF_8)
        } catch (_: Exception) { throw IOException("模型设置或整理记录无法解密，原文件已保留，请检查后重新设置") }
    }
    private fun writeSecret(file: File, value: String) = synchronized(ioLock) {
        require(value.toByteArray(Charsets.UTF_8).size <= 256 * 1024) { "整理记录过大，原数据已保留" }
        check(file.parentFile!!.isDirectory || file.parentFile!!.mkdirs()) { "无法创建模型设置目录" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(true)); cipher.updateAAD(file.name.toByteArray(Charsets.UTF_8))
        val bytes = byteArrayOf(1) + cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val atomic = AtomicFile(file); var stream: java.io.FileOutputStream? = null
        try { stream = atomic.startWrite(); stream.write(bytes); atomic.finishWrite(stream) }
        catch (_: Exception) { stream?.let(atomic::failWrite); throw IOException("无法保存模型设置或整理记录，请检查手机存储") }
    }
    suspend fun settings(): TodoModelSettings = withContext(Dispatchers.IO) {
        val text = readSecret(File(folder, "settings.sec")) ?: return@withContext TodoModelSettings()
        try { TodoModelSettings.parse(JSONObject(text)) } catch (_: Exception) { throw IOException("模型设置格式无法读取，请重新设置；原文件已保留") }
    }
    suspend fun saveSettings(settings: TodoModelSettings) = withContext(Dispatchers.IO) {
        if (!settings.useWebDcc) settings.custom.validate()
        writeSecret(File(folder, "settings.sec"), settings.json().toString())
    }
    override suspend fun read(key: String): DirectJob? = withContext(Dispatchers.IO) {
        require(key.matches(Regex("[a-f0-9]{64}")))
        val text = readSecret(File(jobs, "$key.sec")) ?: return@withContext null
        try { DirectJob.parse(text).also { require(it.key == key) } } catch (_: Exception) { throw IOException("整理记录身份或格式无法核对，原文件已保留") }
    }
    override suspend fun write(job: DirectJob) = withContext(Dispatchers.IO) {
        val file = File(jobs, "${job.key}.sec")
        recordLock.withLock {
            if (!file.exists() && recordCount() >= 512) pruneInactive()
            require(file.exists() || recordCount() < 512) { "未完成草稿较多，请保存或放弃旧草稿后重试；已有待办仍保留" }
            writeSecret(file, job.json())
        }
    }
    private fun recordCount() = jobs.listFiles()?.count { it.extension == "sec" } ?: 0
    private suspend fun pruneInactive() {
        var removed = 0
        for (file in jobs.listFiles().orEmpty().filter { it.extension == "sec" }.sortedBy { it.lastModified() }) {
            val removable = runCatching {
                val record = DirectJob.parse(readSecret(file) ?: return@runCatching false)
                val snapshot = com.webdcc.todo.android.PersonalTodoStorage(appContext).read()?.let(TodoCodec::decodeSnapshot) ?: TodoSnapshot()
                record.cacheMayDiscard(snapshot)
            }.getOrDefault(false)
            if (removable) synchronized(ioLock) { AtomicFile(file).delete(); if (!file.exists()) removed++ }
            if (removed >= 32) break
        }
    }
    suspend fun findLegacy(scopeHash: String, requestId: String): DirectJob? = withContext(Dispatchers.IO) {
        jobs.listFiles().orEmpty().asSequence().filter { it.extension == "sec" }.mapNotNull { file ->
            val text = readSecret(file) ?: return@mapNotNull null
            DirectJob.parse(text).takeIf { it.requestId == requestId && directHash(it.scope.key) == scopeHash }
        }.firstOrNull()
    }
    suspend fun pending(): List<DirectJob> = withContext(Dispatchers.IO) {
        jobs.listFiles().orEmpty().asSequence().filter { it.extension == "sec" }.mapNotNull { file ->
            val text = readSecret(file) ?: return@mapNotNull null
            DirectJob.parse(text).takeIf { it.state in setOf(DirectJobState.PREPARED, DirectJobState.IN_FLIGHT) }
        }.take(16).toList()
    }
    companion object { private val KEY_LOCK = Any(); private const val ALIAS = "webdcc.todo.direct.v1" }
}
