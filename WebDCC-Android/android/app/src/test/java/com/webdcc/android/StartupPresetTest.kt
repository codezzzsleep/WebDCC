package com.webdcc.android

import org.junit.Assert.*
import org.junit.Test

class StartupPresetTest {
    private fun preset() = StartupPreset.parse("http://example.test/?token=fixture-secret", "SESSION_1", "fixture-preset")!!
    @Test fun missingOrMalformedPresetsLeaveManualBindingAvailable() {
        assertNull(StartupPreset.parse("", "SESSION_1", "preset"))
        assertNull(StartupPreset.parse("http://example.test/", "SESSION_1", "preset"))
        assertNull(StartupPreset.parse("http://example.test/?token=x", "../wrong", "preset"))
        assertNull(StartupPreset.parse("http://example.test/?token=x", "SESSION_1", ""))
    }
    @Test fun presetSeparatesTheCleanServerFromTheAuthenticationUrlAndRedactsLogging() {
        val value = preset()
        assertEquals("http://example.test", value.origin)
        assertEquals("SESSION_1", value.sessionId)
        assertTrue(value.launchUrl.contains("token=fixture-secret"))
        assertFalse(value.toString().contains("fixture-secret"))
        assertFalse(value.toString().contains("?token="))
    }
    @Test fun freshInstallOrNewBuildPresetRebindsEvenWhenAnOldServerIsRemembered() {
        val value = preset()
        assertTrue(value.shouldBind(null, "http://old.test", true))
        assertTrue(value.shouldBind("older-preset", value.origin, true))
    }
    @Test fun rememberedCookieAvoidsRepeatedAuthenticationAndExpiredCookieCanRecover() {
        val value = preset()
        assertFalse(value.shouldBind(value.id, value.origin, true))
        assertTrue(value.shouldBind(value.id, value.origin, false))
    }
    @Test fun successfulManualServerSelectionIsNotSilentlyReplacedOnTheNextLaunch() {
        val value = preset()
        assertFalse(value.shouldBind(value.id, "http://chosen.test", true))
        assertFalse(value.shouldBind(value.id, "http://chosen.test", false))
    }
    @Test fun defaultDarkAppliesWithoutOverridingAnExplicitAppearanceChoice() {
        assertEquals(ThemeMode.DARK, startupTheme(null, true))
        assertEquals(ThemeMode.SYSTEM, startupTheme(null, false))
        assertEquals(ThemeMode.LIGHT, startupTheme("light", true))
        assertEquals(ThemeMode.SYSTEM, startupTheme("system", true))
        assertEquals(ThemeMode.DARK, startupTheme("dark", true))
    }
}
