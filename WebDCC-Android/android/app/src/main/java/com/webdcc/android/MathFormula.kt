package com.webdcc.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import ru.noties.jlatexmath.JLatexMathAndroid
import ru.noties.jlatexmath.JLatexMathDrawable

internal data class FormulaImage(val bitmap: Bitmap? = null, val error: String = "")
internal object FormulaCache {
    private val lock = Mutex()
    private val cache = object : LruCache<String, Bitmap>(12 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount }
    suspend fun render(context: Context, tex: String, pixels: Float, color: Int): FormulaImage = withContext(Dispatchers.Default) {
        mathRenderProblem(tex)?.let { return@withContext FormulaImage(error = it) }
        val key = "$pixels:$color:$tex"
        cache.get(key)?.let { return@withContext FormulaImage(it) }
        lock.withLock {
            cache.get(key)?.let { return@withLock FormulaImage(it) }
            try {
                JLatexMathAndroid.init(context)
                val drawable = JLatexMathDrawable.builder(tex).textSize(pixels.coerceIn(8f, 96f)).color(color).padding(2).align(JLatexMathDrawable.ALIGN_LEFT).build()
                val w = drawable.intrinsicWidth; val h = drawable.intrinsicHeight
                if (w !in 1..4096 || h !in 1..2048 || w.toLong() * h > 2_000_000L) return@withLock FormulaImage(error = "公式尺寸较大，请查看源码")
                val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                drawable.draw(Canvas(bitmap)); cache.put(key, bitmap); FormulaImage(bitmap)
            } catch (_: Exception) { FormulaImage(error = "公式尚未完整或当前命令无法排版") } catch (_: StackOverflowError) { FormulaImage(error = "公式嵌套较深，请查看源码") } catch (_: OutOfMemoryError) { cache.evictAll(); FormulaImage(error = "当前内存不足，请查看公式源码") }
        }
    }
}

@Composable internal fun formulaImage(expression: MathExpression, sizeSp: Float = 16f): FormulaImage? {
    val context = LocalContext.current.applicationContext
    val density = LocalDensity.current
    val pixels = with(density) { sizeSp.sp.toPx() }
    val color = MaterialTheme.colorScheme.onSurface.toArgb()
    return produceState<FormulaImage?>(null, expression.tex, pixels, color) { value = FormulaCache.render(context, expression.tex, pixels, color) }.value
}

@Composable internal fun DisplayFormula(expression: MathExpression) {
    val image = formulaImage(expression, 18f)
    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.fillMaxWidth()) {
        when {
            image?.bitmap != null -> { val bitmap = image.bitmap; val density = LocalDensity.current
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) { Image(bitmap.asImageBitmap(), expression.source, Modifier.size(with(density) { bitmap.width.toDp() }, with(density) { bitmap.height.toDp() })) }
            }
            image == null -> Text(expression.source, color = Muted, fontFamily = Mono, fontSize = 13.sp)
            else -> { Text(image.error, color = Muted, fontSize = 11.sp); CodeBlock(expression.source, "latex") }
        }
    }
}
