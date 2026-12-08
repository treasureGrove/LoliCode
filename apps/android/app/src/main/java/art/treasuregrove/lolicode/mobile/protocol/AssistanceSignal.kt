package art.treasuregrove.lolicode.mobile.protocol

import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

internal const val ASSISTANCE_SIGNAL_MAX_BYTES = 32 * 1024
private const val maxCipherBytes = 21_000
private const val domain = "lolicode-remote-assistance-v1"
private val random = SecureRandom()
private val inviteFormat = Regex("lcra1\\.([A-Za-z0-9_-]{43})")
internal val assistanceRoomFormat = Regex("[a-f0-9]{64}")
internal val assistanceTicketFormat = Regex("lcr1\\.[1-9][0-9]{9,12}\\.[A-Za-z0-9_-]{43}")

internal fun assistanceSignalUrl(input: String, allowLocal: Boolean): String {
    require(input.length <= 512)
    val uri = URI(input.trim())
    val scheme = when (uri.scheme?.lowercase()) {
        "https", "wss" -> "wss"
        "http", "ws" -> "ws"
        else -> error("invalid signaling scheme")
    }
    require(!uri.host.isNullOrBlank() && uri.userInfo == null && uri.rawQuery == null && uri.rawFragment == null)
    require(uri.port == -1 || uri.port in 1..65535)
    require(scheme == "wss" || (allowLocal && uri.host.lowercase() in setOf("localhost", "127.0.0.1")))
    val path = uri.rawPath?.takeUnless { it.isEmpty() || it == "/" } ?: "/signal"
    return "$scheme://${uri.rawAuthority}$path"
}

/** Matches the desktop's invite-based HKDF keys and per-direction AES-GCM sequence. */
internal class AssistanceSignalCipher private constructor(
    val inviteRoom: String,
    private val hostKey: ByteArray,
    private val viewerKey: ByteArray,
) {
    private var sent = 0L
    private var received = 0L

    fun seal(message: JsonObject): String {
        val payload = message.toString().toByteArray(Charsets.UTF_8)
        require(payload.size <= maxCipherBytes - 16)
        val nonce = ByteArray(12).also(random::nextBytes)
        val encrypted = cipher(Cipher.ENCRYPT_MODE, viewerKey, nonce, "viewer", sent + 1).doFinal(payload)
        sent++
        return buildJsonObject {
            put("type", "signal")
            put("nonce", encodeBase64(nonce))
            put("data", encodeBase64(encrypted))
        }.toString()
    }

    fun open(frame: JsonObject): JsonObject {
        require(frame.keys == setOf("type", "nonce", "data") && frame.string("type") == "signal")
        val nonce = canonicalBytes(frame.requiredString("nonce"), 12, 12)
        val encrypted = canonicalBytes(frame.requiredString("data"), 16, maxCipherBytes)
        val payload = cipher(Cipher.DECRYPT_MODE, hostKey, nonce, "host", received + 1).doFinal(encrypted)
        val decoded = Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(payload)).toString()
        val message = wireJson.parseToJsonElement(decoded).jsonObject
        received++
        return message
    }

    fun clear() {
        hostKey.fill(0)
        viewerKey.fill(0)
    }

    private fun cipher(mode: Int, key: ByteArray, nonce: ByteArray, role: String, sequence: Long): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
            updateAAD("$inviteRoom/$role/$sequence".toByteArray(Charsets.UTF_8))
        }

    companion object {
        fun parse(invite: String): AssistanceSignalCipher {
            val encoded = inviteFormat.matchEntire(invite.trim())?.groupValues?.get(1) ?: error("invalid invite")
            val secret = canonicalBytes(encoded, 32, 32)
            try {
                val salt = "$domain/invite".toByteArray(Charsets.UTF_8)
                fun derive(name: String) = hkdfSha256(secret, salt, "$domain/$name".toByteArray(Charsets.UTF_8))
                val room = derive("room").joinToString("") { "%02x".format(it) }
                return AssistanceSignalCipher(room, derive("host"), derive("viewer"))
            } finally {
                secret.fill(0)
            }
        }
    }
}

internal fun JsonObject.requiredString(name: String): String =
    (this[name] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: error("invalid signal field")
