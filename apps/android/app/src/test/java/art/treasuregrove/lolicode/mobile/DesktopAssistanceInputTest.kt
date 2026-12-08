package art.treasuregrove.lolicode.mobile

import android.view.KeyEvent
import art.treasuregrove.lolicode.mobile.data.AssistanceControlGrant
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplay
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplayList
import art.treasuregrove.lolicode.mobile.data.AssistanceQuality
import art.treasuregrove.lolicode.mobile.data.AssistanceStatsSampler
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamStats
import art.treasuregrove.lolicode.mobile.data.InboundAssistanceVideo
import art.treasuregrove.lolicode.mobile.data.QualityReport
import art.treasuregrove.lolicode.mobile.data.validAssistanceText
import art.treasuregrove.lolicode.mobile.ui.DesktopKey
import art.treasuregrove.lolicode.mobile.ui.DesktopPoint
import art.treasuregrove.lolicode.mobile.ui.desktopKey
import art.treasuregrove.lolicode.mobile.ui.desktopHardwareKey
import art.treasuregrove.lolicode.mobile.ui.desktopMouseWheelStep
import art.treasuregrove.lolicode.mobile.ui.desktopPoint
import art.treasuregrove.lolicode.mobile.ui.relativeDesktopPoint
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Test

class DesktopAssistanceInputTest {
    @Test fun validatesAuthoritativeDisplayListsAndAllowsAResizeWithoutPixelEquality() {
        fun read(raw: String) = AssistanceDisplayList.read(Json.parseToJsonElement(raw).jsonObject)
        val displays = """[{"id":"1","width":1920,"height":1080},{"id":"2","width":1080,"height":1920},{"id":"all","width":3000,"height":1920}]"""
        val reported = checkNotNull(read("""{"type":"display-list","displays":$displays,"selected":"1"}"""))
        assertEquals("屏幕 1", reported.active?.label)
        assertEquals("全部屏幕", reported.displays.last().label)
        assertTrue(reported.active!!.matchesFrame(1280, 720))
        assertFalse(reported.active!!.matchesFrame(720, 1280))
        assertTrue(AssistanceDisplay("2", 1411, 794).matchesFrame(1280, 720))
        assertFalse(AssistanceDisplay("2", 1411, 794).matchesFrame(0, 720))
        assertTrue(checkNotNull(read("""{"type":"display-list","displays":$displays,"selected":"2","failed":true}""")).failed)
        assertNull(read("""{"type":"display-list","displays":$displays,"selected":"16"}"""))
        assertNull(read("""{"type":"display-list","displays":$displays,"selected":"01"}"""))
        assertNull(read("""{"type":"display-list","displays":$displays,"selected":"1","failed":false}"""))
        assertNull(read("""{"type":"display-list","displays":${displays.replace("\"2\"", "\"1\"")},"selected":"1"}"""))
        assertNull(read("""{"type":"display-list","displays":${displays.replace("1920", "65537")},"selected":"1"}"""))
        val maximum = ((1..32).map(Int::toString) + "all").joinToString(",", "[", "]") {
            """{"id":"$it","width":65536,"height":65536}"""
        }
        val fullReport = """{"type":"display-list","displays":$maximum,"selected":"32"}"""
        assertTrue(fullReport.length <= AssistanceDisplayList.maxMessageBytes)
        assertEquals(33, read(fullReport)?.displays?.size)
        assertNull(read(fullReport.replace("\"32\"", "\"33\"")))
        assertNull(read("""{"type":"display-list","displays":[],"selected":"1"}"""))
    }
    @Test fun mapsOnlyTheAspectFittedVideoFrame() {
        assertEquals(DesktopPoint(0.5, 0.5), desktopPoint(200f, 400f, 400, 800, 1920, 1080))
        assertEquals(DesktopPoint(0.0, 0.0), desktopPoint(0f, 287.5f, 400, 800, 1920, 1080))
        assertEquals(DesktopPoint(1.0, 1.0), desktopPoint(400f, 512.5f, 400, 800, 1920, 1080))
        assertNull(desktopPoint(200f, 100f, 400, 800, 1920, 1080))
        assertNull(desktopPoint(200f, 400f, 400, 800, 0, 0))
        assertNull(desktopPoint(100f, 250f, 1200, 500, 1080, 1920))
        assertNull(desktopPoint(Float.NaN, 250f, 1200, 500, 1080, 1920))
    }

    @Test fun mapsAsciiToTheWindowsKeyWhitelist() {
        assertEquals(DesktopKey("KeyQ"), desktopKey('q'))
        assertEquals(DesktopKey("KeyQ", shift = true), desktopKey('Q'))
        assertEquals(DesktopKey("Digit2", shift = true), desktopKey('@'))
        assertEquals(DesktopKey("Backslash", shift = true), desktopKey('|'))
        assertEquals(DesktopKey("Quote"), desktopKey('\''))
        assertEquals(DesktopKey("Space"), desktopKey(' '))
        assertNull(desktopKey('桌'))
        assertNull(desktopKey('\n'))
    }

    @Test fun movesRelativeToTheVisibleFrameAndClampsAtItsEdges() {
        val center = DesktopPoint(0.5, 0.5)
        assertEquals(DesktopPoint(0.75, 0.5), relativeDesktopPoint(center, 100f, 0f, 400, 800, 1920, 1080))
        assertEquals(DesktopPoint(0.0, 1.0), relativeDesktopPoint(center, -900f, 900f, 400, 800, 1920, 1080))
    }

