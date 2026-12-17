package art.treasuregrove.lolicode.mobile.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import art.treasuregrove.lolicode.mobile.BuildConfig
import art.treasuregrove.lolicode.mobile.protocol.ASSISTANCE_SIGNAL_MAX_BYTES
import art.treasuregrove.lolicode.mobile.protocol.AssistanceSignalCipher
import art.treasuregrove.lolicode.mobile.protocol.assistanceRoomFormat
import art.treasuregrove.lolicode.mobile.protocol.assistanceSignalUrl
import art.treasuregrove.lolicode.mobile.protocol.assistanceTicketFormat
import art.treasuregrove.lolicode.mobile.protocol.long
import art.treasuregrove.lolicode.mobile.protocol.requiredString
import art.treasuregrove.lolicode.mobile.protocol.wireJson
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.webrtc.*

enum class AssistanceViewerPhase { IDLE, CONNECTING, WAITING_APPROVAL, NEGOTIATING, FALLBACK, CONNECTED, ENDED }
enum class AssistanceViewerPath { DIRECT, RELAY }

data class AssistanceViewerState(
    val phase: AssistanceViewerPhase = AssistanceViewerPhase.IDLE,
    val path: AssistanceViewerPath? = null,
    val controlEnabled: Boolean = false,
    val extendedControl: Boolean = false,
    val clipboardAvailable: Boolean = false,
    val clipboardBusy: Boolean = false,
    val transferAvailable: Boolean = false,
    val audio: AssistanceAudio = AssistanceAudio(),
    val controlRequestPending: Boolean = false,
    val localCursorAcknowledged: Boolean = false,
    val metrics: AssistanceStreamStats = AssistanceStreamStats(),
    val hostVideoStats: AssistanceHostVideoStats? = null,
    val quality: AssistanceQuality? = null,
    val pendingQuality: AssistanceQuality? = null,
    val qualityNotice: AssistanceQualityNotice? = null,
    val streamOptions: AssistanceStreamOptions? = null,
    val pendingFormat: AssistanceCaptureFormat? = null,
    val formatNotice: AssistanceQualityNotice? = null,
    val displays: AssistanceDisplayList? = null,
    val pendingDisplay: String? = null,
    val displayNotice: AssistanceDisplayNotice? = null,
    val displayInputPaused: Boolean = false,
    val error: String? = null,
    val videoWidth: Int = 0,
    val videoHeight: Int = 0,
) {
    internal val bitrateChoices: List<AssistanceQuality>
        get() = streamOptions?.bitrates ?: AssistanceQuality.legacy
}

enum class AssistanceQualityNotice { Rejected, TimedOut }

internal enum class AssistanceCursorMode(val wire: String) {
    Video("video"), Local("local");

    fun toWire() = buildJsonObject { put("type", "cursor-mode"); put("mode", wire) }

    companion object {
        fun read(frame: JsonObject): AssistanceCursorMode? {
            if (frame.keys != setOf("type", "mode") || frame["type"] != JsonPrimitive("cursor-mode")) return null
            return entries.firstOrNull { frame["mode"] == JsonPrimitive(it.wire) }
        }
    }
}

internal class AssistanceCursorSelection {
    private var requested = AssistanceCursorMode.Video
    private var acknowledged = AssistanceCursorMode.Video
    private var requestAfterRevocation = false

    fun pending(wantLocal: Boolean): AssistanceCursorMode? {
        val target = if (wantLocal) AssistanceCursorMode.Local else AssistanceCursorMode.Video
        return target.takeIf { it != requested || (wantLocal && requestAfterRevocation) }
    }

    fun sent(mode: AssistanceCursorMode) {
        requested = mode
        acknowledged = AssistanceCursorMode.Video
        requestAfterRevocation = false
    }

    fun acknowledge(mode: AssistanceCursorMode) {
        if (mode == AssistanceCursorMode.Video || (!requestAfterRevocation && mode == requested)) acknowledged = mode
    }

    fun revoke() {
        acknowledged = AssistanceCursorMode.Video
        requestAfterRevocation = true
    }

    fun showsLocal(wantLocal: Boolean) = wantLocal && requested == AssistanceCursorMode.Local &&
        acknowledged == AssistanceCursorMode.Local
}

internal data class AssistanceControlGrant(
    val enabled: Boolean = false, val extended: Boolean = false, val clipboardNonce: String? = null,
) {
    fun receive(message: String): AssistanceControlGrant? = when (message) {
        "input-enabled" -> AssistanceControlGrant(enabled = true)
        "input-disabled" -> AssistanceControlGrant()
        "input-capabilities:drag,text" -> copy(extended = enabled)
        else -> clipboardGrant(message)?.let { if (enabled && clipboardNonce == null) copy(clipboardNonce = it) else this }
    }

    fun available(connected: Boolean, channelOpen: Boolean): AssistanceControlGrant =
        if (connected && channelOpen) this else AssistanceControlGrant()
}

internal fun validAssistanceText(text: String): Boolean {
    if (text.length !in 1..64) return false
    var at = 0
    while (at < text.length) {
        val char = text[at++]
        if (char.code <= 0x1f || char.code in 0x7f..0x9f || char.code == 0x2028 || char.code == 0x2029) return false
        if (char.isHighSurrogate()) {
            if (at == text.length || !text[at++].isLowSurrogate()) return false
        } else if (char.isLowSurrogate()) return false
    }
    return true
}

