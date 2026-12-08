package art.treasuregrove.lolicode.mobile.data

import kotlinx.serialization.json.*
import kotlin.math.roundToInt

enum class AssistanceQuality(val wire: String, val label: String) {
    Auto("auto", "自动"), Cap2("2m", "2 Mbps"), Cap4("4m", "4 Mbps"), Cap8("8m", "8 Mbps"),
}

internal data class QualityReport(val mode: AssistanceQuality, val accepted: Boolean) {
    companion object {
        fun read(raw: String): QualityReport? = runCatching {
            val json = Json.parseToJsonElement(raw).jsonObject
            if (json.keys != setOf("type", "mode", "accepted") || json["type"] != JsonPrimitive("stream-quality")) return null
            val mode = AssistanceQuality.entries.firstOrNull { json["mode"] == JsonPrimitive(it.wire) } ?: return null
            val accepted = json["accepted"] as? JsonPrimitive ?: return null
            if (accepted.isString) return null
            QualityReport(mode, accepted.booleanOrNull ?: return null)
        }.getOrNull()
    }
}

data class AssistanceStreamStats(
    val rttMs: Int? = null,
    val bitrateKbps: Int? = null,
    val lossPermille: Int? = null,
    val jitterMs: Int? = null,
    val fps: Int? = null,
) {
    internal fun toWire(): JsonObject = buildJsonObject {
        put("type", "stream-stats")
        put("rttMs", rttMs)
        put("bitrateKbps", bitrateKbps)
        put("lossPermille", lossPermille)
        put("jitterMs", jitterMs)
        put("fps", fps)
    }
}

internal data class InboundAssistanceVideo(
    val id: String,
    val timestampUs: Double,
    val bytes: Long?,
    val received: Long?,
    val lost: Long?,
    val frames: Long?,
    val fps: Double?,
    val jitterSeconds: Double?,
)

internal class AssistanceStatsSampler {
    private var previous: InboundAssistanceVideo? = null

    fun reset() { previous = null }

    fun sample(current: InboundAssistanceVideo?, rttSeconds: Double?): AssistanceStreamStats {
        val before = previous?.takeIf { current != null && it.id == current.id && current.timestampUs > it.timestampUs }
        previous = current
        val elapsed = if (current != null && before != null) (current.timestampUs - before.timestampUs) / 1_000_000 else null
        val received = delta(current?.received, before?.received)
        val lost = delta(current?.lost, before?.lost)
        val loss = if (received != null && lost != null && (received > 0 || lost > 0)) 1_000.0 * lost / (received.toDouble() + lost) else null
        val bytes = delta(current?.bytes, before?.bytes)
        val frames = delta(current?.frames, before?.frames)
        return AssistanceStreamStats(
            rttMs = bounded(rttSeconds?.times(1_000), 60_000),
            bitrateKbps = bounded(if (bytes != null && elapsed != null) bytes * 0.008 / elapsed else null, 1_000_000),
            lossPermille = bounded(loss, 1_000),
            jitterMs = bounded(current?.jitterSeconds?.times(1_000), 60_000),
            fps = bounded(current?.fps, 240) ?: bounded(if (frames != null && elapsed != null) frames / elapsed else null, 240),
        )
    }

    private fun delta(current: Long?, previous: Long?): Long? =
        if (current != null && previous != null && previous >= 0 && current >= previous) current - previous else null

    private fun bounded(value: Double?, max: Int): Int? = value?.takeIf { it in 0.0..max.toDouble() }?.roundToInt()
}
