package art.treasuregrove.lolicode.mobile

import art.treasuregrove.lolicode.mobile.data.*
import art.treasuregrove.lolicode.mobile.protocol.*
import java.net.InetAddress
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.*
import org.junit.Test

class RemoteDeviceLoginTest {
    private val fixture = AccountFixture()
    private val account = AccountProfile(fixture.request.accountId, "test", "Test user")
    private val token = "t".repeat(40)
    private val credential = ForumCredential(account, token)
    private val receipt = "device.enrollment.fixture"
    private val grant = "device.grant.fixture"
    private val local = StoredIdentity(fixture.phone.deviceId, fixture.identity)
    private val signer = TestSigner()

    @Test fun signedLoginAndAuthorizationUseDistinctChallengesAndExclusivelyLocalViewerIdentity() {
        val loginNonce = encodeBase64(ByteArray(32) { 1 })
        val authorizeNonce = encodeBase64(ByteArray(32) { 2 })
        server().use { server ->
            server.enqueue(reply("{\"nonce\":\"$loginNonce\"}"))
            server.enqueue(reply("{\"userId\":${account.id},\"token\":\"$token\",\"enrollment\":\"$receipt\"}"))
            server.enqueue(reply("{\"nonce\":\"$authorizeNonce\"}"))
            server.enqueue(reply("{\"grant\":\"$grant\"}"))
            val service = service(server)
            val result = service.login(" test ", "fixture password", signer)
            assertEquals(account, result.credential.account)
            assertEquals(receipt, result.enrollment)
            assertFalse(result.toString().contains(token))
            assertEquals(grant, service.authorize(result.credential, enrollment(), fixture.desktop, local, signer))

            val loginChallenge = server.next()
            assertEquals("/api/remote-device/challenge", loginChallenge.path)
            assertEquals(buildJsonObject { put("purpose", "login") }, loginChallenge.bodyJson())
            assertNull(loginChallenge.getHeader("Authorization"))
            val login = server.next()
            assertEquals("/api/remote-device/login", login.path)
            val loginBody = login.bodyJson()
            assertEquals(setOf("identification", "password", "publicKey", "nonce", "proof"), loginBody.keys)
            assertEquals("test", loginBody.string("identification"))
            assertEquals("fixture password", loginBody.string("password"))
            assertEquals(signer.publicKey, loginBody.string("publicKey"))
            assertEquals(loginNonce, loginBody.string("nonce"))
            assertTrue(signer.verifies("lolicode-device-login-v1\n$loginNonce\n${signer.publicKey}", loginBody.string("proof")))

            val authorizeChallenge = server.next()
            assertEquals("/api/remote-device/challenge", authorizeChallenge.path)
            assertEquals(buildJsonObject { put("purpose", "authorize") }, authorizeChallenge.bodyJson())
            val authorize = server.next()
            assertEquals("/api/remote-device/authorize", authorize.path)
            assertEquals("Bearer lc1.${account.id}.$token", authorize.getHeader("Authorization"))
            val body = authorize.bodyJson()
            assertEquals(setOf("enrollment", "hostDeviceId", "hostFingerprint", "viewerDeviceId", "viewerFingerprint", "nonce", "proof"), body.keys)
            assertEquals(fixture.desktop.deviceId, body.string("hostDeviceId"))
            assertEquals(fixture.desktop.fingerprint, body.string("hostFingerprint"))
            assertEquals(local.deviceId, body.string("viewerDeviceId"))
            assertEquals(local.identity.fingerprint, body.string("viewerFingerprint"))
            assertEquals(authorizeNonce, body.string("nonce"))
            assertEquals(receipt, body.string("enrollment"))
            val scope = "${account.id}\n${fixture.desktop.deviceId}\n${fixture.desktop.fingerprint}\n${local.deviceId}\n${local.identity.fingerprint}"
            assertTrue(signer.verifies("lolicode-device-authorize-v1\n$authorizeNonce\n$scope", body.string("proof")))
            assertFalse(signer.verifies("lolicode-device-authorize-v1\n$loginNonce\n$scope", body.string("proof")))
            assertFalse(body.toString().contains(token))
        }
    }

