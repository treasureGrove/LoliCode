package art.treasuregrove.lolicode.mobile.data

import kotlinx.serialization.json.*
import kotlin.math.abs
import kotlin.math.max

data class AssistanceDisplay(val id: String, val width: Int, val height: Int) {
    val label: String get() = if (id == "all") "全部屏幕" else "屏幕 $id"

    internal fun matchesFrame(frameWidth: Int, frameHeight: Int): Boolean {
        if (frameWidth <= 0 || frameHeight <= 0) return false
        val horizontal = frameWidth.toLong() * height
        val vertical = frameHeight.toLong() * width
        // Encoding may scale to even dimensions, so compare aspect ratios with rounding tolerance.
        return abs(horizontal - vertical) <= max(horizontal, vertical) / 100 + 2L * max(width, height)
    }
}

data class AssistanceDisplayList(val displays: List<AssistanceDisplay>, val selected: String, val failed: Boolean = false) {
    internal val active: AssistanceDisplay? get() = displays.firstOrNull { it.id == selected }

    companion object {
        internal const val maxMessageBytes = 2048
        private val idPattern = Regex("(?:[1-9]|[12][0-9]|3[0-2]|all)")

        internal fun read(json: JsonObject): AssistanceDisplayList? {
            val required = setOf("type", "displays", "selected")
            if (json["type"] != JsonPrimitive("display-list") || json.keys - "failed" != required) return null
            val failed = json["failed"]?.let { if (it != JsonPrimitive(true)) return null else true } ?: false
            val selected = json.displayId("selected") ?: return null
            val list = json["displays"] as? JsonArray ?: return null
            if (list.size !in 1..33) return null
            val displays = list.map { entry ->
                val item = entry as? JsonObject ?: return null
                if (item.keys != setOf("id", "width", "height")) return null
                val id = item.displayId("id") ?: return null
                val width = item.displaySize("width") ?: return null
                val height = item.displaySize("height") ?: return null
                AssistanceDisplay(id, width, height)
            }
            if (displays.map { it.id }.distinct().size != displays.size || displays.none { it.id == selected }) return null
            return AssistanceDisplayList(displays, selected, failed)
        }

        private fun JsonObject.displayId(key: String): String? = (this[key] as? JsonPrimitive)
            ?.takeIf { it.isString }?.content?.takeIf(idPattern::matches)

        private fun JsonObject.displaySize(key: String): Int? = (this[key] as? JsonPrimitive)
            ?.takeUnless { it.isString }?.intOrNull?.takeIf { it in 1..65536 }
    }
}

enum class AssistanceDisplayNotice { Rejected, TimedOut }
