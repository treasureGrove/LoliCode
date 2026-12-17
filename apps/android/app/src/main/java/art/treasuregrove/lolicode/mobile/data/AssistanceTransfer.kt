package art.treasuregrove.lolicode.mobile.data

import java.util.Base64
import kotlinx.serialization.json.*

internal const val transferChannelLabel = "remote-assistance-transfer-v1"
internal const val transferMaxBytes = 32 * 1024 * 1024
internal const val transferChunkBytes = 9216
internal const val transferIdleMs = 120_000L
internal const val transferFrameBytes = 16 * 1024
internal enum class TransferKind(val wire: String) { File("file"), Image("image") }
internal enum class TransferIssue(val wire: String, val message: String) {
    Denied("denied", "传输权限已失效"),
    Unavailable("unavailable", "传输失败，请检查连接或文件访问权限"),
    Cancelled("cancelled", "已取消传输"),
    TooLarge("tooLarge", "文件超过 32 MiB 或图片尺寸过大"),
    Invalid("invalid", "文件名、图片或传输数据无效"),
    Empty("empty", "文件为空或剪贴板中没有图片"),
    Timeout("timeout", "等待传输超时，请重试"),
}
internal class TransferFailure(val issue: TransferIssue, val remote: Boolean = false) : Exception(issue.message)
internal fun invalidTransfer(): Nothing = throw TransferFailure(TransferIssue.Invalid)

internal data class TransferOffer(val name: String, val size: Int) {
    init {
        if (name.length !in 1..180 || name == "." || name == ".." || name.any { it.isISOControl() || it in "/\\:*?\"<>|" } ||
            name.endsWith('.') || name.endsWith(' ') || name.isBlank() ||
            runCatching { name.encodeToByteArray(throwOnInvalidSequence = true) }.isFailure) invalidTransfer()
        if (size == 0) throw TransferFailure(TransferIssue.Empty)
        if (size < 0) invalidTransfer()
        if (size > transferMaxBytes) throw TransferFailure(TransferIssue.TooLarge)
    }
}

internal fun validateTransferImage(width: Int, height: Int) {
    if (width <= 0 || height <= 0) invalidTransfer()
    if (width > 8192 || height > 8192 || width.toLong() * height > 16_777_216)
        throw TransferFailure(TransferIssue.TooLarge)
}

/** Every response belongs to one operation and one grant, even on a reused data channel. */
internal class TransferCodec(private val grant: String, private val id: Int, private val kind: TransferKind) {
    init { require(grant.matches(Regex("[0-9a-f]{32}")) && id in 1..999_999_999) }

    private fun frame(type: String, fields: JsonObjectBuilder.() -> Unit = {}) = buildJsonObject {
        put("type", type)
        put("grant", grant)
        put("id", id)
        fields()
    }.toString().encodeToByteArray()

    fun get() = frame("get") { put("kind", kind.wire) }
    fun ready() = frame("ready")
    fun done() = frame("done")
    fun error(issue: TransferIssue) = frame("error") { put("code", issue.wire) }
    fun offer(file: TransferOffer) = frame("offer") {
        put("kind", kind.wire)
        put("name", file.name)
        put("size", file.size)
    }
    fun chunk(index: Int, bytes: ByteArray) = frame("chunk") {
        put("index", index)
        put("data", Base64.getEncoder().encodeToString(bytes))
    }

    private fun JsonObject.text(key: String): String =
        (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content ?: invalidTransfer()

    // Late frames from a cancelled operation can still be queued within SCTP.
    fun response(bytes: ByteArray, expected: String): JsonObject? {
        if (bytes.size !in 1..transferFrameBytes) invalidTransfer()
        val frame = try {
            Json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true)).jsonObject
        } catch (_: Exception) { invalidTransfer() }
        if (frame["grant"] != JsonPrimitive(grant) || frame["id"] != JsonPrimitive(id)) return null
        val type = frame.text("type")
        if (type == "error" && frame.size == 4) {
            val code = frame.text("code")
            throw TransferFailure(TransferIssue.entries.firstOrNull { it.wire == code } ?: TransferIssue.Invalid, remote = true)
        }
        val fields = when (expected) {
            "offer" -> 6
            "chunk" -> 5
            "ready", "done" -> 3
            else -> invalidTransfer()
        }
        if (type != expected || frame.size != fields) invalidTransfer()
        return frame
    }

    fun readOffer(frame: JsonObject): TransferOffer {
        if (frame.text("kind") != kind.wire) invalidTransfer()
        val size = (frame["size"] as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull ?: invalidTransfer()
        return TransferOffer(frame.text("name"), size)
    }

    fun readChunk(frame: JsonObject, index: Int, remaining: Int): ByteArray {
        if (frame["index"] != JsonPrimitive(index) || remaining <= 0) invalidTransfer()
        val text = frame.text("data")
        val expected = remaining.coerceAtMost(transferChunkBytes)
        if (text.length != (expected + 2) / 3 * 4) invalidTransfer()
        val bytes = try { Base64.getDecoder().decode(text) } catch (_: IllegalArgumentException) { invalidTransfer() }
        if (bytes.size != expected || Base64.getEncoder().encodeToString(bytes) != text) invalidTransfer()
        return bytes
    }
}
