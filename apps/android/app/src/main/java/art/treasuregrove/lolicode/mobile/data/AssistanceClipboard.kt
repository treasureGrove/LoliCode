package art.treasuregrove.lolicode.mobile.data

internal const val clipboardPrefix = "clipboard-v1:"
internal const val clipboardCapability = "input-capabilities:$clipboardPrefix"
internal const val clipboardMaxBytes = 12 * 1024
internal const val clipboardFrameMaxBytes = clipboardMaxBytes + 80
private val grantPattern = Regex("[0-9a-f]{32}")

internal fun clipboardGrant(message: String): String? = if (message.startsWith(clipboardCapability))
    message.removePrefix(clipboardCapability).takeIf(grantPattern::matches) else null

internal enum class ClipboardAction(val wire: String, val returnsText: Boolean = false) {
    Read("read", true), CopyRead("copyRead", true), Write("write"), Paste("paste"),
    Copy("copy"), SelectAll("selectAll"), Undo("undo"), Redo("redo"),
}

internal enum class ClipboardIssue(val wire: String) {
    Empty("empty"), TooLarge("tooLarge"), Invalid("invalid"), Unavailable("unavailable"), Denied("denied"), Timeout("timeout"),
}

internal fun clipboardTextIssue(text: String): ClipboardIssue? {
    if (text.isEmpty()) return ClipboardIssue.Empty
    if (text.length > clipboardMaxBytes) return ClipboardIssue.TooLarge
    if ('\u0000' in text) return ClipboardIssue.Invalid
    val bytes = runCatching { text.encodeToByteArray(throwOnInvalidSequence = true) }.getOrNull()
        ?: return ClipboardIssue.Invalid
    return if (bytes.size > clipboardMaxBytes) ClipboardIssue.TooLarge else null
}

internal class ClipboardReply(val issue: ClipboardIssue? = null, val text: String? = null)

/** Only the fixed header is delimited. The entire suffix is UTF-8 plain text. */
internal class ClipboardRequest(val grant: String, val id: Int, private val action: ClipboardAction) {
    val prefix = "$clipboardPrefix$grant:$id:"

    fun encode(text: String?): String? {
        if (action == ClipboardAction.Write && text == null) return null
        if (text != null && ((action != ClipboardAction.Write && action != ClipboardAction.Paste) ||
                clipboardTextIssue(text) != null)) return null
        return prefix + action.wire + (text?.let { ":$it" } ?: "")
    }

    fun decode(message: String): ClipboardReply? {
        if (!message.startsWith(prefix) || message.length > clipboardFrameMaxBytes) return null
        val result = message.substring(prefix.length)
        if (action.returnsText && result.startsWith("ok:")) {
            val text = result.substring(3)
            clipboardTextIssue(text)?.let { return ClipboardReply(it) }
            return ClipboardReply(text = text)
        }
        if (!action.returnsText && result == "ok") return ClipboardReply()
        return ClipboardReply(ClipboardIssue.entries.find { it.wire == result } ?: ClipboardIssue.Invalid)
    }
}
