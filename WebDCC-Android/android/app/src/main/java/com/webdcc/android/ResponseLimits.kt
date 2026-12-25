package com.webdcc.android

import okhttp3.ResponseBody
import java.io.ByteArrayOutputStream

/** Bounded before JSON decoding; page counts alone do not bound a giant tool-output event. */
object ResponseLimits {
    const val JSON_BYTES = 8 * 1024 * 1024
    const val WS_CHARS = 2 * 1024 * 1024
    fun read(body: ResponseBody?, uncertain: Boolean, limit: Int = JSON_BYTES): String {
        if (body == null) return ""
        fun tooLarge(): Nothing = throw ApiError("消息内容超过手机单次读取上限，已保留服务器原文；可分批查看或在电脑上打开。", "response-too-large", uncertain)
        if (body.contentLength() > limit) tooLarge()
        val output = ByteArrayOutputStream()
        body.byteStream().use { input ->
            val bytes = ByteArray(8192)
            while (true) {
                val n = input.read(bytes); if (n < 0) break
                if (output.size() + n > limit) tooLarge()
                output.write(bytes, 0, n)
            }
        }
        return output.toString(Charsets.UTF_8.name())
    }
}
data class MobileEventPage(val data: org.json.JSONObject, val limit: Int)
