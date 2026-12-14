package com.webdcc.android

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class MathMarkdownTest {
    @Test fun sharedWebSkillMathFixturesPreserveTexAndCode() {
        val source = javaClass.getResourceAsStream("/rich-content-fixtures.json")!!.bufferedReader().readText()
        val rows = JSONObject(source).getJSONArray("math")
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i); val prepared = prepareMathMarkdown(row.getString("text"))
            val values = prepared.expressions.values.toList()
            assertEquals(row.getString("name"), row.getJSONArray("tex").length(), values.size)
            for (j in values.indices) {
                assertEquals(row.getString("name"), row.getJSONArray("tex").getString(j), values[j].tex)
                assertEquals(row.getString("name"), row.getJSONArray("display").getBoolean(j), values[j].display)
            }
            if (values.isEmpty()) assertEquals(row.getString("text"), prepared.markdown)
        }
    }
    @Test fun substitutedMathRetainsExactSourceForCopyAndFallback() {
        val source = "答案 $" + "x_1=\\frac{a}{b}" + "$"
        val doc = prepareMathMarkdown(source); val math = doc.expressions.values.single()
        assertEquals("$" + "x_1=\\frac{a}{b}" + "$", math.source)
        assertTrue(doc.markdown.contains(doc.expressions.keys.single()))
        assertEquals(doc, prepareMathMarkdown(source))
    }
    @Test fun incompleteOrExcessiveExpressionsStayRecoverable() {
        assertNotNull(mathRenderProblem("{".repeat(70)+"x"+"}".repeat(70)))
        assertNotNull(mathRenderProblem("x".repeat(4097)))
        assertNotNull(mathRenderProblem("\\includegraphics{https://example.invalid/image}"))
        assertNotNull(mathRenderProblem("\\frac{1}{"))
        assertNull(mathRenderProblem("\\int_0^1 x\\,dx=\\frac{1}{2}"))
    }
    @Test fun nativeFormCardsRequireAValidSkillDeclaration() {
        val root = JSONObject(javaClass.getResourceAsStream("/rich-content-fixtures.json")!!.bufferedReader().readText())
        assertEquals("公式反馈", artifactFormTitle(root.getJSONObject("artifact").getString("valid")))
        val bad = root.getJSONObject("artifact").getJSONArray("invalid")
        for (i in 0 until bad.length()) assertNull(artifactFormTitle(bad.getString(i)))
        assertNull(artifactFormTitle("{\"type\":\"form\",\"title\":42,\"fields\":[]}"))
    }
    @Test fun offlineDiagramSurfaceCannotAccessServerOrLocalFiles() {
        assertEquals("diagram/diagram.js", diagramAssetPath("https://webdcc-diagram.invalid/diagram.js"))
        for (url in listOf("https://example.invalid/diagram.js", "https://webdcc-diagram.invalid/api/commands", "file:///etc/passwd", "https://webdcc-diagram.invalid/%2e%2e/secret", "https://webdcc-diagram.invalid/diagram.js?token=private")) assertNull(diagramAssetPath(url))
    }
    @Test fun standaloneSvgIsPreviewedButNestedExamplesAndPartialSvgRemainCode() {
        val svg = "<svg viewBox=\"0 0 10 10\">\n<rect width=\"10\" height=\"10\"/>\n</svg>"
        assertTrue(normalizeStandaloneSvg(svg).contains("```svg\n" + svg))
        val fenced = "````text\n" + svg + "\n````"
        assertEquals(fenced, normalizeStandaloneSvg(fenced))
        assertEquals("<svg>partial", normalizeStandaloneSvg("<svg>partial"))
        assertTrue(prepareMathMarkdown("```text\n```not-a-close\n" + "$" + "x" + "$" + "\n```").expressions.isEmpty())
        for (code in listOf("    $" + "x" + "$\n", "- ```text\n  $" + "x" + "$\n  ```")) {
            val result = prepareMathMarkdown(code)
            assertTrue(result.expressions.isEmpty()); assertEquals(code, result.markdown)
        }
    }
}
