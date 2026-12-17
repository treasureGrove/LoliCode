package art.treasuregrove.lolicode.mobile.data

import kotlinx.serialization.json.*
import org.webrtc.RTCStats
import org.webrtc.RTCStatsReport
import kotlin.math.roundToInt

enum class AssistanceQuality(val wire: String, val label: String) {
    Auto("auto", "自动"), Cap1("1m", "1 Mbps"), Cap2("2m", "2 Mbps"), Cap4("4m", "4 Mbps"),
    Cap8("8m", "8 Mbps"), Cap12("12m", "12 Mbps"), Cap20("20m", "20 Mbps"), Cap30("30m", "30 Mbps");

    internal companion object {
        val legacy = listOf(Auto, Cap2, Cap4, Cap8)

        fun fromWire(value: JsonElement?) = entries.firstOrNull { JsonPrimitive(it.wire) == value }
    }
}

internal data class QualityReport(val mode: AssistanceQuality, val accepted: Boolean) {
    companion object {
        fun read(raw: String): QualityReport? = runCatching {
            read(Json.parseToJsonElement(raw).jsonObject)
        }.getOrNull()

        fun read(json: JsonObject): QualityReport? {
            if (json.keys != setOf("type", "mode", "accepted") || json["type"] != JsonPrimitive("stream-quality")) return null
            val mode = AssistanceQuality.fromWire(json["mode"]) ?: return null
            val accepted = json["accepted"] as? JsonPrimitive ?: return null
            if (accepted.isString) return null
            return QualityReport(mode, accepted.booleanOrNull ?: return null)
        }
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

enum class AssistanceHostVideoLimit(val wire: String) {
    Cpu("cpu"), Bandwidth("bandwidth"), Other("other"), None("none"),
}

data class AssistanceHostVideoStats(
    val captureFps: Int?,
    val encodeFps: Int?,
    val limit: AssistanceHostVideoLimit?,
) {
    internal companion object {
        fun read(frame: JsonObject): AssistanceHostVideoStats? {
            if (frame.keys != setOf("type", "captureFps", "encodeFps", "limit") ||
                frame["type"] != JsonPrimitive("host-video-stats")) return null
            val rawCapture = frame.getValue("captureFps")
            val rawEncode = frame.getValue("encodeFps")
            val rawLimit = frame.getValue("limit")
            val captureFps = fps(rawCapture)
            val encodeFps = fps(rawEncode)
            val limit = AssistanceHostVideoLimit.entries.firstOrNull { rawLimit == JsonPrimitive(it.wire) }
            if ((captureFps == null && rawCapture != JsonNull) || (encodeFps == null && rawEncode != JsonNull) ||
                (limit == null && rawLimit != JsonNull)) return null
            return AssistanceHostVideoStats(captureFps, encodeFps, limit)
        }

        private fun fps(raw: JsonElement): Int? =
            (raw as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull?.takeIf { it in 0..240 }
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
    val lastPacketMs: Double? = null,
    val transportId: String? = null,
)

internal data class AssistanceNetworkSample(val path: AssistanceViewerPath?, val metrics: AssistanceStreamStats)

internal class AssistanceStreamSync {
    private var nextRequestMs: Long? = null

    fun reset() { nextRequestMs = null }

    fun poll(nowMs: Long, connected: Boolean, quality: AssistanceQuality?): String? {
        if (!connected || quality != null) {
            reset()
            return null
        }
        // Give the normal announcement a full poll interval after each connection.
        val next = nextRequestMs
        if (next == null) {
            nextRequestMs = nowMs + 2_000
            return null
        }
        if (nowMs < next) return null
        nextRequestMs = nowMs + 4_000
        return "stream-sync-v1"
    }
}

private const val maxSampleIntervalUs = 30_000_000.0
private val auxiliaryVideoCodecs = setOf("video/rtx", "video/red", "video/ulpfec", "video/flexfec", "video/flexfec-03")

internal class AssistanceStatsSampler {
    private var previous: InboundAssistanceVideo? = null
    private var streams = emptyMap<String, InboundAssistanceVideo>()
    private var reportTimeUs = Double.NEGATIVE_INFINITY

    fun reset() {
        previous = null
        streams = emptyMap()
        reportTimeUs = Double.NEGATIVE_INFINITY
    }

    fun sample(report: RTCStatsReport): AssistanceNetworkSample? {
        // getStats callbacks can finish after a newer poll.
        if (report.timestampUs <= reportTimeUs) return null
        if (report.timestampUs - reportTimeUs > maxSampleIntervalUs) reset()
        reportTimeUs = report.timestampUs

        // WebRTC can retain an old SSRC with far higher lifetime counters after a stream switch.
        val videos = report.statsMap.values.mapNotNull { inboundVideo(it, report) }
        val active = videos.maxWithOrNull(
            compareBy<InboundAssistanceVideo> { it.hasTrafficSince(streams[it.id]) }
                .thenBy { it.lastPacketMs }
                .thenBy { (it.fps ?: 0.0) > 0 }
                .thenBy { it.id == previous?.id }
                .thenBy { it.frames }
        )
        streams = videos.associateBy { it.id }
        val pairs = selectedPairs(report, active?.transportId)
        val metrics = sample(active, pairs.firstNotNullOfOrNull {
            (it.members["currentRoundTripTime"] as? Number)?.toDouble()
        })
        return AssistanceNetworkSample(selectedPath(report, pairs), metrics)
    }

    private fun InboundAssistanceVideo.hasTrafficSince(before: InboundAssistanceVideo?): Boolean =
        (frames ?: 0) > (before?.frames ?: 0) ||
            (bytes ?: 0) > (before?.bytes ?: 0) ||
            (received ?: 0) > (before?.received ?: 0)

    fun sample(current: InboundAssistanceVideo?, rttSeconds: Double?): AssistanceStreamStats {
        val before = previous?.takeIf {
            current != null && it.id == current.id && current.timestampUs > it.timestampUs &&
                current.timestampUs - it.timestampUs <= maxSampleIntervalUs
        }
        previous = current
        val elapsed = if (current != null && before != null) (current.timestampUs - before.timestampUs) / 1_000_000 else null
        val received = delta(current?.received, before?.received)
        // Late or duplicate packets can reduce the signed WebRTC packetsLost counter.
        val lost = if (current?.lost != null && before?.lost != null)
            (current.lost.toDouble() - before.lost).coerceAtLeast(0.0) else null
        val loss = if (received != null && lost != null && (received > 0 || lost > 0)) 1_000.0 * lost / (received.toDouble() + lost) else null
        val bytes = delta(current?.bytes, before?.bytes)
        val frames = delta(current?.frames, before?.frames)
        return AssistanceStreamStats(
            rttMs = bounded(rttSeconds?.times(1_000), 60_000),
            bitrateKbps = bounded(if (bytes != null && elapsed != null) bytes * 0.008 / elapsed else null, 1_000_000),
            lossPermille = bounded(loss, 1_000),
            jitterMs = bounded(current?.jitterSeconds?.times(1_000), 60_000),
            fps = bounded(if (frames != null && elapsed != null) frames / elapsed else null, 240) ?: bounded(current?.fps, 240),
        )
    }

    private fun delta(current: Long?, previous: Long?): Long? =
        if (current != null && previous != null && previous >= 0 && current >= previous) current - previous else null

    private fun bounded(value: Double?, max: Int): Int? = value?.takeIf { it in 0.0..max.toDouble() }?.roundToInt()
}

private fun inboundVideo(stats: RTCStats, report: RTCStatsReport): InboundAssistanceVideo? {
    val values = stats.members
    if (stats.type != "inbound-rtp" || (values["kind"] ?: values["mediaType"]) != "video") return null
    val codec = (values["codecId"] as? String)?.let(report.statsMap::get)
    if ((codec?.members?.get("mimeType") as? String)?.lowercase() in auxiliaryVideoCodecs) return null
    return InboundAssistanceVideo(
        id = "${stats.id}/${values["ssrc"]}", timestampUs = stats.timestampUs,
        bytes = (values["bytesReceived"] as? Number)?.toLong(),
        received = (values["packetsReceived"] as? Number)?.toLong(),
        lost = (values["packetsLost"] as? Number)?.toLong(),
        frames = (values["framesDecoded"] as? Number)?.toLong(),
        fps = (values["framesPerSecond"] as? Number)?.toDouble(),
        jitterSeconds = (values["jitter"] as? Number)?.toDouble(),
        lastPacketMs = (values["lastPacketReceivedTimestamp"] as? Number)?.toDouble()?.takeIf { it.isFinite() },
        transportId = values["transportId"] as? String,
    )
}

private fun selectedPairs(report: RTCStatsReport, videoTransportId: String?): List<RTCStats> {
    fun pair(transport: RTCStats): RTCStats? =
        (transport.members["selectedCandidatePairId"] as? String)?.let(report.statsMap::get)

    videoTransportId?.let(report.statsMap::get)?.let(::pair)?.let { return listOf(it) }
    return report.statsMap.values.filter { it.type == "transport" }.mapNotNull(::pair).distinctBy { it.id }
}

private fun selectedPath(report: RTCStatsReport, pairs: List<RTCStats>): AssistanceViewerPath? {
    val stats = report.statsMap
    val directTypes = setOf("host", "srflx", "prflx")
    var direct = false
    for (pair in pairs) {
        val local = (pair.members["localCandidateId"] as? String)?.let(stats::get)?.members?.get("candidateType")
        val remote = (pair.members["remoteCandidateId"] as? String)?.let(stats::get)?.members?.get("candidateType")
        if (local == "relay" || remote == "relay") return AssistanceViewerPath.RELAY
        if (local in directTypes && remote in directTypes) direct = true
    }
    return if (direct) AssistanceViewerPath.DIRECT else null
}
