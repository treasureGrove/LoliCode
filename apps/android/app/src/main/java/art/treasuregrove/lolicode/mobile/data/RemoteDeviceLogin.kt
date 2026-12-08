package art.treasuregrove.lolicode.mobile.data

import art.treasuregrove.lolicode.mobile.protocol.AccountDevice
import art.treasuregrove.lolicode.mobile.protocol.DeviceIdentity
import art.treasuregrove.lolicode.mobile.protocol.DeviceLoginSigner
import art.treasuregrove.lolicode.mobile.protocol.canonicalBytes
import art.treasuregrove.lolicode.mobile.protocol.string
import art.treasuregrove.lolicode.mobile.protocol.validDeviceId
import art.treasuregrove.lolicode.mobile.protocol.validDeviceLoginAlias
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

private val deviceLoginOrigin = "https://lolicode.com/api/remote-device/".toHttpUrl()
private val fingerprintPattern = Regex("^[a-f0-9]{64}$")
private val receiptPattern = Regex("^[A-Za-z0-9_.-]{1,4096}$")
internal const val remoteDeviceSignInAgain = "请退出后重新登录 LoliCode，再发起远控连接。"

internal fun validDeviceLoginReceipt(value: String) = value.matches(receiptPattern)

internal class DeviceLoginEnrollment(val receipt: String, val keyAlias: String) {
    init {
        require(validDeviceLoginReceipt(receipt) && validDeviceLoginAlias(keyAlias)) { "保存的设备登录凭据无效" }
    }

    fun toJson() = buildJsonObject { put("receipt", receipt); put("keyAlias", keyAlias) }
    override fun toString() = "DeviceLoginEnrollment([redacted])"

    companion object {
        fun parse(value: JsonObject) = DeviceLoginEnrollment(value.string("receipt"), value.string("keyAlias"))
    }
}

internal class DeviceLoginResult(val credential: ForumCredential, val enrollment: String) {
    override fun toString() = "DeviceLoginResult([redacted])"
}

internal class RemoteDeviceAuthorizationFailure(message: String) : IllegalStateException(message)

internal class RemoteDeviceLogin(
    private val base: HttpUrl = deviceLoginOrigin,
    private val profile: (String, String) -> AccountProfile = ForumIdentity()::profile,
    allowLocal: Boolean = false,
) {
    init {
        require(base == deviceLoginOrigin || (allowLocal && base.host in setOf("127.0.0.1", "localhost", "::1") &&
            base.username.isEmpty() && base.password.isEmpty() && base.query == null && base.fragment == null &&
            base.encodedPath == "/api/remote-device/")) { "设备登录服务地址无效" }
    }

    private val client = accountHttpClient()

    fun login(identification: String, password: String, signer: DeviceLoginSigner): DeviceLoginResult {
        require(identification.isNotBlank() && identification.length <= 320 && identification.none { it.isISOControl() } &&
            password.isNotEmpty() && password.toByteArray().size <= 4096) { "请输入有效的用户名或邮箱及密码" }
        val publicKey = signer.publicKey
        DeviceIdentity.parsePublic(publicKey)
        val nonce = challenge("login")
        val proof = signer.sign("lolicode-device-login-v1\n$nonce\n$publicKey")
        val response = post("login", buildJsonObject {
            put("identification", identification.trim())
            put("password", password)
            put("publicKey", publicKey)
            put("nonce", nonce)
            put("proof", proof)
        }, login = true)
        val accountId = response.string("userId")
        val token = response.string("token")
        val enrollment = receipt(response, "enrollment")
        require(validAccountId(accountId) && token.matches(Regex("^[A-Za-z0-9]{40}$"))) { "账号服务返回无效凭据" }
        val account = profile(accountId, token)
        require(account.id == accountId) { "账号身份与设备登录凭据不符" }
        return DeviceLoginResult(ForumCredential(account, token), enrollment)
    }

    fun authorize(
        credential: ForumCredential,
        enrollment: DeviceLoginEnrollment,
        host: AccountDevice,
        viewer: StoredIdentity,
        signer: DeviceLoginSigner,
    ): String = try {
        require(host.kind == "desktop" && validDeviceId(host.deviceId) && fingerprintPattern.matches(host.fingerprint) &&
            validDeviceId(viewer.deviceId) && fingerprintPattern.matches(viewer.identity.fingerprint) &&
            host.deviceId != viewer.deviceId) { "远程桌面设备身份无效" }
        val nonce = challenge("authorize")
        val proof = signer.sign(listOf("lolicode-device-authorize-v1", nonce, credential.account.id, host.deviceId,
            host.fingerprint, viewer.deviceId, viewer.identity.fingerprint).joinToString("\n"))
        val response = post("authorize", buildJsonObject {
            put("enrollment", enrollment.receipt)
            put("hostDeviceId", host.deviceId)
            put("hostFingerprint", host.fingerprint)
            put("viewerDeviceId", viewer.deviceId)
            put("viewerFingerprint", viewer.identity.fingerprint)
            put("nonce", nonce)
            put("proof", proof)
        }, bearer = credential.bearer)
        receipt(response, "grant")
    } catch (_: AccountExpired) {
        throw RemoteDeviceAuthorizationFailure(remoteDeviceSignInAgain)
    } catch (_: Exception) {
        throw RemoteDeviceAuthorizationFailure("无法获取设备远控授权，请稍后重试。")
    }

    private fun challenge(purpose: String): String {
        val response = post("challenge", buildJsonObject { put("purpose", purpose) })
        val nonce = (response["nonce"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        canonicalBytes(nonce, 32, 32)
        return nonce
    }

    private fun receipt(response: JsonObject, field: String): String {
        val value = (response[field] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        require(validDeviceLoginReceipt(value)) { "设备登录服务返回无效授权" }
        return value
    }

    private fun post(path: String, body: JsonObject, login: Boolean = false, bearer: String? = null): JsonObject {
        val url = base.newBuilder().addPathSegment(path).build()
        val request = Request.Builder().url(url).post(body.toString().toRequestBody(JSON_MEDIA))
        if (bearer != null) request.header("Authorization", "Bearer $bearer")
        return jsonRequest(client, request.build(), limit = 16 * 1024, login = login)
    }
}
