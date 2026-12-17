package art.treasuregrove.lolicode.mobile.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

enum class AssistanceCaptureResolution(val wire: String, val label: String) {
    P720("720p", "720p"), P1080("1080p", "1080p"), Original("original", "原始分辨率"),
}

data class AssistanceCaptureFormat(val resolution: AssistanceCaptureResolution, val fps: Int) {
    internal fun toRequest() = buildJsonObject {
        put("type", "stream-format-request")
        put("format", buildJsonObject {
            put("resolution", resolution.wire)
            put("fps", fps)
        })
    }
}

data class AssistanceCaptureSettings(val format: AssistanceCaptureFormat, val width: Int, val height: Int)

data class AssistanceStreamOptions(
    val bitrates: List<AssistanceQuality>,
    val formats: List<AssistanceCaptureFormat>,
    val current: AssistanceCaptureSettings?,
    val accepted: Boolean,
) {
    internal companion object {
        fun read(json: JsonObject): AssistanceStreamOptions? {
            if (json.keys != setOf("type", "bitrates", "formats", "current", "accepted") ||
                json["type"] != JsonPrimitive("stream-options")) return null
            val accepted = (json["accepted"] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull ?: return null
            val rawBitrates = json["bitrates"] as? JsonArray ?: return null
            val rawFormats = json["formats"] as? JsonArray ?: return null
            if (rawBitrates.size !in 1..8 || rawFormats.size > 12) return null
            val bitrates = rawBitrates.map { AssistanceQuality.fromWire(it) ?: return null }
            val formats = rawFormats.map {
                val format = it as? JsonObject ?: return null
                if (format.keys != setOf("resolution", "fps")) return null
                readFormat(format) ?: return null
            }
            if (bitrates.distinct().size != bitrates.size || formats.distinct().size != formats.size) return null
            val current = when (val raw = json["current"]) {
                JsonNull -> if (formats.isEmpty()) null else return null
                is JsonObject -> {
                    if (raw.keys != setOf("resolution", "fps", "width", "height")) return null
                    val format = readFormat(raw)?.takeIf { it in formats } ?: return null
                    val width = readInt(raw["width"])?.takeIf { it in 1..32_768 } ?: return null
                    val height = readInt(raw["height"])?.takeIf { it in 1..32_768 } ?: return null
                    AssistanceCaptureSettings(format, width, height)
                }
                else -> return null
            }
            return AssistanceStreamOptions(bitrates, formats, current, accepted)
        }

        private fun readFormat(json: JsonObject): AssistanceCaptureFormat? {
            val resolution = AssistanceCaptureResolution.entries.firstOrNull { json["resolution"] == JsonPrimitive(it.wire) }
                ?: return null
            val fps = readInt(json["fps"])?.takeIf { it in setOf(20, 30, 60, 144) } ?: return null
            return AssistanceCaptureFormat(resolution, fps)
        }

        private fun readInt(value: JsonElement?): Int? =
            (value as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull
    }
}
