package art.treasuregrove.lolicode.mobile

import android.os.Bundle
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import art.treasuregrove.lolicode.mobile.data.AccountProfile
import art.treasuregrove.lolicode.mobile.data.AccountRelay
import art.treasuregrove.lolicode.mobile.data.DeviceLoginEnrollment
import art.treasuregrove.lolicode.mobile.data.RemoteDeviceAuthorizationFailure
import art.treasuregrove.lolicode.mobile.data.RemoteDeviceLogin
import art.treasuregrove.lolicode.mobile.data.StoredIdentity
import art.treasuregrove.lolicode.mobile.data.parseAssistanceDirectory
import art.treasuregrove.lolicode.mobile.data.parseAssistanceRequest
import art.treasuregrove.lolicode.mobile.data.remoteDeviceSignInAgain
import art.treasuregrove.lolicode.mobile.protocol.AccountDevice
import art.treasuregrove.lolicode.mobile.protocol.DeviceIdentity
import art.treasuregrove.lolicode.mobile.protocol.DeviceLoginKey
import java.util.UUID
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Requires an explicitly routed, synthetic loopback issuer and companion. */
@RunWith(AndroidJUnit4::class)
class RemoteDeviceLoginBridgeTest {
    @Test fun realKeystoreSignsALoopbackIssuerGrantAndCreatesAScopedRequest() {
        val arguments = InstrumentationRegistry.getArguments()
        val issuerArgument = arguments.getString("issuerPort")
        val relayArgument = arguments.getString("relayPort")
        assumeTrue("Run only with the isolated issuer and relay fixture", issuerArgument != null || relayArgument != null)
        check(BuildConfig.ALLOW_LOCAL_RELAY && BuildConfig.REMOTE_DEVICE_LOGIN) { "Fixture requires the isolated feature-on build" }
        val issuerPort = fixturePort(issuerArgument)
        val relayPort = fixturePort(relayArgument)
        val issuer = RemoteDeviceLogin(
            base = "http://127.0.0.1:$issuerPort/api/remote-device/".toHttpUrl(),
            profile = { id, _ ->
                require(id == fixtureAccountId) { "Issuer returned an unexpected fixture account" }
                AccountProfile(id, fixtureUsername, "Isolated tablet fixture")
            },
            allowLocal = true,
        )
        val relay = AccountRelay("http://127.0.0.1:$relayPort/v2/".toHttpUrl(), allowLocal = true)
        val key = DeviceLoginKey.create()
        try {
            val login = issuer.login(fixtureUsername, "loopback-remote-device-fixture", key)
            assertEquals(fixtureAccountId, login.credential.account.id)
            val viewer = StoredIdentity(UUID.randomUUID().toString(), DeviceIdentity.generate())
            val session = relay.session(login.credential, viewer.deviceId, "Isolated tablet fixture", viewer.identity)
            var target: AccountDevice? = null
            val deadline = SystemClock.elapsedRealtime() + 12_000L
            do {
                val directory = parseAssistanceDirectory(relay.desktopAssistancePresence(session), session, viewer.identity, null)
                target = directory.devices.singleOrNull { it.deviceName == "Isolated Windows fixture" && it.online }
                if (target != null) break
                Thread.sleep(500)
            } while (SystemClock.elapsedRealtime() < deadline)
            val host = requireNotNull(target) { "Isolated Windows fixture is offline" }
            val enrollment = DeviceLoginEnrollment(login.enrollment, key.alias)
            val otherKey = DeviceLoginKey.create()
            try {
                val rejected = assertThrows(RemoteDeviceAuthorizationFailure::class.java) {
                    issuer.authorize(login.credential, enrollment, host, viewer, otherKey)
                }
                assertEquals(remoteDeviceSignInAgain, rejected.message)
            } finally {
                DeviceLoginKey.delete(otherKey.alias)
            }
            val grant = issuer.authorize(login.credential, enrollment, host, viewer, key)
            val reply = relay.requestDesktopAssistance(session, host.deviceId, grant)
            assertFalse("Viewer response must omit the issuer receipt", "loginGrant" in reply)
            val request = parseAssistanceRequest(reply, session, viewer.identity, host)
            assertEquals("pending", request.status)
            assertNull(request.connection)
            InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply { putString("requestId", request.requestId) })
        } finally {
            DeviceLoginKey.delete(key.alias)
        }
    }

    private fun fixturePort(argument: String?): Int = requireNotNull(argument?.toIntOrNull()?.takeIf { it in 1024..65535 }) {
        "Both loopback fixture ports are required"
    }

    private companion object {
        const val fixtureAccountId = "582"
        const val fixtureUsername = "loopback-remote-device-user"
    }
}
