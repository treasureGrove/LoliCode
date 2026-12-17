package art.treasuregrove.lolicode.mobile

import android.view.KeyEvent
import art.treasuregrove.lolicode.mobile.data.*
import art.treasuregrove.lolicode.mobile.ui.desktopEditShortcut
import org.junit.Assert.*
import org.junit.Test

class AssistanceClipboardTest {
    private val nonce = "abcdef0123456789abcdef0123456789"
    private val capability = "input-capabilities:clipboard-v1:$nonce"
    private val sample = "文本:😀\r\n\t  ::ok:末尾\n"

    @Test fun requiresANewCapabilityAfterAnyChangeToControl() {
        val empty = AssistanceControlGrant()
        assertEquals(empty, empty.receive(capability))
        val base = empty.receive("input-enabled")!!.receive("input-capabilities:drag,text")!!
        assertNull(base.clipboardNonce)
        assertNull(base.receive(capability + "0"))
        val full = base.receive(capability)!!
        assertEquals(nonce, full.clipboardNonce)
        assertTrue(full.extended)
        assertNull(full.available(connected = false, channelOpen = true).clipboardNonce)
        assertNull(full.available(connected = true, channelOpen = false).clipboardNonce)
        assertNull(full.receive("input-disabled")!!.clipboardNonce)
        assertNull(full.receive("input-enabled")!!.clipboardNonce)
    }

    @Test fun matchesDesktopFramesAndPreservesTheWholeText() {
        assertEquals("clipboard-v1:$nonce:17:paste:$sample", ClipboardRequest(nonce, 17, ClipboardAction.Paste).encode(sample))
        val request = ClipboardRequest(nonce, 18, ClipboardAction.CopyRead)
        assertEquals("clipboard-v1:$nonce:18:copyRead", request.encode(null))
        assertNull(request.encode(sample))
        assertNull(request.decode("clipboard-v1:$nonce:17:ok:$sample"))
        assertNull(request.decode("clipboard-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:18:ok:$sample"))
        assertEquals(sample, request.decode("clipboard-v1:$nonce:18:ok:$sample")!!.text)
        assertEquals(ClipboardIssue.Empty, request.decode(request.prefix + "empty")!!.issue)
        assertEquals(ClipboardIssue.Invalid, request.decode(request.prefix + "ok")!!.issue)
        assertEquals(ClipboardIssue.Invalid, request.decode(request.prefix + "ok:a\u0000")!!.issue)
        val write = ClipboardRequest(nonce, 19, ClipboardAction.Write)
        assertNull(write.encode(null))
        assertNull(write.decode(write.prefix + "ok:$sample")!!.text)
        assertNull(write.decode(write.prefix + "ok")!!.issue)
    }

    @Test fun boundsUnicodeByBytesAndRejectsMalformedText() {
        assertNull(clipboardTextIssue("界".repeat(4096)))
        assertNull(clipboardTextIssue("😀".repeat(3072)))
        assertEquals(ClipboardIssue.TooLarge, clipboardTextIssue("界".repeat(4097)))
        assertEquals(ClipboardIssue.Invalid, clipboardTextIssue("\ud800"))
        assertEquals(ClipboardIssue.Invalid, clipboardTextIssue("a\u0000b"))
        assertEquals(ClipboardIssue.Empty, clipboardTextIssue(""))
    }

    @Test fun hardwareEditingOnlySendsRemoteShortcuts() {
        assertEquals(ClipboardAction.Copy, desktopEditShortcut(KeyEvent.KEYCODE_C))
        assertEquals(ClipboardAction.Paste, desktopEditShortcut(KeyEvent.KEYCODE_V))
        assertEquals(ClipboardAction.SelectAll, desktopEditShortcut(KeyEvent.KEYCODE_A))
        assertEquals(ClipboardAction.Undo, desktopEditShortcut(KeyEvent.KEYCODE_Z))
        assertEquals(ClipboardAction.Redo, desktopEditShortcut(KeyEvent.KEYCODE_Y))
        assertNull(desktopEditShortcut(KeyEvent.KEYCODE_X))
    }
}