    @Test fun invalidOrExpiredAuthorizationNeverReturnsAGrant() {
        val nonce = encodeBase64(ByteArray(32))
        server().use { server ->
            server.enqueue(reply("{\"nonce\":\"$nonce\"}"))
            server.enqueue(reply("{}"))
            server.enqueue(reply("{\"nonce\":\"$nonce\"}"))
            server.enqueue(reply("{}", 401))
            val service = service(server)
            val missing = assertThrows(RemoteDeviceAuthorizationFailure::class.java) {
                service.authorize(credential, enrollment(), fixture.desktop, local, signer)
            }
            assertNotEquals(remoteDeviceSignInAgain, missing.message)
            val expired = assertThrows(RemoteDeviceAuthorizationFailure::class.java) {
                service.authorize(credential, enrollment(), fixture.desktop, local, signer)
            }
            assertEquals(remoteDeviceSignInAgain, expired.message)
            assertEquals(4, server.requestCount)
        }
    }

    @Test fun relayAddsGrantOnlyToTheSelectedHostsRequest() {
        server().use { server ->
            server.enqueue(reply("{}"))
            server.enqueue(reply("{}"))
            val relay = AccountRelay(server.url("/v2/").newBuilder().host("127.0.0.1").build(), allowLocal = true)
            val session = DeviceSession(account.id, "synthetic-device-ticket", fixture.now + 900_000, fixture.phone)
            relay.requestDesktopAssistance(session, fixture.desktop.deviceId, grant)
            relay.requestDesktopAssistance(session, fixture.desktop.deviceId)
            val authorized = server.next()
            assertEquals("/v2/remote/requests", authorized.path)
            assertEquals(buildJsonObject { put("hostDeviceId", fixture.desktop.deviceId); put("loginGrant", grant) }, authorized.bodyJson())
            assertEquals(buildJsonObject { put("hostDeviceId", fixture.desktop.deviceId) }, server.next().bodyJson())
        }
    }

    private fun enrollment() = DeviceLoginEnrollment(receipt, "lolicode.remote-device.login.00000000-0000-4000-8000-000000000001")
    private fun server() = MockWebServer().apply { start(InetAddress.getByName("127.0.0.1"), 0) }
    private fun service(server: MockWebServer) = RemoteDeviceLogin(
        base = server.url("/api/remote-device/").newBuilder().host("127.0.0.1").build(),
        profile = { id, returnedToken -> assertEquals(account.id, id); assertEquals(token, returnedToken); account },
        allowLocal = true,
    )

    private fun reply(body: String, status: Int = 200) = MockResponse().setResponseCode(status).setBody(body)
    private fun MockWebServer.next() = requireNotNull(takeRequest(2, TimeUnit.SECONDS))
    private fun RecordedRequest.bodyJson() = wireJson.parseToJsonElement(body.readUtf8()).jsonObject

    private class TestSigner : DeviceLoginSigner {
        private val pair = KeyPairGenerator.getInstance("EC").run {
            initialize(ECGenParameterSpec("secp256r1"))
            generateKeyPair()
        }
        override val publicKey = encodeBase64(pair.public.encoded)
        override fun sign(transcript: String) = Signature.getInstance("SHA256withECDSA").run {
            initSign(pair.private)
            update(transcript.toByteArray(Charsets.US_ASCII))
            encodeBase64(sign())
        }
        fun verifies(transcript: String, signature: String) = Signature.getInstance("SHA256withECDSA").run {
            initVerify(pair.public)
            update(transcript.toByteArray(Charsets.US_ASCII))
            verify(decodeBase64(signature))
        }
    }
}
