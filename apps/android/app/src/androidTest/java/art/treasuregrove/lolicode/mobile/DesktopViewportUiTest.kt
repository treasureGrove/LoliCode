package art.treasuregrove.lolicode.mobile

import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplay
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplayList
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPhase
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerState
import art.treasuregrove.lolicode.mobile.data.RemoteAssistanceViewer
import art.treasuregrove.lolicode.mobile.ui.DesktopAssistanceViewer
import art.treasuregrove.lolicode.mobile.ui.LoliTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DesktopViewportUiTest {
    @get:Rule val compose = createComposeRule()

    @Test fun clipboardTracksControlAndDoesNotDiscardFailedDrafts() {
        val viewer = RemoteAssistanceViewer(InstrumentationRegistry.getInstrumentation().targetContext)
        val state = mutableStateOf(AssistanceViewerState(
            phase = AssistanceViewerPhase.CONNECTED, videoWidth = 1280, videoHeight = 720,
            controlEnabled = true, extendedControl = true, clipboardAvailable = true,
        ))
        compose.setContent {
            DisposableEffect(viewer) { onDispose(viewer::close) }
            LoliTheme { DesktopAssistanceViewer(viewer, state.value, "测试电脑", onDisconnect = {}) }
        }
        compose.onNodeWithTag("desktop_floating_toggle").performClick()
        compose.onNodeWithTag("desktop_panel_clipboard").performClick()
        val selection = compose.onNodeWithTag("desktop_clipboard_selection")
        selection.assertIsDisplayed().assertIsEnabled()
        compose.onNodeWithTag("desktop_clipboard_paste").assertIsEnabled()
        compose.runOnIdle { state.value = state.value.copy(clipboardBusy = true) }
        selection.assertIsNotEnabled()
        compose.runOnIdle { state.value = state.value.copy(clipboardAvailable = false, clipboardBusy = false) }
        selection.assertDoesNotExist()
        compose.onNodeWithTag("desktop_clipboard_unavailable").assertIsDisplayed()
        compose.runOnIdle { state.value = state.value.copy(clipboardAvailable = true) }
        compose.onNodeWithTag("desktop_open_keyboard").performClick()
        val draft = "x".repeat(80) + "\n第二行"
        val field = compose.onNodeWithTag("desktop_keyboard_text")
        field.performTextInput(draft)
        compose.onNodeWithTag("desktop_keyboard_send").assertTextContains("粘贴").performClick()
        // This fixture has no real connection. A rejected transfer must leave the draft intact.
        field.assertTextContains(draft)
        compose.runOnIdle { state.value = state.value.copy(controlEnabled = false) }
        field.assertDoesNotExist()
        compose.onNodeWithTag("desktop_open_keyboard").assertIsNotEnabled()
    }

    @Test fun supportsReadOnlyZoomAndResetsOnFitAndDisplayChange() {
        val viewer = RemoteAssistanceViewer(InstrumentationRegistry.getInstrumentation().targetContext)
        val displays = AssistanceDisplayList(
            listOf(AssistanceDisplay("1", 1280, 720), AssistanceDisplay("2", 1280, 720)), selected = "1",
        )
        val state = mutableStateOf(AssistanceViewerState(
            phase = AssistanceViewerPhase.CONNECTED, videoWidth = 1280, videoHeight = 720, displays = displays,
        ))
        compose.setContent {
            DisposableEffect(viewer) { onDispose(viewer::close) }
            LoliTheme { DesktopAssistanceViewer(viewer, state.value, "测试电脑", onDisconnect = {}) }
        }
        val frame = compose.onNodeWithTag("remote_desktop_frame")
        val fit = compose.onNodeWithTag("desktop_zoom_fit")
        val initial = frame.getUnclippedBoundsInRoot()
        val touch = compose.onNodeWithTag("desktop_touch_surface")
        val viewOnly = compose.onNodeWithTag("desktop_zoom_surface")
        fun zoom(surface: SemanticsNodeInteraction) {
            surface.performTouchInput {
                down(0, center - Offset(width * 0.1f, 0f))
                down(1, center + Offset(width * 0.1f, 0f))
                updatePointerTo(0, center - Offset(width * 0.25f, 0f))
                moveTo(1, center + Offset(width * 0.25f, 0f))
                up(0)
                up(1)
            }
            fit.assertIsDisplayed()
        }
        touch.assertDoesNotExist()
        zoom(viewOnly)
        touch.assertDoesNotExist()
        fit.performClick().assertDoesNotExist()
        assertEquals(initial, frame.getUnclippedBoundsInRoot())

        compose.runOnIdle { state.value = state.value.copy(controlEnabled = true) }
        viewOnly.assertDoesNotExist()
        zoom(touch)
        compose.runOnIdle { state.value = state.value.copy(displays = displays.copy(selected = "2")) }
        fit.assertDoesNotExist()
        assertEquals(initial, frame.getUnclippedBoundsInRoot())
    }
}