/** Receive-only WebRTC for a user-selected remote assistance session. */
class RemoteAssistanceViewer(
    context: Context, private val pickerChanged: (Boolean) -> Unit = {},
) : AutoCloseable {
    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val mutableState = MutableStateFlow(AssistanceViewerState())
    val state: StateFlow<AssistanceViewerState> = mutableState.asStateFlow()
    private var running: Connection? = null
    private var renderer: SurfaceViewRenderer? = null
    private var egl: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var closed = false
    private var suppressLocalInput = false
    internal var pickingDocument = false
        private set
    private var preferLocalCursor = false

    fun connect(server: String, invite: String, room: String? = null, ticket: String? = null) = ui {
        if (closed) return@ui
        disposeConnection()
        suppressLocalInput = false
        mutableState.value = AssistanceViewerState(phase = AssistanceViewerPhase.CONNECTING)
        val url = runCatching { assistanceSignalUrl(server, BuildConfig.ALLOW_LOCAL_RELAY) }.getOrElse {
            finish("invalidServer")
            return@ui
        }
        if ((room == null) != (ticket == null) || (room != null && !assistanceRoomFormat.matches(room)) ||
            (ticket != null && !assistanceTicketFormat.matches(ticket))) {
            finish("roomUnavailable")
            return@ui
        }
        val cipher = runCatching { AssistanceSignalCipher.parse(invite) }.getOrElse {
            finish("invalidInvite")
            return@ui
        }
        val connection = Connection(cipher, room ?: cipher.inviteRoom, ticket)
        running = connection
        runCatching { connection.start(url) }.onFailure { finish("signalUnavailable") }
    }

    fun createRenderer(context: Context): SurfaceViewRenderer {
        check(!closed && Looper.myLooper() == main.looper)
        renderer?.let(::releaseRenderer)
        val surface = SurfaceViewRenderer(context)
        val events = object : RendererCommon.RendererEvents {
            override fun onFirstFrameRendered() = Unit
            override fun onFrameResolutionChanged(width: Int, height: Int, rotation: Int) {
                main.post {
                    if (renderer === surface && running?.round?.video != null) {
                        val rotated = rotation == 90 || rotation == 270
                        mutableState.value = mutableState.value.copy(
                            videoWidth = if (rotated) height else width,
                            videoHeight = if (rotated) width else height,
                        )
                    }
                }
            }
        }
        try {
            surface.init(eglContext(), events)
            surface.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            surface.setEnableHardwareScaler(true)
            renderer = surface
            running?.round?.video?.addSink(surface)
        } catch (_: RuntimeException) {
            renderer = null
            runCatching(surface::release)
            finish("rendererUnavailable")
        }
        return surface
    }

    fun releaseRenderer(surface: SurfaceViewRenderer) = ui {
        if (renderer !== surface) return@ui
        running?.round?.video?.removeSink(surface)
        renderer = null
        surface.release()
    }

    fun sendMove(x: Double, y: Double) = sendAt("move", x, y)
    fun sendClick(x: Double, y: Double, button: String = "left") {
        if (button in setOf("left", "right", "middle")) sendAt("click", x, y) { put("button", button) }
    }
    fun sendWheel(x: Double, y: Double, steps: Int) {
        if (steps in -3..3 && steps != 0) sendAt("wheel", x, y) { put("steps", steps) }
    }
    fun sendDrag(x: Double, y: Double, toX: Double, toY: Double) {
        if (toX !in 0.0..1.0 || toY !in 0.0..1.0 || (x == toX && y == toY)) return
        sendAt("drag", x, y) { put("toX", toX); put("toY", toY) }
    }
    fun sendText(text: String, complete: (Boolean) -> Unit = {}) = ui {
        complete(validAssistanceText(text) && running?.round?.sendInput(
            buildJsonObject { put("type", "text"); put("text", text) },
        ) == true)
    }
    fun sendKey(code: String, shift: Boolean = false) {
        if (!keyPattern.matches(code)) return
        ui { running?.round?.sendInput(buildJsonObject { put("type", "key"); put("code", code); put("shift", shift) }) }
    }

    fun end() = ui { finish() }

    fun setLocalViewOnly(enabled: Boolean) = ui {
        suppressLocalInput = enabled
        if (enabled) {
            running?.round?.cancelClipboard()
            running?.round?.transfers?.cancel()
            running?.round?.requestAudio(false)
        }
        running?.round?.refreshCursorMode()
    }

    internal fun documentPicker(open: Boolean) {
        if (pickingDocument == open) return
        if (open) running?.round?.requestAudio(false)
        pickingDocument = open
        pickerChanged(open)
    }

    internal suspend fun transfer(
        kind: TransferKind, prepare: (suspend (java.io.File) -> String)?,
        save: suspend (java.io.File, String) -> Unit, progress: (Int) -> Unit,
    ) {
        val round = running?.round ?: throw TransferFailure(TransferIssue.Denied)
        val grant = round.transferGrant() ?: throw TransferFailure(TransferIssue.Denied)
        val link = round.transfers ?: throw TransferFailure(TransferIssue.Unavailable)
        link.exchange(grant, app.cacheDir, kind, prepare, save, progress)
    }

    internal fun requestClipboard(
        action: ClipboardAction, text: String? = null, complete: (ClipboardReply) -> Unit = {},
    ) = ui {
        val round = running?.round
        if (round == null) complete(ClipboardReply(ClipboardIssue.Denied))
        else round.requestClipboard(action, text, complete)
    }

    fun setPointerCursor(preferred: Boolean) = ui {
        preferLocalCursor = preferred
        running?.round?.refreshCursorMode()
    }

    fun requestControl() = ui { running?.round?.requestControl() }
    fun requestAudio(enabled: Boolean) = ui { running?.round?.requestAudio(enabled) }

    fun requestQuality(mode: AssistanceQuality) = ui { running?.round?.requestQuality(mode) }

    fun requestFormat(format: AssistanceCaptureFormat) = ui { running?.round?.requestFormat(format) }

    fun requestDisplay(id: String) = ui { running?.round?.requestDisplay(id) }

    override fun close() = ui {
        if (closed) return@ui
        closed = true
        finish()
        renderer?.let(::releaseRenderer)
        factory?.dispose()
        factory = null
        egl?.release()
        egl = null
    }

    private fun sendAt(type: String, x: Double, y: Double, extras: JsonObjectBuilder.() -> Unit = {}) {
        if (x !in 0.0..1.0 || y !in 0.0..1.0) return
        ui { running?.round?.sendInput(buildJsonObject { put("type", type); put("x", x); put("y", y); extras() }) }
    }

    private fun ui(run: () -> Unit) {
        if (Looper.myLooper() == main.looper) run() else main.post(run)
    }

    private fun eglContext(): EglBase.Context {
        return (egl ?: EglBase.create().also { egl = it }).eglBaseContext
    }

    private fun peerFactory(): PeerConnectionFactory {
        factory?.let { return it }
        NativeDirectPeer.initialize(app)
        return PeerConnectionFactory.builder().setVideoDecoderFactory(DefaultVideoDecoderFactory(eglContext()))
            .createPeerConnectionFactory().also { factory = it }
    }

    private fun finish(error: String? = null) {
        disposeConnection()
        if (mutableState.value.phase != AssistanceViewerPhase.IDLE || error != null) {
            mutableState.value = AssistanceViewerState(phase = AssistanceViewerPhase.ENDED, error = error)
        }
    }

    private fun disposeConnection() {
        val previous = running
        running = null
        previous?.dispose()
    }

    private inner class Connection(private val cipher: AssistanceSignalCipher, private val room: String, private val ticket: String?) {
        private var socket: WebSocket? = null
        private var joined = false
        private var paired = false
        private var tierProtocol = false
        private var ice = emptyList<AssistanceIceServer>()
        private var icePlan = AssistanceIcePlan(emptyList(), emptyList())
        private var expiry: Runnable? = null
        var round: Round? = null
            private set
        private val queuedFrames = AtomicInteger()
        private val handoff = AssistanceHandoff()
        private lateinit var request: Request
        private var reconnecting = false
        private var attempts = 0
        private var activeNetwork: Network? = null
        private val reconnect = Runnable {
            if (running === this && reconnecting) guarded { openSocket() }
        }
        private val giveUp = Runnable { if (running === this && reconnecting) finish("signalUnavailable") }
        private val networks = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (running !== this@Connection) return
                val previous = activeNetwork
                activeNetwork = network
                if (previous != null && previous != network && paired && handoff.enabled) {
                    retrySocket(immediate = true)
                }
            }
        }

        private fun schedule(delay: Long, error: String) {
            expiry?.let(main::removeCallbacks)
            expiry = Runnable { if (running === this) finish(error) }.also { main.postDelayed(it, delay) }
        }

        fun start(url: String) {
            schedule(10_000, "signalUnavailable")
            request = Request.Builder().url(url).header("Origin", origin)
                .header("Sec-WebSocket-Protocol", "$assistanceTurnTiersProtocol, $viewerResumeProtocol").build()
            runCatching { app.getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(networks, main) }
            openSocket()
        }

        private fun retrySocket(immediate: Boolean = false) {
            if (!handoff.enabled || !paired) return finish("signalUnavailable")
            if (!reconnecting) {
                reconnecting = true
                attempts = 0
                main.postDelayed(giveUp, 11_000)
            }
            socket?.cancel()
            socket = null
            main.removeCallbacks(reconnect)
            main.postDelayed(reconnect, if (immediate) 0L else 250L shl attempts++.coerceAtMost(3))
        }

        private fun openSocket() {
            socket = http.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = post {
                    if (webSocket !== socket) return@post
                    if (reconnecting) {
                        val resume = buildJsonObject {
                            put("type", "resume"); put("room", room)
                            put("token", handoff.credential()); put("received", handoff.received)
                        }.toString()
                        if (socket?.send(resume) != true) retrySocket()
                        return@post
                    }
                    tierProtocol = response.header("Sec-WebSocket-Protocol") == assistanceTurnTiersProtocol
                    send(buildJsonObject { put("type", "join"); put("room", room); put("role", "viewer"); ticket?.let { put("ticket", it) } }.toString())
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (queuedFrames.incrementAndGet() > 160 || text.length > ASSISTANCE_SIGNAL_MAX_BYTES) {
                        queuedFrames.decrementAndGet()
                        webSocket.cancel()
                        post { if (webSocket === socket) finish("handshakeFailed") }
                        return
                    }
                    main.post {
                        queuedFrames.decrementAndGet()
                        if (running === this@Connection && webSocket === socket) guarded { receive(text) }
                    }
                }
                override fun onMessage(webSocket: WebSocket, bytes: ByteString) = post { if (webSocket === socket) finish("handshakeFailed") }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    post { if (webSocket === socket) finish(when (code) { 4001 -> "peerLeft"; 4002 -> "expired"; else -> "signalUnavailable" }) }
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    response?.body?.close()
                    post { if (webSocket === socket) retrySocket() }
                }
            })
        }

        private fun post(run: () -> Unit) {
            main.post { if (running === this) guarded(run) }
        }

        private fun receive(text: String) {
            require(text.toByteArray(Charsets.UTF_8).size <= ASSISTANCE_SIGNAL_MAX_BYTES)
            val frame = wireJson.parseToJsonElement(text).jsonObject
            when (frame.requiredString("type")) {
                "error" -> finish(when (frame.requiredString("code")) {
                    "room_in_use", "room_unavailable", "invalid_ticket" -> "roomUnavailable"
                    else -> "signalUnavailable"
                })
                "joined" -> {
                    require(!joined)
                    joined = true
                    val servers = frame["iceServers"] as? JsonArray ?: error("missing ICE servers")
                    require(servers.size <= 12)
                    ice = servers.map { AssistanceIceServer.parse(it.jsonObject) }
                    schedule(frame.long("ttlMs").coerceIn(0, 300_000), "expired")
                    mutableState.value = mutableState.value.copy(phase = AssistanceViewerPhase.WAITING_APPROVAL)
                }
                "peer-ready" -> {
                    require(joined && !paired)
                    if (frame.containsKey("resumeToken")) handoff.enable(frame.requiredString("resumeToken"))
                    val tiers = frame["turnTiers"]
                    require(tiers == null || tierProtocol)
                    icePlan = AssistanceIcePlan(ice, AssistanceIceServer.parseTiers(tiers))
                    paired = true
                    schedule(frame.long("ttlMs").coerceIn(0, 3_600_000), "expired")
                    sendSignal(buildJsonObject { put("type", "hello"); put("mediaV1", true) })
                }
                "resumed" -> {
                    require(paired && reconnecting)
                    val missing = handoff.resume(frame.requiredString("token"), frame.long("received"))
                    reconnecting = false
                    main.removeCallbacks(giveUp)
                    for (replay in missing) {
                        if (socket?.send(replay) != true) {
                            retrySocket()
                            return
                        }
                    }
                }
                "signal" -> {
                    require(paired && !reconnecting)
                    receiveSignal(cipher.open(frame))
                    handoff.delivered()
                }
                else -> error("unsupported signaling frame")
            }
        }

        private fun receiveSignal(message: JsonObject) {
            val epoch = message.long("epoch")
            require(epoch in 0L..icePlan.lastEpoch.toLong())
            val current = round
            if (current != null && epoch < current.epoch) return
            when (message.requiredString("type")) {
                "description" -> {
                    require(icePlan.acceptsOffer(current?.epoch, epoch.toInt()))
                    val description = message["description"]?.jsonObject ?: error("missing description")
                    val sdp = description.requiredString("sdp")
                    require(description.requiredString("type") == "offer")
                    validateOffer(sdp, epoch.toInt())
                    current?.dispose()
                    val next = Round(this, epoch.toInt(), sdp)
                    round = next
                    mutableState.value = AssistanceViewerState(phase = if (epoch == 0L) AssistanceViewerPhase.NEGOTIATING else AssistanceViewerPhase.FALLBACK)
                    next.start(icePlan.serversFor(next.epoch).flatMap { it.forEpoch(next.epoch) })
                }
                "candidate" -> {
                    require(current != null && epoch == current.epoch.toLong())
                    current.addCandidate(message["candidate"]?.jsonObject ?: error("missing candidate"))
                }
                else -> error("unsupported remote signal")
            }
        }

        fun hasTurn() = icePlan.lastEpoch > 0
        fun canRetry(epoch: Int) = epoch < icePlan.lastEpoch
        fun negotiationTimeout(epoch: Int) = icePlan.negotiationTimeout(epoch)

        private fun send(frame: String) { check(socket?.send(frame) == true) }
        fun sendSignal(message: JsonObject) {
            val sealed = cipher.seal(message)
            handoff.record(sealed)
            if (!reconnecting && socket?.send(sealed) != true) retrySocket()
        }

        fun dispose() {
            expiry?.let(main::removeCallbacks)
            main.removeCallbacks(reconnect)
            main.removeCallbacks(giveUp)
            runCatching { app.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(networks) }
            round?.dispose()
            round = null
            socket?.let { if (!it.close(1000, null)) it.cancel() }
            socket = null
            cipher.clear()
        }
    }

    private inner class Round(private val owner: Connection, val epoch: Int, private val offer: String) {
        private var peer: PeerConnection? = null
        private var channel: DataChannel? = null
        var transfers: AssistanceTransferLink? = null
            private set
        private var sound: AudioTrack? = null
        private val soundTimeout = Runnable {
            if (active() && mutableState.value.audio.pending) {
                requestAudio(false)
                setAudio(mutableState.value.audio.stop(failure = true))
            }
        }
        var video: VideoTrack? = null
            private set
        private var remoteDescriptionSet = false
        private var localDescriptionSent = false
        private var remoteCandidates = 0
        private var localCandidates = 0
        private var lastMove = 0L
        private var waitingFallback = false
        private var connected = false
        private var wasConnected = false
        private var granted = false
        private val offered = AtomicReference(AssistanceControlGrant())
        private var extended = false
        private var clipboardNonce: String? = null
        private var clipboardSequence = 0
        private val awaitingClipboard = AtomicReference<ClipboardRequest?>()
        private var clipboardCompletion: ((ClipboardReply) -> Unit)? = null
        private val clipboardTimeout = Runnable { cancelClipboard(ClipboardIssue.Timeout) }
        private var timeout: Runnable? = null
        private var stats: Runnable? = null
        private var statsGeneration = 0
        private val sampler = AssistanceStatsSampler()
        private val streamSync = AssistanceStreamSync()
        private var controlRequestTimeout: Runnable? = null
        private var cursorMode = AssistanceCursorSelection()
        private var cursorRetry: Runnable? = null
        private var qualityRequestTimeout: Runnable? = null
        private var formatRequestTimeout: Runnable? = null
        private var displayTimeout: Runnable? = null
        private var displayAwaitingFrame: AssistanceDisplay? = null
        private var displayFrameSink: VideoSink? = null
        private val incoming = mutableListOf<IceCandidate>()
        private val outgoing = mutableListOf<IceCandidate>()
        private val mediaLineIndices = buildMap {
            var index = -1
            for (line in offer.lineSequence()) {
                if (line.startsWith("m=")) index++
                if (line.startsWith("a=mid:")) put(line.substring(6), index)
            }
        }

        private fun active() = running === owner && owner.round === this
        private fun post(run: () -> Unit) { main.post { if (active()) guarded(run) } }

        fun start(ice: List<PeerConnection.IceServer>) {
            val config = PeerConnection.RTCConfiguration(ice).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
                iceTransportsType = if (epoch == 0) PeerConnection.IceTransportsType.ALL else PeerConnection.IceTransportsType.RELAY
            }
            val current = peerFactory().createPeerConnection(config, observer) ?: error("peer unavailable")
            peer = current
            current.setAudioRecording(false)
            current.setAudioPlayout(false)
            schedule(owner.negotiationTimeout(epoch))
            current.setRemoteDescription(sdpObserver(set = {
                remoteDescriptionSet = true
                incoming.forEach { check(current.addIceCandidate(it)) }
                incoming.clear()
                current.createAnswer(sdpObserver(created = { answer ->
                    current.setLocalDescription(sdpObserver(set = { publishAnswer(current) }), answer)
                }), MediaConstraints())
            }), SessionDescription(SessionDescription.Type.OFFER, offer))
        }

        fun addCandidate(value: JsonObject) {
            val candidate = value.requiredString("candidate")
            require(candidate.length <= 2048 && ++remoteCandidates <= 128)
            if (candidate.isEmpty()) return
            require(candidate.startsWith("candidate:") && candidateAllowed(candidate, epoch))
            val mid = (value["sdpMid"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            val line = (value["sdpMLineIndex"] as? JsonPrimitive)?.intOrNull ?: mediaLineIndices[mid]
                ?: error("missing media line index")
            require(line in 0..8 && (mid == null || mid.length <= 64))
            val wire = IceCandidate(mid, line, candidate)
            if (!remoteDescriptionSet) incoming.add(wire) else check(peer?.addIceCandidate(wire) == true)
        }

        private fun publishAnswer(current: PeerConnection) {
            val answer = current.localDescription?.description ?: error("local SDP absent")
            require(answer.length in 1..18_000)
            owner.sendSignal(buildJsonObject {
                put("type", "description"); put("epoch", epoch)
                put("description", buildJsonObject { put("type", "answer"); put("sdp", answer) })
            })
            localDescriptionSent = true
            outgoing.forEach(::publishCandidate)
            outgoing.clear()
        }

        private fun publishCandidate(value: IceCandidate) {
            owner.sendSignal(buildJsonObject {
                put("type", "candidate"); put("epoch", epoch)
                put("candidate", buildJsonObject {
                    put("candidate", value.sdp); value.sdpMid?.let { put("sdpMid", it) }; put("sdpMLineIndex", value.sdpMLineIndex)
                })
            })
        }

        private val observer = object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = post {
                if (state == PeerConnection.IceConnectionState.FAILED && !waitingFallback) {
                    connected = false
                    offered.set(AssistanceControlGrant())
                    updateGrant(false)
                    resetPeerDetails()
                    mutableState.value = mutableState.value.copy(path = null,
                        phase = if (epoch == 0) AssistanceViewerPhase.NEGOTIATING else AssistanceViewerPhase.FALLBACK)
                    schedule(0)
                }
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
            override fun onAddStream(stream: MediaStream) = Unit
            override fun onRemoveStream(stream: MediaStream) = Unit
            override fun onRenegotiationNeeded() = Unit
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) = post {
                when (state) {
                    PeerConnection.PeerConnectionState.CONNECTED -> {
                        connected = true
                        wasConnected = true
                        waitingFallback = false
                        timeout?.let(main::removeCallbacks)
                        mutableState.value = mutableState.value.copy(phase = AssistanceViewerPhase.CONNECTED)
                        applyOfferedGrant()
                        pollStats()
                    }
                    PeerConnection.PeerConnectionState.DISCONNECTED, PeerConnection.PeerConnectionState.FAILED -> {
                        connected = false
                        offered.set(AssistanceControlGrant())
                        updateGrant(false)
                        resetPeerDetails()
                        if (!waitingFallback) {
                            mutableState.value = mutableState.value.copy(path = null,
                                phase = if (epoch == 0) AssistanceViewerPhase.NEGOTIATING else AssistanceViewerPhase.FALLBACK)
                            schedule(if (state == PeerConnection.PeerConnectionState.FAILED) 0 else 8_000)
                        }
                    }
                    else -> Unit
                }
            }
            override fun onIceCandidate(candidate: IceCandidate) = post {
                require(++localCandidates <= 128)
                if (localDescriptionSent) publishCandidate(candidate) else outgoing.add(candidate)
            }
            override fun onTrack(transceiver: RtpTransceiver) = post {
                val track = transceiver.receiver.track()
                if (track is AudioTrack) {
                    track.setEnabled(false)
                    if (sound == null) {
                        sound = track
                        setAudio(mutableState.value.audio)
                    }
                    return@post
                }
                if (track !is VideoTrack) return@post
                if (video != null) return@post
                video = track
                renderer?.let(track::addSink)
                watchDisplayFrame()
            }
            override fun onDataChannel(incoming: DataChannel) {
                main.post {
                    when {
                        active() && incoming.label() == channelLabel && channel == null -> guarded { attachChannel(incoming) }
                        active() && incoming.label() == transferChannelLabel && transfers == null -> guarded {
                            transfers = AssistanceTransferLink(incoming, ::clipboardAllowed) { open ->
                                if (active()) mutableState.value = mutableState.value.copy(transferAvailable = open)
                            }
                        }
                        else -> runCatching { incoming.close(); incoming.dispose() }
                    }
                }
            }
        }

        private fun sdpObserver(set: () -> Unit = {}, created: (SessionDescription) -> Unit = {}) = object : SdpObserver {
            override fun onCreateSuccess(description: SessionDescription) = post { created(description) }
            override fun onSetSuccess() = post(set)
            override fun onCreateFailure(error: String) = post { finish("handshakeFailed") }
            override fun onSetFailure(error: String) = post { finish("handshakeFailed") }
        }

        private fun schedule(delay: Long) {
            timeout?.let(main::removeCallbacks)
            timeout = Runnable {
                if (active() && !connected) guarded {
                    if (owner.canRetry(epoch)) {
                        waitingFallback = true
                        mutableState.value = mutableState.value.copy(phase = AssistanceViewerPhase.FALLBACK, path = null)
                        owner.sendSignal(buildJsonObject { put("type", "retry"); put("epoch", epoch) })
                        timeout = Runnable { if (active() && !connected) finish("connectionFailed") }
                            .also { main.postDelayed(it, 25_000) }
                    } else finish(if (owner.hasTurn()) "connectionFailed" else "noRelay")
                }
            }.also { main.postDelayed(it, delay) }
        }

        private fun pollStats() {
            stats?.let(main::removeCallbacks)
            streamSync.poll(SystemClock.uptimeMillis(), connected, mutableState.value.quality)?.let(::sendChannel)
            val generation = statsGeneration
            peer?.getStats { report ->
                post {
                    if (!connected || generation != statsGeneration) return@post
                    val (path, metrics) = sampler.sample(report) ?: return@post
                    mutableState.value = mutableState.value.copy(path = path, metrics = metrics)
                    if (mutableState.value.quality != null) sendChannel(metrics.toWire().toString())
                }
            }
            stats = Runnable { if (active() && connected) guarded(::pollStats) }.also { main.postDelayed(it, 2_000) }
        }

        private fun attachChannel(incoming: DataChannel) {
            channel = incoming
            val scheduled = AtomicBoolean()
            val grantRevoked = AtomicBoolean()
            val latestCursor = AtomicReference<AssistanceCursorMode?>()
            val scheduledCursor = AtomicBoolean()
            val latestHostVideoStats = AtomicReference<AssistanceHostVideoStats?>()
            val scheduledHostVideoStats = AtomicBoolean()
            val latestQuality = AtomicReference<QualityReport?>()
            val scheduledQuality = AtomicBoolean()
            val latestOptions = AtomicReference<AssistanceStreamOptions?>()
            val scheduledOptions = AtomicBoolean()
            val latestDisplays = AtomicReference<AssistanceDisplayList?>()
            val scheduledDisplays = AtomicBoolean()
            incoming.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previousAmount: Long) = Unit
                override fun onStateChange() = post {
                    if (incoming.state() == DataChannel.State.OPEN) {
                        applyOfferedGrant()
                    } else if (incoming.state() != DataChannel.State.CONNECTING) {
                        offered.set(AssistanceControlGrant())
                        latestCursor.set(null)
                        latestHostVideoStats.set(null)
                        latestQuality.set(null)
                        latestOptions.set(null)
                        latestDisplays.set(null)
                        updateGrant(false)
                        resetPeerDetails()
                    }
                }
                override fun onMessage(buffer: DataChannel.Buffer) {
                    if (buffer.binary || buffer.data.remaining() !in 13..clipboardFrameMaxBytes) return
                    if (buffer.data.remaining() > AssistanceDisplayList.maxMessageBytes && awaitingClipboard.get() == null) return
                    val bytes = ByteArray(buffer.data.remaining())
                    buffer.data.duplicate().get(bytes)
                    val message = runCatching { bytes.decodeToString(throwOnInvalidSequence = true) }.getOrNull() ?: return
                    if (message.startsWith(clipboardPrefix)) {
                        val request = awaitingClipboard.get() ?: return
                        val reply = request.decode(message) ?: return
                        if (awaitingClipboard.compareAndSet(request, null)) post {
                            if (request.id != clipboardSequence) return@post
                            if (channel === incoming && clipboardAllowed(request.grant)) finishClipboard(reply)
                            else cancelClipboard()
                        }
                        return
                    }
                    if (bytes.size > AssistanceDisplayList.maxMessageBytes) return
                    if (message == "audio-capability-v1" || (message.length <= 48 && message.startsWith("audio-v1:"))) {
                        post {
                            if (channel === incoming && incoming.state() == DataChannel.State.OPEN) {
                                val current = mutableState.value.audio
                                val audioGrant = if (active() && connected && granted) {
                                    clipboardNonce?.takeIf { offered.get().clipboardNonce == it }
                                } else null
                                val next = current.response(message, audioGrant)
                                if (next != current) setAudio(next)
                            }
                        }
                        return
                    }
                    if (message.startsWith('{')) {
                        val frame = runCatching { wireJson.parseToJsonElement(message).jsonObject }.getOrNull() ?: return
                        if (frame["type"] == JsonPrimitive("cursor-mode")) {
                            val mode = AssistanceCursorMode.read(frame) ?: return
                            latestCursor.set(mode)
                            if (scheduledCursor.compareAndSet(false, true)) post {
                                scheduledCursor.set(false)
                                val value = latestCursor.getAndSet(null)
                                if (value != null && channel === incoming && incoming.state() == DataChannel.State.OPEN && connected) {
                                    cursorMode.acknowledge(value)
                                    updateCursorVisibility()
                                }
                            }
                            return
                        }
                        if (frame["type"] == JsonPrimitive("host-video-stats")) {
                            val stats = AssistanceHostVideoStats.read(frame) ?: return
                            latestHostVideoStats.set(stats)
                            if (scheduledHostVideoStats.compareAndSet(false, true)) post {
                                scheduledHostVideoStats.set(false)
                                val value = latestHostVideoStats.getAndSet(null)
                                if (value != null && channel === incoming && incoming.state() == DataChannel.State.OPEN &&
                                    (connected || !wasConnected)) mutableState.value = mutableState.value.copy(hostVideoStats = value)
                            }
                            return
                        }
                        if (frame["type"] == JsonPrimitive("display-list")) {
                            val displays = AssistanceDisplayList.read(frame) ?: return
                            latestDisplays.set(displays)
                            if (scheduledDisplays.compareAndSet(false, true)) post {
                                scheduledDisplays.set(false)
                                val value = latestDisplays.getAndSet(null)
                                if (value != null && channel === incoming && incoming.state() == DataChannel.State.OPEN &&
                                    (connected || !wasConnected)) updateDisplays(value)
                            }
                            return
                        }
                        if (frame["type"] == JsonPrimitive("stream-options")) {
                            val options = AssistanceStreamOptions.read(frame) ?: return
                            latestOptions.set(options)
                            if (scheduledOptions.compareAndSet(false, true)) post {
                                scheduledOptions.set(false)
                                val value = latestOptions.getAndSet(null)
                                if (value != null && channel === incoming && incoming.state() == DataChannel.State.OPEN &&
                                    (connected || !wasConnected)) updateStreamOptions(value)
                            }
                            return
                        }
                        val quality = QualityReport.read(frame) ?: return
                        latestQuality.set(quality)
                        if (scheduledQuality.compareAndSet(false, true)) post {
                            scheduledQuality.set(false)
                            val value = latestQuality.getAndSet(null)
                            if (value != null && channel === incoming && incoming.state() == DataChannel.State.OPEN &&
                                (connected || !wasConnected)) updateQuality(value)
                        }
                        return
                    }
                    if (AssistanceControlGrant().receive(message) == null) return
                    if (message == "input-disabled") grantRevoked.set(true)
                    offered.updateAndGet { grant -> grant.receive(message) ?: grant }
                    if (scheduled.compareAndSet(false, true)) post {
                        scheduled.set(false)
                        if (channel === incoming) {
                            if (grantRevoked.getAndSet(false)) cursorMode.revoke()
                            applyOfferedGrant()
                        }
                    }
                }
            })
        }

        private fun applyOfferedGrant() {
            val grant = offered.get().available(connected, channel?.state() == DataChannel.State.OPEN)
            updateGrant(grant.enabled, grant.extended, grant.clipboardNonce)
        }

        private fun updateGrant(enabled: Boolean, additionalInput: Boolean = false, nonce: String? = null) {
            if (!enabled && granted) cursorMode.revoke()
            if (nonce != clipboardNonce) {
                cancelClipboard()
                transfers?.cancel()
                setAudio(mutableState.value.audio.stop())
            }
            clipboardNonce = nonce
            granted = enabled
            extended = enabled && additionalInput
            controlRequestTimeout?.let(main::removeCallbacks)
            controlRequestTimeout = null
            mutableState.value = mutableState.value.copy(
                controlEnabled = enabled, extendedControl = extended, controlRequestPending = false,
                clipboardAvailable = enabled && nonce != null,
            )
            refreshCursorMode()
        }

        private fun wantsLocalCursor() = preferLocalCursor && granted && offered.get().enabled && !suppressLocalInput

        private fun updateCursorVisibility() {
            val visible = cursorMode.showsLocal(wantsLocalCursor())
            if (mutableState.value.localCursorAcknowledged != visible) {
                mutableState.value = mutableState.value.copy(localCursorAcknowledged = visible)
            }
        }

        fun refreshCursorMode(retry: Boolean = true) {
            cursorRetry?.let(main::removeCallbacks)
            cursorRetry = null
            updateCursorVisibility()
            val mode = cursorMode.pending(wantsLocalCursor()) ?: return
            val current = channel ?: return
            if (sendChannel(mode.toWire().toString())) {
                cursorMode.sent(mode)
                updateCursorVisibility()
            } else if (retry && connected && current.state() == DataChannel.State.OPEN) {
                cursorRetry = Runnable {
                    if (active() && channel === current) refreshCursorMode(retry = false)
                }.also { main.postDelayed(it, 250) }
            }
        }

        private fun updateQuality(report: QualityReport) {
            qualityRequestTimeout?.let(main::removeCallbacks)
            qualityRequestTimeout = null
            mutableState.value = mutableState.value.copy(
                quality = report.mode,
                pendingQuality = null,
                qualityNotice = if (report.accepted) null else AssistanceQualityNotice.Rejected,
            )
        }

        private fun updateStreamOptions(options: AssistanceStreamOptions) {
            formatRequestTimeout?.let(main::removeCallbacks)
            formatRequestTimeout = null
            mutableState.value = mutableState.value.copy(
                streamOptions = options,
                pendingFormat = null,
                formatNotice = if (options.accepted) null else AssistanceQualityNotice.Rejected,
            )
        }

        private fun resetPeerDetails() {
            statsGeneration++
            setAudio(mutableState.value.audio.stop())
            sampler.reset()
            streamSync.reset()
            cursorRetry?.let(main::removeCallbacks)
            cursorRetry = null
            cursorMode = AssistanceCursorSelection()
            qualityRequestTimeout?.let(main::removeCallbacks)
            qualityRequestTimeout = null
            formatRequestTimeout?.let(main::removeCallbacks)
            formatRequestTimeout = null
            cancelDisplayTimeout()
            stopDisplayFrameWatch()
            mutableState.value = mutableState.value.copy(
                localCursorAcknowledged = false,
                metrics = AssistanceStreamStats(), hostVideoStats = null, quality = null, pendingQuality = null, qualityNotice = null,
                streamOptions = null, pendingFormat = null, formatNotice = null,
                displays = null, pendingDisplay = null, displayNotice = null, displayInputPaused = false,
            )
        }

        fun requestControl() {
            if (granted || mutableState.value.controlRequestPending || !sendChannel("input-request")) return
            mutableState.value = mutableState.value.copy(controlRequestPending = true)
            controlRequestTimeout = Runnable {
                if (active()) mutableState.value = mutableState.value.copy(controlRequestPending = false)
            }.also { main.postDelayed(it, 15_000) }
        }

        fun requestQuality(mode: AssistanceQuality) {
            val snapshot = mutableState.value
            if (snapshot.quality == null || snapshot.quality == mode || snapshot.pendingQuality != null ||
                mode !in snapshot.bitrateChoices) return
            val request = buildJsonObject { put("type", "stream-quality-request"); put("mode", mode.wire) }
            if (!sendChannel(request.toString())) return
            mutableState.value = snapshot.copy(pendingQuality = mode, qualityNotice = null)
            qualityRequestTimeout = Runnable {
                if (active()) mutableState.value = mutableState.value.copy(
                    pendingQuality = null, qualityNotice = AssistanceQualityNotice.TimedOut,
                )
            }.also { main.postDelayed(it, 8_000) }
        }

        fun requestFormat(format: AssistanceCaptureFormat) {
            val snapshot = mutableState.value
            val options = snapshot.streamOptions ?: return
            if (format !in options.formats || options.current?.format == format || snapshot.pendingFormat != null ||
                snapshot.pendingDisplay != null || snapshot.displayInputPaused) return
            if (!sendChannel(format.toRequest().toString())) return
            cancelClipboard()
            transfers?.cancel()
            mutableState.value = mutableState.value.copy(pendingFormat = format, formatNotice = null)
            formatRequestTimeout = Runnable {
                if (active()) mutableState.value = mutableState.value.copy(
                    pendingFormat = null, formatNotice = AssistanceQualityNotice.TimedOut,
                )
            }.also { main.postDelayed(it, 8_000) }
        }

        fun requestDisplay(id: String) {
            val snapshot = mutableState.value
            val displays = snapshot.displays ?: return
            if (snapshot.pendingFormat != null || snapshot.pendingDisplay != null ||
                (displays.selected == id && !snapshot.displayInputPaused) ||
                displays.displays.none { it.id == id }) return
            val request = buildJsonObject { put("type", "display-select"); put("id", id) }
            if (!sendChannel(request.toString())) return
            stopDisplayFrameWatch()
            cancelClipboard()
            transfers?.cancel()
            mutableState.value = mutableState.value.copy(pendingDisplay = id, displayNotice = null, displayInputPaused = true)
            scheduleDisplayTimeout()
        }

        private fun updateDisplays(report: AssistanceDisplayList) {
            val snapshot = mutableState.value
            val active = report.active ?: return
            val failed = report.failed || snapshot.pendingDisplay?.let { it != report.selected } == true
            val changed = snapshot.displays?.active?.let { it != active } == true
            val waitForFrame = changed || (snapshot.displayInputPaused && !failed)
            cancelDisplayTimeout()
            stopDisplayFrameWatch()
            mutableState.value = snapshot.copy(
                displays = report, pendingDisplay = null, displayInputPaused = waitForFrame,
                displayNotice = if (failed) AssistanceDisplayNotice.Rejected else null,
            )
            if (waitForFrame) {
                cancelClipboard()
                transfers?.cancel()
                displayAwaitingFrame = active
                watchDisplayFrame()
                scheduleDisplayTimeout()
            }
        }

        private fun watchDisplayFrame() {
            val expected = displayAwaitingFrame ?: return
            val track = video ?: return
            if (displayFrameSink != null) return
            val received = AtomicBoolean()
            val sink = object : VideoSink {
                override fun onFrame(frame: VideoFrame) {
                    val width = frame.rotatedWidth
                    val height = frame.rotatedHeight
                    if (!expected.matchesFrame(width, height) || !received.compareAndSet(false, true)) return
                    post {
                        if (displayFrameSink !== this) return@post
                        cancelDisplayTimeout()
                        stopDisplayFrameWatch()
                        val snapshot = mutableState.value
                        mutableState.value = snapshot.copy(
                            videoWidth = width, videoHeight = height, displayInputPaused = false,
                            displayNotice = snapshot.displayNotice?.takeUnless { it == AssistanceDisplayNotice.TimedOut },
                        )
                    }
                }
            }
            displayFrameSink = sink
            track.addSink(sink)
        }

        private fun stopDisplayFrameWatch() {
            displayFrameSink?.let { video?.removeSink(it) }
            displayFrameSink = null
            displayAwaitingFrame = null
        }

        private fun scheduleDisplayTimeout() {
            cancelDisplayTimeout()
            displayTimeout = Runnable {
                if (active()) mutableState.value = mutableState.value.copy(pendingDisplay = null, displayNotice = AssistanceDisplayNotice.TimedOut)
            }.also { main.postDelayed(it, 10_000) }
        }

        private fun cancelDisplayTimeout() {
            displayTimeout?.let(main::removeCallbacks)
            displayTimeout = null
        }

        fun requestAudio(enabled: Boolean) {
            val audio = mutableState.value.audio
            val nonce = transferGrant()
            if (!enabled) {
                if (audio.playing || audio.pending) {
                    setAudio(audio.stop())
                    clipboardNonce?.takeIf { offered.get().clipboardNonce == it }?.let { sendChannel("audio-v1:$it:off") }
                }
                return
            }
            if (nonce == null || audio.request() == audio) return
            if (sendChannel("audio-v1:$nonce:on")) {
                setAudio(audio.request())
                main.postDelayed(soundTimeout, 12_000)
            } else setAudio(audio.stop(failure = true))
        }

        private fun setAudio(state: AssistanceAudio) {
            if (!state.pending) main.removeCallbacks(soundTimeout)
            val play = state.playing && transferGrant() != null && sound != null
            sound?.setEnabled(play)
            peer?.setAudioPlayout(play)
            mutableState.value = mutableState.value.copy(audio = state)
        }

        fun transferGrant() = clipboardNonce?.takeIf(::clipboardAllowed)

        private fun clipboardAllowed(nonce: String): Boolean {
            val state = mutableState.value
            return active() && connected && granted && !suppressLocalInput && !pickingDocument && !state.displayInputPaused &&
                state.pendingFormat == null && state.videoWidth > 0 && state.videoHeight > 0 &&
                channel?.state() == DataChannel.State.OPEN && clipboardNonce == nonce && offered.get().clipboardNonce == nonce
        }

        fun requestClipboard(action: ClipboardAction, text: String?, complete: (ClipboardReply) -> Unit) {
            val nonce = clipboardNonce
            if (nonce == null || !clipboardAllowed(nonce)) return complete(ClipboardReply(ClipboardIssue.Denied))
            if (clipboardCompletion != null) return complete(ClipboardReply(ClipboardIssue.Unavailable))
            val request = ClipboardRequest(nonce, ++clipboardSequence, action)
            val wire = request.encode(text) ?: return complete(ClipboardReply(text?.let(::clipboardTextIssue) ?: ClipboardIssue.Invalid))
            clipboardCompletion = complete
            awaitingClipboard.set(request)
            mutableState.value = mutableState.value.copy(clipboardBusy = true)
            main.postDelayed(clipboardTimeout, 5_000)
            if (!runCatching { sendChannel(wire) }.getOrDefault(false)) cancelClipboard(ClipboardIssue.Unavailable)
        }

        fun cancelClipboard(issue: ClipboardIssue = ClipboardIssue.Denied) = finishClipboard(ClipboardReply(issue))

        private fun finishClipboard(reply: ClipboardReply) {
            val complete = clipboardCompletion ?: return
            main.removeCallbacks(clipboardTimeout)
            awaitingClipboard.set(null)
            clipboardCompletion = null
            mutableState.value = mutableState.value.copy(clipboardBusy = false)
            complete(reply)
        }

        private fun sendChannel(message: String): Boolean {
            val current = channel ?: return false
            if (!connected || current.state() != DataChannel.State.OPEN || current.bufferedAmount() > 2048) return false
            val data = ByteBuffer.wrap(message.toByteArray(Charsets.UTF_8))
            return current.send(DataChannel.Buffer(data, false))
        }

        fun sendInput(frame: JsonObject): Boolean {
            val current = channel ?: return false
            val offeredGrant = offered.get()
            if (suppressLocalInput || pickingDocument || mutableState.value.displayInputPaused || !connected || !granted || !offeredGrant.enabled ||
                current.state() != DataChannel.State.OPEN || current.bufferedAmount() > 2048) return false
            val now = SystemClock.uptimeMillis()
            val type = frame.requiredString("type")
            if ((type == "drag" || type == "text") && (!extended || !offeredGrant.extended)) return false
            if (type == "move") {
                if (now - lastMove < pointerMoveIntervalMs) return false
                lastMove = now
            }
            val data = ByteBuffer.wrap(frame.toString().toByteArray(Charsets.UTF_8))
            if (!current.send(DataChannel.Buffer(data, false))) {
                offered.set(AssistanceControlGrant())
                updateGrant(false)
                return false
            }
            return true
        }

        fun dispose() {
            cancelClipboard()
            main.removeCallbacks(soundTimeout)
            sound?.setEnabled(false)
            sound = null
            peer?.setAudioPlayout(false)
            transfers?.dispose()
            transfers = null
            timeout?.let(main::removeCallbacks)
            stats?.let(main::removeCallbacks)
            controlRequestTimeout?.let(main::removeCallbacks)
            cursorRetry?.let(main::removeCallbacks)
            qualityRequestTimeout?.let(main::removeCallbacks)
            formatRequestTimeout?.let(main::removeCallbacks)
            cancelDisplayTimeout()
            stopDisplayFrameWatch()
            renderer?.let { view -> video?.removeSink(view); view.clearImage() }
            video = null
            channel?.let { it.unregisterObserver(); it.close(); it.dispose() }
            channel = null
            peer?.dispose()
            peer = null
        }
    }

    private fun guarded(run: () -> Unit) {
        try { run() } catch (_: Exception) { finish("handshakeFailed") }
    }

    private companion object {
        const val origin = "https://remote-assistance.android.lolicode.com"
        const val channelLabel = "remote-assistance-input-v1"
        const val pointerMoveIntervalMs = 12L
        val keyPattern = Regex("(?:Key[A-Z]|Digit[0-9]|Numpad[0-9]|Arrow(?:Up|Right|Down|Left)|Backspace|Delete|End|Enter|Escape|Home|PageDown|PageUp|Space|Tab|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash)")
        val http = OkHttpClient.Builder().connectTimeout(8, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false).build()
    }
}

