package com.webdcc.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Profile credentials share the original device key, and retain independent authenticated AAD. */
class ConnectionVault(context: Context) {
    private val preferences = context.getSharedPreferences("native_connection", Context.MODE_PRIVATE)
    private fun book(): ServerBook = synchronized(LOCK) {
        preferences.getString(BOOK, null)?.let { return@synchronized ServerBook.parse(it) }
        val migrated = ServerBook.migrate(preferences.getString("server", "").orEmpty(), preferences.getString("cookie", "").orEmpty(), preferences.getString("iv", "").orEmpty(), preferences.getLong("expires", 0))
        write(migrated); migrated
    }
    private fun write(book: ServerBook) { check(preferences.edit().putString(BOOK, book.json()).commit()) { "服务器连接未能保存，原配置已保留" } }
    fun profiles(): List<ServerProfile> = book().records.map { it.publicProfile() }
    fun address(): String = book().selected()?.address.orEmpty()
    fun activeOrigin(): String = book().active
    fun address(origin: String): String = book().records.find { it.origin == origin }?.address.orEmpty()
    fun cookie(): String? = cookie(book().active)
    fun cookie(origin: String): String? = synchronized(LOCK) {
        val record = book().records.find { it.origin == origin } ?: return@synchronized null
        if (record.expires <= System.currentTimeMillis()) return@synchronized null
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, Base64.decode(record.iv, Base64.NO_WRAP)))
            cipher.updateAAD(record.address.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(Base64.decode(record.cookie, Base64.NO_WRAP)), Charsets.UTF_8)
        } catch (_: Exception) { null }
    }
    fun save(result: SessionAuth.Result) = synchronized(LOCK) {
        val current = book()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key(true))
        cipher.updateAAD(result.cleanUrl.toByteArray(Charsets.UTF_8))
        val encrypted = cipher.doFinal(result.cookieHeader.toByteArray(Charsets.UTF_8))
        var age = 30L * 24 * 60 * 60
        result.setCookies.forEach { h -> java.net.HttpCookie.parse(h).forEach { c -> if (c.maxAge >= 0) age = minOf(age, c.maxAge) } }
        val origin = LaunchLink.saved(result.cleanUrl).origin()
        write(current.put(ServerRecord(origin, result.cleanUrl, defaultServerName(origin), Base64.encodeToString(encrypted, Base64.NO_WRAP), Base64.encodeToString(cipher.iv, Base64.NO_WRAP), System.currentTimeMillis() + age * 1000, System.currentTimeMillis())))
    }
    fun select(origin: String) = synchronized(LOCK) { write(book().select(origin)) }
    fun rename(origin: String, name: String) = synchronized(LOCK) { write(book().rename(origin, name)) }
    fun invalidate(origin: String) = synchronized(LOCK) { val old = book(); write(old.copy(records = old.records.map { if (it.origin == origin) it.copy(expires = 0) else it })) }
    fun remove(origin: String) = synchronized(LOCK) { write(book().remove(origin)) }
    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(ALIAS)) {
            check(create) { "手机登录密钥不可用" }
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build()); generateKey()
            }
        }
        return store.getKey(ALIAS, null) as SecretKey
    }
    companion object { private val LOCK = Any(); private const val BOOK = "servers_v1"; private const val ALIAS = "webdcc.native.session.v2" }
}
