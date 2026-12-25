package com.webdcc.android

import android.graphics.Color
import org.robolectric.RuntimeEnvironment
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FormulaRenderingTest {
    @Test fun nativeIntegralFractionAndMatrixProduceActualNonemptyBitmaps() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        for (tex in listOf("x^2", "\\int_0^1 x\\,dx=\\frac{1}{2}", "\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}")) {
            val result = FormulaCache.render(context, tex, 24f, Color.BLACK)
            assertEquals(tex, "", result.error); val bitmap = result.bitmap!!
            assertTrue(bitmap.width > 4 && bitmap.height > 4)
            var ink = 0
            for (y in 0 until bitmap.height) for (x in 0 until bitmap.width) if (Color.alpha(bitmap.getPixel(x, y)) > 32) ink++
            assertTrue("Rendered math must contain visible glyphs: $tex", ink > 10)
        }
    }
    @Test fun invalidMathFallsBackAndDoesNotBreakTheNextFormula() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        assertTrue(FormulaCache.render(context, "\\frac{1}{", 24f, Color.WHITE).error.isNotBlank())
        assertTrue(FormulaCache.render(context, "\\webdccUnknownCommand{x}", 24f, Color.WHITE).error.isNotBlank())
        val after = FormulaCache.render(context, "\\sqrt{2}", 24f, Color.WHITE)
        assertEquals("", after.error);assertNotNull(after.bitmap)
    }
}
