package art.treasuregrove.lolicode.mobile

import art.treasuregrove.lolicode.mobile.data.*
import art.treasuregrove.lolicode.mobile.ui.copyLimited
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AssistanceTransferTest {
    private val grant = "0123456789abcdef".repeat(2)
    private val files = TransferCodec(grant, 7, TransferKind.File)
    private val images = TransferCodec(grant, 7, TransferKind.Image)
    private fun json(frame: ByteArray) = Json.parseToJsonElement(frame.decodeToString()).jsonObject

    private fun rejects(issue: TransferIssue = TransferIssue.Invalid, action: () -> Unit) {
        val failure = assertThrows(TransferFailure::class.java, action)
        assertEquals(issue, failure.issue)
    }

    @Test fun sendsOnlyExpectedUtf8FieldsAndRoundTripsChunks() {
        assertEquals("""{"type":"get","grant":"$grant","id":7,"kind":"image"}""", images.get().decodeToString())
        val bytes = ByteArray(transferChunkBytes * 2 + 5) { it.toByte() }
        val offer = TransferOffer("共享 📎.bin", bytes.size)
        assertEquals(offer, files.readOffer(files.response(files.offer(offer), "offer")!!))
        assertNotNull(files.response(files.ready(), "ready"))
        val output = ByteArrayOutputStream()
        for (index in 0..2) {
            val chunk = bytes.copyOfRange(output.size(), minOf(output.size() + transferChunkBytes, bytes.size))
            val frame = files.chunk(index, chunk)
            assertTrue(frame.size < transferFrameBytes)
            output.write(files.readChunk(files.response(frame, "chunk")!!, index, bytes.size - output.size()))
        }
        assertArrayEquals(bytes, output.toByteArray())
        assertNotNull(files.response(files.done(), "done"))
    }

    @Test fun rejectsCrossGrantOldOutOfOrderAndMalformedFrames() {
        assertNull(files.response(TransferCodec("a".repeat(32), 7, TransferKind.File).done(), "done"))
        assertNull(files.response(TransferCodec(grant, 6, TransferKind.File).ready(), "ready"))
        rejects { files.response(files.done(), "ready") }
        rejects { files.response(byteArrayOf(-1, 2, 3), "ready") }
        rejects { files.response(ByteArray(transferFrameBytes + 1), "ready") }
        rejects { files.response((files.ready().decodeToString().dropLast(1) + ""","extra":true}""").encodeToByteArray(), "ready") }
        rejects { files.readOffer(json(images.offer(TransferOffer("test.png", 12)))) }
        rejects { files.readChunk(json(files.chunk(1, byteArrayOf(1))), 0, 1) }
        rejects { files.readChunk(json(files.chunk(0, byteArrayOf(1))), 0, transferChunkBytes + 1) }
        rejects { files.readChunk(json(files.chunk(0, byteArrayOf(1, 2))), 0, 1) }
        rejects {
            val frame = files.chunk(0, byteArrayOf(0)).decodeToString().replace("AA==", "AB==")
            files.readChunk(json(frame.encodeToByteArray()), 0, 1)
        }
    }

    @Test fun separatesCancellationAndRemoteErrorsFromNormalAcknowledgements() {
        for (issue in TransferIssue.entries) {
            val failure = assertThrows(TransferFailure::class.java) { files.response(files.error(issue), "done") }
            assertTrue(failure.remote)
            assertEquals(issue, failure.issue)
        }
        assertThrows(IllegalArgumentException::class.java) { TransferCodec(grant, 0, TransferKind.File) }
        assertThrows(IllegalArgumentException::class.java) { TransferCodec(grant, 1_000_000_000, TransferKind.Image) }
    }

    @Test fun remoteCancellationStopsPendingSaveWhileOldFramesAreIgnored() = runBlocking {
        val incoming = Channel<ByteArray>(2)
        incoming.send(TransferCodec(grant, 6, TransferKind.File).error(TransferIssue.Cancelled))
        var saved = false
        awaitTransferSave(files, incoming) { saved = true }
        assertTrue(saved)
        var stopped = false
        val failure = runCatching {
            withTimeout(2_000) {
                awaitTransferSave(files, incoming) {
                    try {
                        incoming.send(files.error(TransferIssue.Cancelled))
                        awaitCancellation()
                    } finally { stopped = true }
                }
            }
        }.exceptionOrNull()
        assertEquals(TransferIssue.Cancelled, (failure as TransferFailure).issue)
        assertTrue(stopped)
    }

    @Test fun untrustedFileNamesAndImageDimensionsAreBounded() {
        for (bad in listOf("", " ", ".", "..", "../secret", """a\b""", "a\u0000.png", "a\nb", "x".repeat(181), "\ud800")) {
            rejects { TransferOffer(bad, 1) }
        }
        TransferOffer("x".repeat(180), transferMaxBytes)
        rejects(TransferIssue.Empty) { TransferOffer("empty", 0) }
        rejects(TransferIssue.TooLarge) { TransferOffer("huge", transferMaxBytes + 1) }
        validateTransferImage(8192, 2048)
        validateTransferImage(4096, 4096)
        rejects { validateTransferImage(0, 1) }
        rejects(TransferIssue.TooLarge) { validateTransferImage(8193, 1) }
        rejects(TransferIssue.TooLarge) { validateTransferImage(4096, 4097) }
        rejects(TransferIssue.TooLarge) { validateTransferImage(Int.MAX_VALUE, Int.MAX_VALUE) }
    }

    @Test fun unknownLengthDocumentProvidersCannotBypassTheReadLimit() {
        val output = ByteArrayOutputStream()
        rejects(TransferIssue.Empty) { runBlocking { copyLimited(byteArrayOf().inputStream(), output) } }
        runBlocking { copyLimited(byteArrayOf(1, 2, 3).inputStream(), output) }
        assertArrayEquals(byteArrayOf(1, 2, 3), output.toByteArray())
        val infinite = object : InputStream() {
            override fun read() = 1
            override fun read(bytes: ByteArray, off: Int, len: Int) = len
        }
        var saved = 0
        val counting = object : OutputStream() {
            override fun write(byte: Int) { saved++ }
            override fun write(bytes: ByteArray, off: Int, len: Int) { saved += len }
        }
        rejects(TransferIssue.TooLarge) { runBlocking { copyLimited(infinite, counting) } }
        assertEquals(transferMaxBytes, saved)
    }

    @Test fun audioRequiresCapabilityRequestAndMatchingGrantAndDoesNotResumeAfterStop() {
        val silent = AssistanceAudio()
        val on = "audio-v1:$grant:on"
        assertEquals(silent, silent.request().response(on, grant))
        val ready = silent.response("audio-capability-v1", grant)
        assertEquals(ready, ready.response(on, grant))
        val pending = ready.request()
        assertFalse(pending.playing)
        assertEquals(pending, pending.response(on, null))
        assertEquals(pending, pending.response(on, "a".repeat(32)))
        val playing = pending.response(on, grant)
        assertTrue(playing.playing)
        assertFalse(playing.pending)
        assertEquals(ready, playing.response("audio-v1:$grant:off", grant))
        assertEquals(ready, pending.stop().response(on, grant))
        assertTrue(pending.response("audio-v1:$grant:error", grant).failed)
        assertFalse(playing.stop().playing)
    }

    @Test fun onlyOneOptionalAudioAndDataLineCanAccompanyVideo() {
        val video = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n"
        val audio = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        val data = "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
        validateOffer(video + data, 0)
        validateOffer(video + audio + data, 0)
        for (sdp in listOf("v=0\r\n" + audio, video + audio + audio, video + data + data, video + "m=text 9 text/plain")) {
            assertThrows(IllegalArgumentException::class.java) { validateOffer(sdp, 0) }
        }
    }
}
