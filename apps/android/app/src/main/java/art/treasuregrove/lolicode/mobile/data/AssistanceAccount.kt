package art.treasuregrove.lolicode.mobile.data

import art.treasuregrove.lolicode.mobile.protocol.AccountDevice
import art.treasuregrove.lolicode.mobile.protocol.DeviceIdentity
import art.treasuregrove.lolicode.mobile.protocol.canonicalBytes
import art.treasuregrove.lolicode.mobile.protocol.encodeBase64
import art.treasuregrove.lolicode.mobile.protocol.hkdfSha256
import art.treasuregrove.lolicode.mobile.protocol.long
import art.treasuregrove.lolicode.mobile.protocol.string
import art.treasuregrove.lolicode.mobile.protocol.validDeviceId
import java.net.URI
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

class DesktopAssistanceConnection(
    val server: String,
    val invite: String,
    val room: String,
    val ticket: String,
) {
    override fun toString() = "DesktopAssistanceConnection(room=[redacted], credentials=[redacted])"
}

data class DesktopAssistanceRequest(
    val requestId: String,
    val host: AccountDevice,
    val status: String,
    val expiresAt: Long,
    val connection: DesktopAssistanceConnection?,
)

data class DesktopAssistanceDirectory(
    val devices: List<AccountDevice>,
    val request: DesktopAssistanceRequest?,
)

data class DesktopAssistanceState(
    val directory: DesktopAssistanceDirectory? = null,
    val unavailable: Boolean = false,
)

internal fun AccountDevice.sameAssistanceIdentity(other: AccountDevice) =
    deviceId == other.deviceId && kind == other.kind && publicKey == other.publicKey && fingerprint == other.fingerprint

internal fun parseAssistanceDirectory(
    value: JsonObject,
    session: DeviceSession,
    identity: DeviceIdentity,
    requested: DesktopAssistanceRequest?,
    now: Long = System.currentTimeMillis(),
): DesktopAssistanceDirectory {
    val phone = AccountDevice.parse(value.assistanceObject("device"))
    require(phone.kind == "phone" && phone.sameAssistanceIdentity(session.device)) { "远程桌面设备身份不符" }
    val devices = value.assistanceArray("devices", 32).map {
        AccountDevice.parse(it as? JsonObject ?: error("电脑设备资料无效"))
    }
    require(devices.all { it.kind == "desktop" } && devices.map { it.deviceId }.distinct().size == devices.size) {
        "远程桌面设备列表无效"
    }
    val requests = value.assistanceArray("requests", 64)
    val expected = requested?.let { local ->
        requests.filterIsInstance<JsonObject>().filter { it.string("requestId") == local.requestId }
    }.orEmpty()
    require(expected.size <= 1) { "远程桌面连接请求重复" }
    val approved = requested?.let { local ->
        expected.singleOrNull()?.takeIf { it.long("expiresAt") > now }?.let {
            parseAssistanceRequest(it, session, identity, local.host, local.requestId, now)
        }
    }
    return DesktopAssistanceDirectory(devices, approved)
}

internal fun parseAssistanceRequest(
    value: JsonObject,
    session: DeviceSession,
    identity: DeviceIdentity,
    expectedHost: AccountDevice,
    expectedId: String? = null,
    now: Long = System.currentTimeMillis(),
): DesktopAssistanceRequest {
    val id = value.string("requestId")
    val account = value.string("accountId")
    val host = AccountDevice.parse(value.assistanceObject("host"))
    val viewer = AccountDevice.parse(value.assistanceObject("viewer"))
    val status = value.string("status")
    val expiry = value.long("expiresAt")
    require(validDeviceId(id) && (expectedId == null || expectedId == id) && account == session.accountId &&
        host.kind == "desktop" && host.sameAssistanceIdentity(expectedHost) && viewer.kind == "phone" &&
        viewer.sameAssistanceIdentity(session.device) && viewer.publicKey == identity.publicKeySpki &&
        viewer.fingerprint == identity.fingerprint && viewer.deviceId != host.deviceId && viewer.fingerprint != host.fingerprint &&
        expiry > now && expiry - now <= 150_000 && status in setOf("pending", "approved", "rejected")) {
        "远程桌面连接请求与本机身份不符"
    }
    val challenge = canonicalBytes(value.string("challenge"), 32, 32)
    val grant = value["connection"]
    if (status != "approved") {
        require(grant == null && (expectedId != null || status == "pending")) { "远程桌面授权状态无效" }
        return DesktopAssistanceRequest(id, host, status, expiry, null)
    }
    require(expectedId != null && grant is JsonObject && grant.string("role") == "viewer") { "远程桌面授权角色无效" }
    val room = grant.string("room")
    val ticket = grant.string("ticket")
    val server = grant.string("server")
    require(room.matches(Regex("[0-9a-f]{64}")) && server.length <= 512) { "远程桌面信令地址无效" }
    val uri = URI(server)
    require(uri.scheme == "wss" && !uri.host.isNullOrBlank() && !uri.rawPath.isNullOrBlank() && uri.rawPath != "/" &&
        uri.userInfo == null && uri.rawQuery == null && uri.rawFragment == null) { "远程桌面信令必须使用 WSS" }
    val ticketParts = ticket.split('.')
    val ticketExpiry = ticketParts.getOrNull(1)?.toLongOrNull()
    require(ticketParts.size == 3 && ticketParts[0] == "lcr1" && ticketExpiry != null &&
        ticketParts[1] == ticketExpiry.toString() && ticketExpiry > now / 1000 && ticketExpiry == expiry / 1000) {
        "远程桌面授权票据无效或已过期"
    }
    canonicalBytes(ticketParts[2], 32, 32)
    val transcript = listOf("lolicode-remote-assistance-account/1", account, id, room, host.deviceId,
        host.fingerprint, viewer.deviceId, viewer.fingerprint).joinToString("\n")
    val secret = identity.sharedSecret(host.publicKey)
    val key = try { hkdfSha256(secret, challenge, transcript.toByteArray(Charsets.UTF_8)) } finally { secret.fill(0) }
    val invite = try { "lcra1.${encodeBase64(key)}" } finally { key.fill(0) }
    return DesktopAssistanceRequest(id, host, status, expiry, DesktopAssistanceConnection(server, invite, room, ticket))
}

private fun JsonObject.assistanceObject(name: String) = this[name] as? JsonObject ?: error("远程桌面设备资料无效")

private fun JsonObject.assistanceArray(name: String, max: Int) =
    (this[name] as? JsonArray)?.also { require(it.size <= max) { "远程桌面列表超过上限" } } ?: error("远程桌面列表无效")
