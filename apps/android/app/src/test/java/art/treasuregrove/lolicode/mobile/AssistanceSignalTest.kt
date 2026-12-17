package art.treasuregrove.lolicode.mobile

import art.treasuregrove.lolicode.mobile.data.AssistanceIcePlan
import art.treasuregrove.lolicode.mobile.data.AssistanceIceServer
import art.treasuregrove.lolicode.mobile.data.candidateAllowed
import art.treasuregrove.lolicode.mobile.protocol.AssistanceSignalCipher
import art.treasuregrove.lolicode.mobile.protocol.assistanceSignalUrl
import art.treasuregrove.lolicode.mobile.protocol.decodeBase64
import art.treasuregrove.lolicode.mobile.protocol.requiredString
import art.treasuregrove.lolicode.mobile.protocol.wireJson
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AssistanceSignalTest {
    private val invite = "lcra1.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
    private val room = "1329798a21d47ca523f6ad2995ea10f7d15858e3d7aa39f8b8a36250cdf38a60"

    @Test fun selectsOnlyTheCurrentTurnTierAndRejectsSkippedOrLegacyEpochs() {
        val old = AssistanceIceServer(listOf("turn:legacy.example.com"), "guest", "fixture")
        val tiers = AssistanceIceServer.parseTiers(wireJson.parseToJsonElement("""[
            {"urls":["turn:primary.example.com"],"username":"guest","credential":"primary"},
            {"urls":["turn:fallback.example.com"],"username":"guest","credential":"fallback"}
        ]"""))
        val legacy = AssistanceIcePlan(listOf(old), emptyList())
        val upgraded = AssistanceIcePlan(listOf(old), tiers)
        assertEquals(1, legacy.lastEpoch)
        assertEquals(listOf(old), legacy.serversFor(1))
        assertFalse(legacy.acceptsOffer(1, 2))
        assertEquals(2, upgraded.lastEpoch)
        assertTrue(upgraded.acceptsOffer(null, 0))
        assertTrue(upgraded.acceptsOffer(0, 1))
        assertTrue(upgraded.acceptsOffer(1, 2))
        assertFalse(upgraded.acceptsOffer(0, 2))
        assertFalse(upgraded.acceptsOffer(1, 1))
        assertEquals(listOf(tiers[0]), upgraded.serversFor(1))
        assertEquals(listOf(tiers[1]), upgraded.serversFor(2))
        assertEquals(10_000L, upgraded.negotiationTimeout(1))
        assertTrue(candidateAllowed("candidate:1 1 udp 1 203.0.113.1 50000 typ relay", 2))
        assertFalse(candidateAllowed("candidate:1 1 udp 1 203.0.113.1 50000 typ host", 2))
        assertThrows(IllegalArgumentException::class.java) {
            AssistanceIceServer.parseTiers(wireJson.parseToJsonElement("[]"))
        }
    }

    @Test fun opensDesktopFramesInOrderAndRejectsReplay() {
        val cipher = AssistanceSignalCipher.parse(invite)
        assertEquals(room, cipher.inviteRoom)
        val offer = wireJson.parseToJsonElement("""{"type":"signal","nonce":"AQEBAQEBAQEBAQEB","data":"FlDAjc00RxZ5QKvOewovaMJBh3_8tQH7yhZopf-HpHacBEn1CXLCAg0cVhAHuSuxYQtQtJH6GsCVQ_1wNS8eOHKdfm2OvsNSIbnBzpZj28QVca_fVueTrcBwuEkbeEE"}""").jsonObject
        val candidate = wireJson.parseToJsonElement("""{"type":"signal","nonce":"AgICAgICAgICAgIC","data":"gG7Gp3L3mjeSCcWovKaobeeM68LIEpBSnXHA2zIVcuy-RaqZFngqNxhV9eQLhFC6nfdj759mu_KF26D2RezUjzbqAYcCUdX-katuZH3bTxE63txyZZNM3IKiXSAMuWkvRToCXGBLN284p1prKfXI8YPLavP430wdqrFpB-M_WjNu1iscOYVpxuBb9fTBT4JUbx_E"}""").jsonObject
        assertThrows(AEADBadTagException::class.java) { cipher.open(candidate) }
        assertEquals(wireJson.parseToJsonElement("""{"type":"description","epoch":0,"description":{"type":"offer","sdp":"v=0\r\n"}}"""), cipher.open(offer))
        assertThrows(AEADBadTagException::class.java) { cipher.open(offer) }
        assertEquals(wireJson.parseToJsonElement("""{"type":"candidate","epoch":0,"candidate":{"candidate":"candidate:1 1 udp 1 127.0.0.1 99 typ host","sdpMid":"0","sdpMLineIndex":0}}"""), cipher.open(candidate))
    }

    @Test fun usesDesktopViewerKeyAndSequenceForOutbound() {
        val cipher = AssistanceSignalCipher.parse(invite)
        val frame = wireJson.parseToJsonElement(cipher.seal(buildJsonObject { put("type", "hello") })).jsonObject
        val viewerKey = "9706181d92ce26a60223f4d8f13eb634f25d2a28463620825f551f272d7987c8"
            .chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val nonce = decodeBase64(frame.requiredString("nonce"))
        val payload = decodeBase64(frame.requiredString("data"))
        val plaintext = Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(viewerKey, "AES"), GCMParameterSpec(128, nonce))
            updateAAD("$room/viewer/1".toByteArray())
            doFinal(payload).toString(Charsets.UTF_8)
        }
        assertEquals("""{"type":"hello"}""", plaintext)
    }

    @Test fun publicEndpointsRequireTlsAndDebugCleartextIsLoopbackOnly() {
        assertEquals("wss://lolicode.com/signal", assistanceSignalUrl("https://lolicode.com", false))
        assertEquals("ws://127.0.0.1:18790/signal", assistanceSignalUrl("ws://127.0.0.1:18790", true))
        assertThrows(IllegalArgumentException::class.java) { assistanceSignalUrl("ws://127.0.0.1:18790", false) }
        assertThrows(IllegalArgumentException::class.java) { assistanceSignalUrl("ws://192.168.1.3:18790", true) }
        assertThrows(IllegalArgumentException::class.java) { assistanceSignalUrl("wss://lolicode.com/signal?ticket=abc", false) }
        assertThrows(IllegalArgumentException::class.java) { assistanceSignalUrl("wss://user@lolicode.com/signal", false) }
    }
}
