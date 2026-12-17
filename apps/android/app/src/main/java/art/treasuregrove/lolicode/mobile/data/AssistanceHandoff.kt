package art.treasuregrove.lolicode.mobile.data

internal const val viewerResumeProtocol = "lolicode-viewer-resume-v1"

// Counts refer to sealed signals, not WebSocket frames. Never reseal on replay:
// both peers authenticate the original monotonically increasing signal number.
internal class AssistanceHandoff {
    private var token: String? = null
    private var sent = 0L
    private var bytes = 0
    private val history = ArrayDeque<String>()
    var received = 0L
        private set
    val enabled get() = token != null

    fun enable(value: String) {
        require(value.matches(Regex("[A-Za-z0-9_-]{43}")))
        token = value
    }

    fun credential() = checkNotNull(token)

    fun record(sealed: String) {
        if (!enabled) return
        sent++
        history.addLast(sealed)
        bytes += sealed.length // sealed frames contain ASCII only
        while (bytes > 65536 || history.size > 128) bytes -= history.removeFirst().length
    }

    fun delivered() { received++ }

    fun resume(nextToken: String, acknowledged: Long): List<String> {
        require(enabled && acknowledged in (sent - history.size)..sent)
        enable(nextToken)
        return history.takeLast((sent - acknowledged).toInt())
    }
}