private const val assistanceTurnTiersProtocol = "lolicode-turn-tiers-v1"
private val relayCandidate = Regex("\\btyp\\s+relay\\b", RegexOption.IGNORE_CASE)
internal fun candidateAllowed(candidate: String, epoch: Int) = relayCandidate.containsMatchIn(candidate) == (epoch > 0)

internal fun validateOffer(sdp: String, epoch: Int) {
    require(sdp.length in 1..18_000 && '\u0000' !in sdp)
    val lines = sdp.lineSequence().toList()
    require(lines.size <= 512 && lines.firstOrNull() == "v=0")
    val media = lines.filter { it.startsWith("m=") }
    require(media.size <= 3 && media.count { it.startsWith("m=video ") } == 1 &&
        media.count { it.startsWith("m=audio ") } <= 1 && media.count { it.startsWith("m=application ") } <= 1 &&
        media.all { it.startsWith("m=video ") || it.startsWith("m=audio ") || it.startsWith("m=application ") })
    require(lines.filter { it.startsWith("a=candidate:") }.all { candidateAllowed(it, epoch) })
}

internal class AssistanceIcePlan(
    private val legacy: List<AssistanceIceServer>,
    private val tiers: List<AssistanceIceServer>,
) {
    val lastEpoch = when {
        tiers.isNotEmpty() -> tiers.size
        legacy.any(AssistanceIceServer::hasTurn) -> 1
        else -> 0
    }

    fun acceptsOffer(previousEpoch: Int?, epoch: Int) =
        epoch in 0..lastEpoch && epoch == (previousEpoch?.plus(1) ?: 0)

    fun serversFor(epoch: Int) = if (epoch == 0 || tiers.isEmpty()) legacy else listOf(tiers[epoch - 1])

    fun negotiationTimeout(epoch: Int): Long = when {
        epoch == 0 -> 5_000
        epoch == 1 && lastEpoch == 2 -> 10_000
        else -> 20_000
    }
}

