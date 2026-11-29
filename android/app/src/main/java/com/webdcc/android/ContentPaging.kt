package com.webdcc.android

/** A single text layout is bounded by both characters and line count. The source stays intact. */
fun contentPageEnd(text: String, start: Int, maxChars: Int = 16_000, maxLines: Int = 180): Int {
    require(maxChars >= 2 && maxLines > 0)
    val from = start.coerceIn(0, text.length)
    var end = minOf(text.length, from + maxChars)
    var lines = 0
    for (i in from until end) if (text[i] == '\n' && ++lines >= maxLines) { end = i + 1; break }
    if (end < text.length && end > from && text[end - 1].isHighSurrogate() && text[end].isLowSurrogate()) end--
    return end
}
