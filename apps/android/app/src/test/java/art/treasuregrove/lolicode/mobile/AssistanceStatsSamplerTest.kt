package art.treasuregrove.lolicode.mobile

import art.treasuregrove.lolicode.mobile.data.AssistanceQuality
import art.treasuregrove.lolicode.mobile.data.AssistanceStatsSampler
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamStats
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamSync
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPath
import art.treasuregrove.lolicode.mobile.data.InboundAssistanceVideo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.webrtc.RTCStats
import org.webrtc.RTCStatsReport

class AssistanceStatsSamplerTest {
    private val sampler = AssistanceStatsSampler()
    private val first = InboundAssistanceVideo("video/1", 1_000_000.0, 1000, 100, 4, 10, null, 0.005)

    @Test fun missingQualityRequestsOnlyStreamStateAtBoundedIntervals() {
        val sync = AssistanceStreamSync()
        assertNull(sync.poll(0, false, null))
        assertNull(sync.poll(10_000, true, null))
        assertNull(sync.poll(11_999, true, null))
        assertEquals("stream-sync-v1", sync.poll(12_000, true, null))
        assertNull(sync.poll(15_999, true, null))
        assertEquals("stream-sync-v1", sync.poll(16_000, true, null))
        assertNull(sync.poll(20_000, true, AssistanceQuality.Auto))
        assertNull(sync.poll(24_000, true, AssistanceQuality.Cap4))
    }

    @Test fun samePeerReconnectGetsAFreshAnnouncementWindow() {
        val sync = AssistanceStreamSync()
        assertNull(sync.poll(0, true, null))
        assertEquals("stream-sync-v1", sync.poll(2_000, true, null))
        sync.reset()
        assertNull(sync.poll(10_000, true, null))
        assertNull(sync.poll(11_999, true, null))
        assertNull(sync.poll(12_000, true, AssistanceQuality.Auto))
        assertNull(sync.poll(20_000, false, null))
    }

    @Test fun longGapsStartANewWindowButKeepInstantaneousMeasurements() {
        sampler.sample(first, null)
        val boundary = first.copy(timestampUs = 31_000_000.0, bytes = 3_751_000, received = 200, frames = 910)
        assertEquals(AssistanceStreamStats(20, 1000, 0, 5, 30), sampler.sample(boundary, 0.020))
        val resumed = boundary.copy(timestampUs = 61_000_001.0, bytes = 4_000_000, received = 300, lost = 60, frames = 1200)
        assertEquals(AssistanceStreamStats(rttMs = 30, jitterMs = 5), sampler.sample(resumed, 0.030))
        val next = resumed.copy(timestampUs = 63_000_001.0, bytes = 4_500_000, received = 399, lost = 61, frames = 1320)
        assertEquals(AssistanceStreamStats(null, 2000, 10, 5, 60), sampler.sample(next, null))
    }

    @Test fun latePacketsDoNotHideAHealthyIntervalOrTurnIdleTimeIntoAHealthyInterval() {
        sampler.sample(first, null)
        val late = first.copy(timestampUs = 3_000_000.0, received = 201, lost = -2)
        assertEquals(0, sampler.sample(late, null).lossPermille)
        val more = late.copy(timestampUs = 5_000_000.0, received = 300, lost = -1)
        assertEquals(10, sampler.sample(more, null).lossPermille)
        assertNull(sampler.sample(more.copy(timestampUs = 7_000_000.0, lost = -3), null).lossPermille)
    }

    private fun report(seconds: Long, vararg entries: RTCStats) =
        RTCStatsReport(seconds * 1_000_000, entries.associateBy { it.id })

    private fun video(seconds: Long, id: String, frames: Long, vararg fields: Pair<String, Any>) =
        RTCStats(seconds * 1_000_000, "inbound-rtp", id, mapOf(
            "kind" to "video", "framesDecoded" to frames, "bytesReceived" to 1000 * frames, *fields
        ))

    @Test fun advancingStreamReplacesOldSsrcEvenWithoutLastPacketTimestamps() {
        sampler.sample(report(1, video(1, "old", 9000), video(1, "new", 1)))
        val changed = sampler.sample(report(3, video(3, "old", 9000), video(3, "new", 31)))!!
        assertNull(changed.metrics.fps)
        val next = sampler.sample(report(5, video(5, "old", 9000), video(5, "new", 91)))!!
        assertEquals(30, next.metrics.fps)
        assertEquals(240, next.metrics.bitrateKbps)
        val idle = sampler.sample(report(7, video(7, "old", 9000), video(7, "new", 91)))!!
        assertEquals(0, idle.metrics.fps)
        val restarted = sampler.sample(report(9, video(9, "new", 101, "ssrc" to 43)))!!
        assertNull(restarted.metrics.bitrateKbps)
    }

    @Test fun freshMainVideoUsesItsOwnTransportInsteadOfRelayOrRepairStream() {
        val sample = sampler.sample(report(1,
            RTCStats(0, "transport", "data", mapOf("selectedCandidatePairId" to "relay")),
            RTCStats(0, "candidate-pair", "relay", mapOf("localCandidateId" to "turn", "currentRoundTripTime" to 0.40)),
            RTCStats(0, "local-candidate", "turn", mapOf("candidateType" to "relay")),
            RTCStats(0, "transport", "media", mapOf("selectedCandidatePairId" to "direct")),
            RTCStats(0, "candidate-pair", "direct", mapOf(
                "localCandidateId" to "host", "remoteCandidateId" to "wan", "currentRoundTripTime" to 0.018
            )),
            RTCStats(0, "local-candidate", "host", mapOf("candidateType" to "host")),
            RTCStats(0, "remote-candidate", "wan", mapOf("candidateType" to "srflx")),
            RTCStats(0, "codec", "repair", mapOf("mimeType" to "video/RTX")),
            video(1, "inactive", 5000, "lastPacketReceivedTimestamp" to 100, "transportId" to "data"),
            video(1, "active", 5, "lastPacketReceivedTimestamp" to 980, "transportId" to "media", "jitter" to 0.003),
            video(1, "rtx", 6000, "lastPacketReceivedTimestamp" to 990, "codecId" to "repair")
        ))!!
        assertEquals(AssistanceViewerPath.DIRECT, sample.path)
        assertEquals(AssistanceStreamStats(rttMs = 18, jitterMs = 3), sample.metrics)
    }

    @Test fun staleCallbacksAreIgnoredAndResetClearsThePreviousConnection() {
        sampler.sample(report(3, video(3, "main", 30)))
        assertNull(sampler.sample(report(1, video(1, "main", 1))))
        assertNull(sampler.sample(report(3, video(3, "main", 31))))
        assertEquals(30, sampler.sample(report(5, video(5, "main", 90)))!!.metrics.fps)
        sampler.reset()
        val sample = sampler.sample(report(1,
            RTCStats(0, "transport", "only", mapOf("selectedCandidatePairId" to "pair")),
            RTCStats(0, "candidate-pair", "pair", mapOf("currentRoundTripTime" to 0.050))
        ))!!
        assertEquals(AssistanceStreamStats(rttMs = 50), sample.metrics)
    }
}