internal data class AssistanceIceServer(val urls: List<String>, val username: String?, val credential: String?) {
    fun hasTurn() = urls.any { it.startsWith("turn:") || it.startsWith("turns:") }

    fun forEpoch(epoch: Int): List<PeerConnection.IceServer> {
        val selected = urls.filter { if (epoch == 0) it.startsWith("stun:") || it.startsWith("stuns:") else it.startsWith("turn:") || it.startsWith("turns:") }
        if (selected.isEmpty()) return emptyList()
        val builder = PeerConnection.IceServer.builder(selected)
        if (epoch > 0) builder.setUsername(checkNotNull(username)).setPassword(checkNotNull(credential))
        return listOf(builder.createIceServer())
    }

    companion object {
        private val urlFormat = Regex("(?:stuns?|turns?):(?:[A-Za-z0-9_.-]+|\\[[A-Fa-f0-9:]+])(?::[0-9]{1,5})?(?:\\?transport=(?:udp|tcp))?")

        fun parseTiers(raw: JsonElement?): List<AssistanceIceServer> {
            if (raw == null) return emptyList()
            val tiers = raw as? JsonArray ?: error("invalid TURN tiers")
            require(tiers.size == 2)
            val servers = tiers.map { parse(it.jsonObject) }
            val urls = servers.flatMap { it.urls }
            require(urls.distinct().size == urls.size && urls.all { it.startsWith("turn:") || it.startsWith("turns:") })
            return servers
        }

        fun parse(value: JsonObject): AssistanceIceServer {
            val urls = when (val raw = value["urls"]) {
                is JsonPrimitive -> listOf(raw)
                is JsonArray -> raw.map { it as? JsonPrimitive ?: error("invalid ICE URL") }
                else -> error("missing ICE URLs")
            }.map { require(it.isString && it.content.length <= 255 && urlFormat.matches(it.content)); it.content }
            require(urls.size in 1..12)
            val username = value["username"]?.let { value.requiredString("username").takeIf { it.length in 1..256 } }
            val password = value["credential"]?.let { value.requiredString("credential").takeIf { it.length in 1..256 } }
            require(urls.none { it.startsWith("turn") } || (username != null && password != null))
            return AssistanceIceServer(urls, username, password)
        }
    }
}
