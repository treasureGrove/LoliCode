package art.treasuregrove.lolicode.mobile

import android.view.KeyEvent
import androidx.compose.ui.geometry.Offset
import art.treasuregrove.lolicode.mobile.data.AssistanceCaptureFormat
import art.treasuregrove.lolicode.mobile.data.AssistanceCaptureResolution
import art.treasuregrove.lolicode.mobile.data.AssistanceCaptureSettings
import art.treasuregrove.lolicode.mobile.data.AssistanceControlGrant
import art.treasuregrove.lolicode.mobile.data.AssistanceCursorMode
import art.treasuregrove.lolicode.mobile.data.AssistanceCursorSelection
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplay
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplayList
import art.treasuregrove.lolicode.mobile.data.AssistanceHostVideoLimit
import art.treasuregrove.lolicode.mobile.data.AssistanceHostVideoStats
import art.treasuregrove.lolicode.mobile.data.AssistanceQuality
import art.treasuregrove.lolicode.mobile.data.AssistanceStatsSampler
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamOptions
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamStats
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerState
import art.treasuregrove.lolicode.mobile.data.InboundAssistanceVideo
import art.treasuregrove.lolicode.mobile.data.QualityReport
import art.treasuregrove.lolicode.mobile.data.validAssistanceText
import art.treasuregrove.lolicode.mobile.ui.DesktopKey
import art.treasuregrove.lolicode.mobile.ui.DesktopPoint
import art.treasuregrove.lolicode.mobile.ui.DesktopTwoFingerGesture
import art.treasuregrove.lolicode.mobile.ui.DesktopViewport
import art.treasuregrove.lolicode.mobile.ui.desktopFrame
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

    @Test fun keepsThePinchFocusOnTheSameRemotePixelAndExcludesBlackBars() {
        val fit = checkNotNull(desktopFrame(400f, 800f, 1920, 1080))
        val zoom = fit.zoomAt(DesktopViewport(), Offset(100f, 400f), Offset(130f, 400f), 2f)
        assertEquals(DesktopViewport(2f, Offset(130f, 0f)), zoom)
        assertEquals(desktopPoint(100f, 400f, 400, 800, 1920, 1080),
            desktopPoint(130f, 400f, 400, 800, 1920, 1080, zoom))
        assertNull(desktopPoint(130f, 100f, 400, 800, 1920, 1080, zoom))
        assertNull(desktopPoint(-1f, 400f, 400, 800, 1920, 1080, zoom))
        val moved = relativeDesktopPoint(DesktopPoint(0.25, 0.5), 80f, 0f, 400, 800, 1920, 1080, zoom)
        assertEquals(desktopPoint(210f, 400f, 400, 800, 1920, 1080, zoom), moved)
        assertEquals(desktopPoint(400f, 400f, 400, 800, 1920, 1080, zoom),
            relativeDesktopPoint(moved, 900f, 0f, 400, 800, 1920, 1080, zoom))
    }

    @Test fun keepsPortraitTouchAndZoomAlignedAboveTheTrackpad() {
        val bounds = checkNotNull(desktopFrame(1080f, 2400f, 1280, 720))
        val home = bounds.restingViewport(2.75f)
        val cutout = bounds.restingViewport(2.75f, safeTop = 169)
        assertEquals(389.0, bounds.transform(cutout).top, 0.01)
        val center = Offset(540f, 556.75f)
        assertEquals(DesktopPoint(0.5, 0.5), desktopPoint(center.x, center.y, 1080, 2400, 1280, 720, home))
        assertNull(desktopPoint(540f, 1600f, 1080, 2400, 1280, 720, home))
        val zoomed = bounds.zoomAt(home, center, center, 1.5f)
        assertEquals(DesktopPoint(0.5, 0.5), desktopPoint(center.x, center.y, 1080, 2400, 1280, 720, zoomed))
        assertEquals(DesktopViewport(), desktopFrame(2400f, 1080f, 1280, 720)!!.restingViewport(2.75f))
    }

    @Test fun clampsZoomAndPanToTheImageAndRestoresFitOnPinchIn() {
        val fit = checkNotNull(desktopFrame(400f, 400f, 1280, 1280))
        val edge = fit.zoomAt(DesktopViewport(), Offset.Zero, Offset(5000f, -5000f), 12f)
        assertEquals(DesktopViewport(5f, Offset(800f, -800f)), edge)
        assertEquals(DesktopPoint(0.0, 1.0), desktopPoint(0f, 400f, 400, 400, 1280, 1280, edge))
        assertEquals(DesktopPoint(0.1, 0.9), fit.visiblePointer(edge, DesktopPoint(0.5, 0.5)))
        assertEquals(DesktopPoint(0.2, 1.0), fit.visiblePointer(edge, DesktopPoint(0.2, 1.0)))
        assertEquals(DesktopViewport(), fit.zoomAt(edge, Offset.Zero, Offset.Zero, 0.1f))
    }

    @Test fun separatesPinchAndTwoFingerPanFromRemoteWheelTicks() {
        val fit = checkNotNull(desktopFrame(400f, 400f, 1280, 1280))
        fun gesture(start: DesktopViewport = DesktopViewport()) = DesktopTwoFingerGesture(
            fit, start, Offset(150f, 200f), Offset(250f, 200f), slop = 8f, wheelTick = 38f,
        )
        val wheel = gesture()
        assertEquals(0, wheel.update(Offset(148f, 222f), Offset(252f, 222f)))
        assertEquals(1, wheel.update(Offset(144f, 242f), Offset(256f, 242f)))
        assertEquals(-3, wheel.update(Offset(120f, 82f), Offset(280f, 82f)))
        assertEquals(DesktopViewport(), wheel.viewport)

        val pinch = gesture()
        assertEquals(0, pinch.update(Offset(100f, 250f), Offset(300f, 250f)))
        assertEquals(DesktopViewport(2f, Offset(0f, 50f)), pinch.viewport)
        val pan = gesture(pinch.viewport)
        assertEquals(0, pan.update(Offset(190f, 250f), Offset(290f, 250f)))
        assertEquals(DesktopViewport(2f, Offset(40f, 100f)), pan.viewport)
        assertEquals(0, pan.update(Offset(170f, 100f), Offset(210f, 100f)))
        assertEquals(DesktopViewport(), pan.viewport)
        assertEquals(0, pan.update(Offset(170f, 150f), Offset(210f, 150f)))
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
        val next = first.copy(timestampUs = 3_000_000.0, bytes = 260_000, received = 190, lost = 13, frames = 160, fps = 90.0)
        assertEquals(AssistanceStreamStats(30, 1000, 100, 4, 30), sampler.sample(next, 0.03))
        assertEquals(AssistanceStreamStats(jitterMs = 4, fps = 90), sampler.sample(next.copy(id = "video/43"), null))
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
        assertEquals(QualityReport(AssistanceQuality.Cap1, true),
            QualityReport.read("""{"type":"stream-quality","mode":"1m","accepted":true}"""))
        assertNull(QualityReport.read("""{"type":"stream-quality","mode":"40m","accepted":true}"""))
        assertNull(QualityReport.read("""{"type":"stream-quality","mode":"4m","accepted":"true"}"""))
        assertNull(QualityReport.read("""{"type":"stream-quality","mode":"4m","accepted":true,"video":"other"}"""))
    }

    @Test fun localCursorRequiresAnAcknowledgementForTheCurrentGrant() {
        val video = AssistanceCursorMode.Video
        val local = AssistanceCursorMode.Local
        val selection = AssistanceCursorSelection()
        assertNull(selection.pending(wantLocal = false))
        selection.acknowledge(local)
        assertFalse(selection.showsLocal(wantLocal = true))
        assertEquals(local, selection.pending(wantLocal = true))
        selection.sent(local)
        assertNull(selection.pending(wantLocal = true))
        assertFalse(selection.showsLocal(wantLocal = true)) // Legacy host never acknowledges.
        selection.acknowledge(local)
        assertTrue(selection.showsLocal(wantLocal = true))
        assertFalse(selection.showsLocal(wantLocal = false))

        selection.revoke()
        selection.acknowledge(local)
        assertFalse(selection.showsLocal(wantLocal = true))
        assertEquals(video, selection.pending(wantLocal = false))
        assertEquals(local, selection.pending(wantLocal = true)) // A coalesced regrant sends again.
        selection.sent(video)
        selection.acknowledge(local)
        assertFalse(selection.showsLocal(wantLocal = true))
        assertNull(selection.pending(wantLocal = false))
    }

    @Test fun readsStrictCursorModesAndNullableHostFrameMetrics() {
        fun parse(raw: String) = Json.parseToJsonElement(raw).jsonObject
        val local = """{"type":"cursor-mode","mode":"local"}"""
        assertEquals(local, AssistanceCursorMode.Local.toWire().toString())
        assertEquals(AssistanceCursorMode.Local, AssistanceCursorMode.read(parse(local)))
        assertEquals(AssistanceCursorMode.Video, AssistanceCursorMode.read(parse(local.replace("local", "video"))))
        assertNull(AssistanceCursorMode.read(parse(local.replace("local", "other"))))
        assertNull(AssistanceCursorMode.read(parse("""{"type":"cursor-mode","mode":"local","x":0}""")))

        val stats = """{"type":"host-video-stats","captureFps":60,"encodeFps":10,"limit":"cpu"}"""
        assertEquals(AssistanceHostVideoStats(60, 10, AssistanceHostVideoLimit.Cpu), AssistanceHostVideoStats.read(parse(stats)))
        assertEquals(AssistanceHostVideoStats(null, 240, null), AssistanceHostVideoStats.read(parse(
            """{"type":"host-video-stats","captureFps":null,"encodeFps":240,"limit":null}""")))
        assertNull(AssistanceHostVideoStats.read(parse(stats.replace("60", "241"))))
        assertNull(AssistanceHostVideoStats.read(parse(stats.replace("60", "\"60\""))))
        assertNull(AssistanceHostVideoStats.read(parse(stats.replace("60", "-1"))))
        assertNull(AssistanceHostVideoStats.read(parse(stats.replace("cpu", "unsupported"))))
        assertNull(AssistanceHostVideoStats.read(parse("""{"type":"host-video-stats","captureFps":null,"limit":null}""")))
    }

    @Test fun readsAdvertisedBitratesAndCaptureCombinationsWithoutExpandingThem() {
        val legacy = AssistanceViewerState()
        assertEquals(listOf("auto", "2m", "4m", "8m"), legacy.bitrateChoices.map { it.wire })

        val bitratesOnly = checkNotNull(streamOptions("""
            {"type":"stream-options","bitrates":["auto","1m","12m"],"formats":[],"current":null,"accepted":true}
        """))
        assertEquals(listOf("auto", "1m", "12m"), legacy.copy(streamOptions = bitratesOnly).bitrateChoices.map { it.wire })
        assertTrue(bitratesOnly.formats.isEmpty())
        assertNull(bitratesOnly.current)

        val capture = checkNotNull(streamOptions("""
            {"type":"stream-options","bitrates":["auto","1m"],
             "formats":[{"resolution":"720p","fps":60},{"resolution":"1080p","fps":30}],
             "current":{"resolution":"720p","fps":60,"width":1280,"height":720},"accepted":false}
        """))
        val selected = AssistanceCaptureFormat(AssistanceCaptureResolution.P720, 60)
        val requested = AssistanceCaptureFormat(AssistanceCaptureResolution.P1080, 30)
        assertEquals(listOf(selected, requested), capture.formats)
        assertEquals(AssistanceCaptureSettings(selected, 1280, 720), capture.current)
        assertFalse(capture.accepted)
        assertEquals("""{"type":"stream-format-request","format":{"resolution":"1080p","fps":30}}""",
            requested.toRequest().toString())
    }

    @Test fun rejectsDuplicateUnadvertisedAndInvalidCaptureOptions() {
        val offered = """{"resolution":"original","fps":144}"""
        val active = """{"resolution":"original","fps":144,"width":32768,"height":1}"""
        fun message(bitrates: String = """["auto","1m"]""", formats: String = "[$offered]", current: String = active) =
            """{"type":"stream-options","bitrates":$bitrates,"formats":$formats,"current":$current,"accepted":true}"""
        val options = checkNotNull(streamOptions(message()))
        assertEquals(32768, options.current?.width)
        assertEquals(144, options.current?.format?.fps)
        assertNull(streamOptions(message(bitrates = "[]")))
        assertNull(streamOptions(message(bitrates = """["auto","1m","1m"]""")))
        assertNull(streamOptions(message(bitrates = """["auto","40m"]""")))
        assertNull(streamOptions(message(formats = "[$offered,$offered]")))
        assertNull(streamOptions(message(formats = "[${List(13) { offered }.joinToString()}]")))
        assertNull(streamOptions(message(formats = "[]")))
        assertNull(streamOptions(message(current = "null")))
        assertNull(streamOptions(message(formats = """[{"resolution":"original","fps":"144"}]""")))
        assertNull(streamOptions(message(formats = """[{"resolution":"original","fps":120}]""")))
        assertNull(streamOptions(message(current = active.replace("32768", "32769"))))
        assertNull(streamOptions(message(current = active.replace("32768", "0"))))
        assertNull(streamOptions(message().replace("accepted\":true", "accepted\":\"true\"")))
    }

    @Test fun portraitTrackpadTwoFingerScrollNeverTriggersPinchZoom() {
        val fit = checkNotNull(desktopFrame(1080f, 1920f, 1920, 1080))
        val home = DesktopViewport()
        val gesture = DesktopTwoFingerGesture(
            fit = fit,
            start = home,
            first = Offset(400f, 1400f),
            second = Offset(500f, 1400f),
            slop = 8f,
            wheelTick = 38f,
            allowZoom = false,
        )
        // Slight natural finger spread + vertical drag should scroll without zooming.
        assertEquals(0, gesture.update(Offset(380f, 1410f), Offset(520f, 1410f)))
        assertEquals(home, gesture.viewport)
        val steps = gesture.update(Offset(380f, 1460f), Offset(520f, 1460f))
        assertTrue("Expected positive wheel steps", steps > 0)
        assertEquals(home, gesture.viewport)
    }

    private fun streamOptions(raw: String) = AssistanceStreamOptions.read(Json.parseToJsonElement(raw).jsonObject)
}
