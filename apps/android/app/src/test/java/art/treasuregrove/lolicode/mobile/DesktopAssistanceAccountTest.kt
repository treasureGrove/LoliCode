package art.treasuregrove.lolicode.mobile

import art.treasuregrove.lolicode.mobile.data.DeviceSession
import art.treasuregrove.lolicode.mobile.data.DesktopAssistanceRequest
import art.treasuregrove.lolicode.mobile.data.parseAssistanceDirectory
import art.treasuregrove.lolicode.mobile.data.parseAssistanceRequest
import art.treasuregrove.lolicode.mobile.protocol.encodeBase64
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DesktopAssistanceAccountTest {
    private val fixture = AccountFixture()
    private val requestId = "31000000-0000-4000-8000-000000000001"
    private val accountId = fixture.request.accountId
    private val room = "a".repeat(64)
    private val expiry = (fixture.now / 1000 + 60) * 1000
    private val session = DeviceSession(accountId, "fixture", expiry, fixture.phone)
    private val pending = DesktopAssistanceRequest(requestId, fixture.desktop, "pending", expiry, null)

    private fun grant(role: String = "viewer") = buildJsonObject {
        put("room", room)
        put("role", role)
        put("server", "wss://lolicode.com/remote-assistance/signal")
        put("ticket", "lcr1.${expiry / 1000}.${encodeBase64(ByteArray(32))}")
    }

    private fun approved(role: String = "viewer") = buildJsonObject {
        put("requestId", requestId)
        put("accountId", accountId)
        put("challenge", fixture.request.challenge)
        put("host", fixture.deviceJson(fixture.desktop))
        put("viewer", fixture.deviceJson(fixture.phone))
        put("status", "approved")
        put("expiresAt", expiry)
        put("connection", grant(role))
    }

    @Test fun derivesTheSameRoomBoundSecretAsTheIndependentHostVector() {
        val projected = parseAssistanceRequest(approved(), session, fixture.identity, fixture.desktop, requestId, fixture.now)
        val connection = requireNotNull(projected.connection)
        assertEquals("lcra1.LmmP7Z2oDhfpjfpTqyGh-DC4B5v6mpQgL7089XEq9tY", connection.invite)
        assertEquals(room, connection.room)
        assertFalse(projected.toString().contains(connection.ticket))
        assertFalse(projected.toString().contains(connection.invite))
    }

    @Test fun ignoresUnsolicitedApprovalsAndRejectsWrongAccountRoleAndExpiredGrant() {
        val directory = buildJsonObject {
            put("device", fixture.deviceJson(fixture.phone))
            put("devices", buildJsonArray { add(fixture.deviceJson(fixture.desktop)) })
            put("requests", buildJsonArray { add(approved()) })
        }
        assertNull(parseAssistanceDirectory(directory, session, fixture.identity, null, fixture.now).request)
        assertEquals(room, parseAssistanceDirectory(directory, session, fixture.identity, pending, fixture.now).request?.connection?.room)
        for (invalid in listOf(approved("host"), JsonObject(approved() + ("accountId" to JsonPrimitive("8"))))) {
            assertThrows(IllegalArgumentException::class.java) {
                parseAssistanceRequest(invalid, session, fixture.identity, fixture.desktop, requestId, fixture.now)
            }
        }
        assertThrows(IllegalArgumentException::class.java) {
            parseAssistanceRequest(approved(), session, fixture.identity, fixture.desktop, requestId, expiry)
        }
    }

    @Test fun keepsBothOnlineAndOfflineDesktopsInADirectoryWithoutAnActiveRequest() {
        val online = fixture.desktop.copy(online = true)
        val offline = fixture.desktop.copy(deviceId = "31000000-0000-4000-8000-000000000002", online = false)
        val directory = buildJsonObject {
            put("device", fixture.deviceJson(fixture.phone))
            put("devices", buildJsonArray {
                add(fixture.deviceJson(online))
                add(fixture.deviceJson(offline))
            })
            put("requests", buildJsonArray { add(approved()) })
        }
        val parsed = parseAssistanceDirectory(directory, session, fixture.identity, null, fixture.now)
        assertEquals(listOf(online.deviceId to true, offline.deviceId to false),
            parsed.devices.map { it.deviceId to it.online })
        assertNull(parsed.request)
    }
}
