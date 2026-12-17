package art.treasuregrove.lolicode.mobile.ui

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.os.Build
import android.os.PersistableBundle
import android.view.View
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalView
import art.treasuregrove.lolicode.mobile.data.ClipboardAction
import art.treasuregrove.lolicode.mobile.data.ClipboardIssue
import art.treasuregrove.lolicode.mobile.data.RemoteAssistanceViewer
import kotlinx.coroutines.delay

@Composable
internal fun rememberDesktopClipboard(viewer: RemoteAssistanceViewer, available: Boolean): DesktopClipboard {
    val view = LocalView.current
    val clipboard = remember(viewer, view, available) { DesktopClipboard(viewer, view, available) }
    DisposableEffect(clipboard) { onDispose { clipboard.dispose() } }
    LaunchedEffect(clipboard, clipboard.notice) {
        if (clipboard.notice != null) {
            delay(4_000)
            clipboard.clearNotice()
        }
    }
    return clipboard
}

/** Only explicit transfer buttons touch Android's clipboard. Keyboard shortcuts stay on the PC. */
internal class DesktopClipboard(
    private val viewer: RemoteAssistanceViewer, private val view: View, val available: Boolean,
) {
    var notice by mutableStateOf<String?>(null)
        private set
    private var disposed = false
    private val foreground get() = !disposed && view.isAttachedToWindow && view.hasWindowFocus()
    private val system get() = checkNotNull(view.context.getSystemService(ClipboardManager::class.java))

    fun dispose() { disposed = true }
    fun clearNotice() { notice = null }

    fun sendLocal(paste: Boolean) {
        if (!available || !foreground) return
        // Do not coerce URIs, files, intents or images into strings.
        val text = runCatching { system.primaryClip?.getItemAt(0)?.text?.toString() }
            .getOrElse { notice = "无法读取本机剪贴板"; return }
        if (text.isNullOrEmpty()) {
            notice = "本机剪贴板中没有纯文本"
            return
        }
        run(if (paste) ClipboardAction.Paste else ClipboardAction.Write, text)
    }

    fun run(action: ClipboardAction, text: String? = null, onSuccess: () -> Unit = {}) {
        if (!available || !foreground) return
        notice = null
        viewer.requestClipboard(action, text) { reply ->
            if (!foreground) return@requestClipboard
            if (reply.issue != null) {
                notice = when (reply.issue) {
                    ClipboardIssue.Empty -> if (action == ClipboardAction.CopyRead) "未检测到选区文字。可在电脑上复制后点「电脑 → 本机」。" else "电脑剪贴板中没有纯文本"
                    ClipboardIssue.TooLarge -> "文字超过 12 KiB，请分段传输"
                    ClipboardIssue.Invalid -> "只支持不含空字符的纯文本"
                    ClipboardIssue.Denied -> "请确认远控权限和电脑前台窗口"
                    ClipboardIssue.Timeout -> "未收到回复，请先检查电脑再重试"
                    ClipboardIssue.Unavailable -> "操作未完成，请稍后重试"
                }
                return@requestClipboard
            }
            if (action.returnsText) {
                val saved = runCatching {
                    val clip = ClipData.newPlainText("远程桌面", checkNotNull(reply.text))
                    if (Build.VERSION.SDK_INT >= 33) {
                        clip.description.extras = PersistableBundle().apply {
                            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                        }
                    }
                    system.setPrimaryClip(clip)
                }
                if (saved.isFailure) {
                    notice = "无法写入本机剪贴板"
                    return@requestClipboard
                }
            }
            notice = when (action) {
                ClipboardAction.Read, ClipboardAction.CopyRead -> "已复制到本机剪贴板"
                ClipboardAction.Write -> "已写入电脑剪贴板"
                ClipboardAction.Paste -> "已向电脑发送粘贴指令"
                ClipboardAction.Copy -> "已向电脑发送复制指令"
                else -> "已发送快捷键"
            }
            onSuccess()
        }
    }
}
