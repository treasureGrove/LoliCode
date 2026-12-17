package art.treasuregrove.lolicode.mobile.data

import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.selects.select
import kotlinx.serialization.json.JsonObject
import org.webrtc.DataChannel

/** All DataChannel lifecycle and authorization checks run on the viewer's main thread. */
internal class AssistanceTransferLink(
    private val channel: DataChannel,
    private val allowed: (String) -> Boolean,
    private val status: (Boolean) -> Unit,
) {
    private var disposed = false
    private var nextId = 1
    private var running: Job? = null
    private val main = android.os.Handler(android.os.Looper.getMainLooper())
    private val incoming = AtomicReference<Channel<ByteArray>?>()

    init {
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() {
                main.post {
                    if (!disposed) {
                        if (!open()) cancel()
                        status(open())
                    }
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val queue = incoming.get() ?: return
                if (buffer.binary || buffer.data.remaining() !in 1..transferFrameBytes) {
                    queue.close(TransferFailure(TransferIssue.Invalid))
                    return
                }
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.duplicate().get(bytes)
                if (queue.trySend(bytes).isFailure) queue.close(TransferFailure(TransferIssue.Unavailable))
            }
        })
        status(open())
    }

    private fun open() = !disposed && channel.state() == DataChannel.State.OPEN

    fun cancel() { running?.cancel() }

    fun dispose() {
        disposed = true
        cancel()
        channel.unregisterObserver()
        channel.close()
        channel.dispose()
    }

    suspend fun exchange(
        grant: String, cache: File, kind: TransferKind,
        prepare: (suspend (File) -> String)?, save: suspend (File, String) -> Unit,
        progress: (Int) -> Unit,
    ) = coroutineScope {
        if (!open() || !allowed(grant)) throw TransferFailure(TransferIssue.Denied)
        if (running != null || nextId > 999_999_999) throw TransferFailure(TransferIssue.Unavailable)
        val codec = TransferCodec(grant, nextId++, kind)
        // Bound incoming memory if a fast peer outpaces decoding or disk writes.
        val queue = Channel<ByteArray>(256)
        incoming.set(queue)
        running = coroutineContext.job
        var started = false

        suspend fun send(bytes: ByteArray) {
            withTimeout(transferIdleMs) {
                while (true) {
                    val sent = withContext(Dispatchers.Main.immediate) {
                        if (!open() || !allowed(grant)) throw TransferFailure(TransferIssue.Denied)
                        if (channel.bufferedAmount() + bytes.size > 256 * 1024) false
                        else {
                            if (!channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false)))
                                throw TransferFailure(TransferIssue.Unavailable)
                            started = true
                            true
                        }
                    }
                    if (sent) break
                    delay(8)
                }
            }
        }

        suspend fun receive(type: String): JsonObject = withTimeout(transferIdleMs) {
            var frame: JsonObject? = null
            while (frame == null) frame = codec.response(queue.receive(), type)
            frame
        }

        var lastProgress = -1
        suspend fun update(bytes: Int, size: Int) {
            val percent = (100L * bytes / size).toInt()
            if (lastProgress != percent) {
                lastProgress = percent
                withContext(Dispatchers.Main.immediate) { progress(percent) }
            }
        }

        try {
            withContext(Dispatchers.IO) {
                val file = File.createTempFile("desktop-transfer-", ".part", cache)
                try {
                    if (prepare != null) {
                        val name = withTimeout(transferIdleMs) { prepare(file) }
                        val offer = TransferOffer(name, file.length().toInt())
                        send(codec.offer(offer))
                        receive("ready")
                        file.inputStream().buffered().use { input ->
                            var offset = 0
                            var index = 0
                            while (offset < offer.size) {
                                val pending = queue.tryReceive()
                                pending.exceptionOrNull()?.let { throw it }
                                pending.getOrNull()?.let { codec.response(it, "error") }
                                val bytes = input.readBytesExactly(minOf(transferChunkBytes, offer.size - offset))
                                send(codec.chunk(index++, bytes))
                                offset += bytes.size
                                update(offset, offer.size)
                            }
                        }
                        receive("done")
                    } else {
                        send(codec.get())
                        val offer = codec.readOffer(receive("offer"))
                        file.outputStream().buffered().use { output ->
                            send(codec.ready())
                            var offset = 0
                            var index = 0
                            while (offset < offer.size) {
                                val bytes = codec.readChunk(receive("chunk"), index++, offer.size - offset)
                                output.write(bytes)
                                offset += bytes.size
                                update(offset, offer.size)
                            }
                        }
                        withContext(Dispatchers.Main.immediate) {
                            if (!open() || !allowed(grant)) throw TransferFailure(TransferIssue.Denied)
                        }
                        withTimeout(transferIdleMs) {
                            awaitTransferSave(codec, queue) { save(file, offer.name) }
                        }
                        send(codec.done())
                    }
                } finally { file.delete() }
            }
        } catch (ex: Exception) {
            val failure = when (ex) {
                is TransferFailure -> ex
                is TimeoutCancellationException -> TransferFailure(TransferIssue.Timeout)
                is CancellationException -> TransferFailure(TransferIssue.Cancelled)
                else -> TransferFailure(TransferIssue.Unavailable)
            }
            if (started && !failure.remote && open() && allowed(grant)) {
                runCatching { channel.send(DataChannel.Buffer(ByteBuffer.wrap(codec.error(failure.issue)), false)) }
            }
            if (ex is CancellationException && ex !is TimeoutCancellationException) throw ex
            throw failure
        } finally {
            incoming.set(null)
            queue.cancel()
            running = null
        }
    }
}

/** A remote cancel can arrive even after the last chunk, while the user chooses a folder. */
internal suspend fun awaitTransferSave(
    codec: TransferCodec, incoming: ReceiveChannel<ByteArray>, save: suspend () -> Unit,
) = coroutineScope {
    val writing = async { save() }
    do {
        val finished = select {
            incoming.onReceive { bytes ->
                codec.response(bytes, "error")
                false // stale response for a previous transfer
            }
            writing.onAwait { true }
        }
    } while (!finished)
}

private fun java.io.InputStream.readBytesExactly(count: Int): ByteArray {
    val buffer = ByteArray(count)
    var offset = 0
    while (offset < count) {
        val n = read(buffer, offset, count - offset)
        if (n <= 0) invalidTransfer()
        offset += n
    }
    return buffer
}