    @Test fun requiresAFreshControlGrantForDragAndText() {
        val none = AssistanceControlGrant()
        val capabilities = "input-capabilities:drag,text"
        assertEquals(none, none.receive(capabilities))
        val basic = checkNotNull(none.receive("input-enabled"))
        assertTrue(basic.enabled)
        assertFalse(basic.extended)
        val extended = checkNotNull(basic.receive(capabilities))
        assertTrue(extended.extended)
        assertEquals(none, extended.receive("input-disabled"))
        assertEquals(basic, extended.receive("input-enabled"))
        assertNull(extended.receive("input-capabilities:other"))
    }

    @Test fun keepsAnEarlyControlGrantInactiveUntilThePeerAndChannelAreReady() {
        val none = AssistanceControlGrant()
        val early = checkNotNull(none.receive("input-enabled")).receive("input-capabilities:drag,text")!!
        assertEquals(none, early.available(connected = false, channelOpen = true))
        assertEquals(none, early.available(connected = true, channelOpen = false))
        assertEquals(AssistanceControlGrant(enabled = true, extended = true), early.available(connected = true, channelOpen = true))
        assertEquals(none, early.receive("input-disabled")?.available(connected = true, channelOpen = true))
    }

    @Test fun mapsSupportedHardwareInputAndLeavesAndroidSystemKeysLocal() {
        assertEquals(DesktopKey("KeyZ"), desktopHardwareKey(KeyEvent.KEYCODE_Y, 'z'.code, false))
        assertEquals(DesktopKey("Digit1", shift = true), desktopHardwareKey(KeyEvent.KEYCODE_1, '!'.code, true))
        assertEquals(DesktopKey("ArrowLeft", shift = true), desktopHardwareKey(KeyEvent.KEYCODE_DPAD_LEFT, 0, true))
        assertEquals(DesktopKey("Enter"), desktopHardwareKey(KeyEvent.KEYCODE_NUMPAD_ENTER, 0, false))
        assertNull(desktopHardwareKey(KeyEvent.KEYCODE_BACK, 0, false))
        assertNull(desktopHardwareKey(KeyEvent.KEYCODE_HOME, 0, false))
        assertNull(desktopHardwareKey(KeyEvent.KEYCODE_F1, 0, false))
        assertNull(desktopHardwareKey(KeyEvent.KEYCODE_UNKNOWN, '中'.code, false))
        assertEquals(1, desktopMouseWheelStep(-40f))
        assertEquals(-1, desktopMouseWheelStep(40f))
        assertEquals(0, desktopMouseWheelStep(Float.NaN))
        assertEquals(0, desktopMouseWheelStep(0f))
    }

    @Test fun acceptsBoundedPrintableUnicodeOnly() {
        assertTrue(validAssistanceText("远程输入 🎵"))
        assertTrue(validAssistanceText(" "))
        assertTrue(validAssistanceText("x".repeat(62) + "🎵"))
        for (text in listOf("", "x".repeat(63) + "🎵", "a\t", "a\u0000", "a\u001f", "a\u007f", "a\u009f", "a\u2028", "a\u2029",
            "\uD800", "\uDC00", "\uD800x")) {
            assertFalse(validAssistanceText(text))
        }
    }

    @Test fun derivesNetworkMetricsAndResetsOnStreamChange() {
        val sampler = AssistanceStatsSampler()
        val first = InboundAssistanceVideo("video/42", 1_000_000.0, 10_000, 100, 3, 100, null, 0.004)
        assertEquals(AssistanceStreamStats(rttMs = 26, jitterMs = 4), sampler.sample(first, 0.026))
        val next = first.copy(timestampUs = 3_000_000.0, bytes = 260_000, received = 190, lost = 13, frames = 160)
        assertEquals(AssistanceStreamStats(30, 1000, 100, 4, 30), sampler.sample(next, 0.03))
        assertEquals(AssistanceStreamStats(jitterMs = 4), sampler.sample(next.copy(id = "video/43"), null))
        sampler.reset()
        assertEquals(AssistanceStreamStats(jitterMs = 4, fps = 60), sampler.sample(next.copy(fps = 60.0), 61.0))
        val resetCounters = first.copy(timestampUs = 5_000_000.0, jitterSeconds = -1.0, fps = Double.NaN)
        assertEquals(AssistanceStreamStats(), sampler.sample(resetCounters, Double.POSITIVE_INFINITY))
        assertEquals("{\"type\":\"stream-stats\",\"rttMs\":null,\"bitrateKbps\":null,\"lossPermille\":null,\"jitterMs\":null,\"fps\":null}",
            AssistanceStreamStats().toWire().toString())
    }

    @Test fun readsOnlyExactBoundedQualityAnnouncements() {
        assertEquals(QualityReport(AssistanceQuality.Auto, true),
            QualityReport.read("""{"type":"stream-quality","mode":"auto","accepted":true}"""))
        assertEquals(QualityReport(AssistanceQuality.Cap4, false),
            QualityReport.read("""{"type":"stream-quality","mode":"4m","accepted":false}"""))
        assertNull(QualityReport.read("""{"type":"stream-quality","mode":"40m","accepted":true}"""))
        assertNull(QualityReport.read("""{"type":"stream-quality","mode":"4m","accepted":"true"}"""))
        assertNull(QualityReport.read("""{"type":"stream-quality","mode":"4m","accepted":true,"video":"other"}"""))
    }
}
