package art.treasuregrove.lolicode.mobile.data

/** The PC must advertise support and acknowledge a local request on the current grant. */
data class AssistanceAudio(
    val available: Boolean = false,
    val pending: Boolean = false,
    val playing: Boolean = false,
    val failed: Boolean = false,
) {
    internal fun request() = if (available && !pending && !playing) copy(pending = true, failed = false) else this
    internal fun stop(failure: Boolean = false) = AssistanceAudio(available = available, failed = failure)

    internal fun response(message: String, nonce: String?): AssistanceAudio {
        if (message == "audio-capability-v1") return copy(available = true)
        if (!available || nonce == null || (!pending && !playing)) return this
        return when (message) {
            "audio-v1:$nonce:on" -> if (pending) copy(pending = false, playing = true) else this
            "audio-v1:$nonce:off" -> stop()
            "audio-v1:$nonce:error" -> stop(failure = true)
            else -> this
        }
    }
}
