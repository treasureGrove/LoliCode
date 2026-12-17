package art.treasuregrove.lolicode.mobile.ui

import android.view.KeyEvent
import androidx.compose.foundation.focusable
import androidx.compose.runtime.MutableState
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.isPrimaryPressed
import androidx.compose.ui.input.pointer.isSecondaryPressed
import androidx.compose.ui.input.pointer.isTertiaryPressed
import androidx.compose.ui.input.pointer.pointerInput
import art.treasuregrove.lolicode.mobile.data.RemoteAssistanceViewer
import art.treasuregrove.lolicode.mobile.data.ClipboardAction

internal fun desktopHardwareKey(keyCode: Int, unicode: Int, shift: Boolean): DesktopKey? {
    val code = when (keyCode) {
        KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
        KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
        KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
        KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
        KeyEvent.KEYCODE_DEL -> "Backspace"
        KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
        KeyEvent.KEYCODE_MOVE_HOME -> "Home"
        KeyEvent.KEYCODE_MOVE_END -> "End"
        KeyEvent.KEYCODE_PAGE_UP -> "PageUp"
        KeyEvent.KEYCODE_PAGE_DOWN -> "PageDown"
        KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
        KeyEvent.KEYCODE_TAB -> "Tab"
        KeyEvent.KEYCODE_ESCAPE -> "Escape"
        KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_HOME -> return null
        else -> null
    }
    return if (code != null) DesktopKey(code, shift) else if (unicode in 32..126) desktopKey(unicode.toChar()) else null
}

internal fun desktopEditShortcut(keyCode: Int): ClipboardAction? = when (keyCode) {
    KeyEvent.KEYCODE_A -> ClipboardAction.SelectAll
    KeyEvent.KEYCODE_C -> ClipboardAction.Copy
    KeyEvent.KEYCODE_V -> ClipboardAction.Paste
    KeyEvent.KEYCODE_Z -> ClipboardAction.Undo
    KeyEvent.KEYCODE_Y -> ClipboardAction.Redo
    else -> null
}

internal fun Modifier.desktopHardwareKeys(viewer: RemoteAssistanceViewer): Modifier = onPreviewKeyEvent {
    val event = it.nativeKeyEvent
    if (event.isAltPressed || event.isMetaPressed || event.isFunctionPressed || event.isSymPressed) {
        return@onPreviewKeyEvent false
    }
    if (event.isCtrlPressed) {
        val shortcut = desktopEditShortcut(event.keyCode) ?: return@onPreviewKeyEvent false
        if (event.isShiftPressed || !viewer.state.value.clipboardAvailable) return@onPreviewKeyEvent false
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) viewer.requestClipboard(shortcut)
        return@onPreviewKeyEvent true
    }
    val key = desktopHardwareKey(event.keyCode, event.unicodeChar, event.isShiftPressed) ?: return@onPreviewKeyEvent false
    when (event.action) {
        KeyEvent.ACTION_DOWN -> {
            if (event.repeatCount == 0) viewer.sendKey(key.code, key.shift)
            true
        }
        KeyEvent.ACTION_UP -> true
        else -> false
    }
}.focusable()

private data class DesktopMousePress(val button: String, val local: Offset, val remote: DesktopPoint)

internal fun desktopMouseWheelStep(deltaY: Float): Int = when {
    !deltaY.isFinite() -> 0
    deltaY < 0f -> 1
    deltaY > 0f -> -1
    else -> 0
}

internal fun Modifier.desktopMouse(
    viewer: RemoteAssistanceViewer, videoWidth: Int, videoHeight: Int, extended: Boolean,
    pointer: MutableState<DesktopPoint>, viewport: DesktopViewport,
): Modifier = pointerInput(viewer, videoWidth, videoHeight, extended, viewport) {
    val touchSlop = viewConfiguration.touchSlop
    awaitPointerEventScope {
        var press: DesktopMousePress? = null
        var lastWheel = 0L
        while (true) {
            val event = awaitPointerEvent()
            val change = event.changes.firstOrNull { it.type == PointerType.Mouse && !it.isConsumed } ?: continue
            val position = change.position
            val point = desktopPoint(position.x, position.y, size.width, size.height, videoWidth, videoHeight, viewport)
            if (point != null) pointer.value = point
            when (event.type) {
                PointerEventType.Press -> {
                    val buttons = event.buttons
                    val held = listOfNotNull(
                        "left".takeIf { buttons.isPrimaryPressed }, "right".takeIf { buttons.isSecondaryPressed },
                        "middle".takeIf { buttons.isTertiaryPressed },
                    ).singleOrNull()
                    press = if (press == null && point != null && held != null) DesktopMousePress(held, position, point) else null
                    if (point != null) change.consume()
                }
                PointerEventType.Release -> {
                    val start = press
                    press = null
                    if (start != null && point != null) {
                        if ((position - start.local).getDistance() <= touchSlop) viewer.sendClick(point.x, point.y, start.button)
                        else if (extended && start.button == "left") viewer.sendDrag(start.remote.x, start.remote.y, point.x, point.y)
                        change.consume()
                    }
                }
                PointerEventType.Move, PointerEventType.Enter -> {
                    if (point != null && press == null) viewer.sendMove(point.x, point.y)
                }
                PointerEventType.Scroll -> {
                    val step = desktopMouseWheelStep(change.scrollDelta.y)
                    if (point != null && step != 0 && (lastWheel == 0L || change.uptimeMillis - lastWheel >= 30L)) {
                        lastWheel = change.uptimeMillis
                        viewer.sendWheel(point.x, point.y, step)
                        change.consume()
                    }
                }
                PointerEventType.Exit -> press = null
                else -> Unit
            }
        }
    }
}
