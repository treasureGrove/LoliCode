package art.treasuregrove.lolicode.mobile.data

import android.content.Context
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
    val controlRequestPending: Boolean = false,
    val metrics: AssistanceStreamStats = AssistanceStreamStats(),
    val quality: AssistanceQuality? = null,
    val pendingQuality: AssistanceQuality? = null,
    val qualityNotice: AssistanceQualityNotice? = null,
    val displays: AssistanceDisplayList? = null,
    val pendingDisplay: String? = null,
    val displayNotice: AssistanceDisplayNotice? = null,
    val displayInputPaused: Boolean = false,
    val error: String? = null,
    val videoWidth: Int = 0,
    val videoHeight: Int = 0,
)

enum class AssistanceQualityNotice { Rejected, TimedOut }

internal data class AssistanceControlGrant(val enabled: Boolean = false, val extended: Boolean = false) {
    fun receive(message: String): AssistanceControlGrant? = when (message) {
        "input-enabled" -> AssistanceControlGrant(enabled = true)
        "input-disabled" -> AssistanceControlGrant()
        "input-capabilities:drag,text" -> copy(extended = enabled)
        else -> null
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
class RemoteAssistanceViewer(context: Context) : AutoCloseable {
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
    fun sendText(text: String) {
        if (!validAssistanceText(text)) return
        ui { running?.round?.sendInput(buildJsonObject { put("type", "text"); put("text", text) }) }
    }
    fun sendKey(code: String, shift: Boolean = false) {
        if (!keyPattern.matches(code)) return
        ui { running?.round?.sendInput(buildJsonObject { put("type", "key"); put("code", code); put("shift", shift) }) }
    }

    fun end() = ui { finish() }

    fun setLocalViewOnly(enabled: Boolean) = ui { suppressLocalInput = enabled }

    fun requestControl() = ui { running?.round?.requestControl() }

    fun requestQuality(mode: AssistanceQuality) = ui { running?.round?.requestQuality(mode) }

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
        private var ice = emptyList<AssistanceIceServer>()
        private var expiry: Runnable? = null
        var round: Round? = null
            private set
        private val queuedFrames = AtomicInteger()

        private fun schedule(delay: Long, error: String) {
            expiry?.let(main::removeCallbacks)
            expiry = Runnable { if (running === this) finish(error) }.also { main.postDelayed(it, delay) }
        }

        fun start(url: String) {
            schedule(10_000, "signalUnavailable")
            val request = Request.Builder().url(url).header("Origin", origin).build()
            socket = http.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = post {
                    send(buildJsonObject { put("type", "join"); put("room", room); put("role", "viewer"); ticket?.let { put("ticket", it) } }.toString())
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (queuedFrames.incrementAndGet() > 160 || text.length > ASSISTANCE_SIGNAL_MAX_BYTES) {
                        queuedFrames.decrementAndGet()
                        webSocket.cancel()
                        post { finish("handshakeFailed") }
                        return
                    }
                    main.post {
                        queuedFrames.decrementAndGet()
                        if (running === this@Connection) guarded { receive(text) }
                    }
                }
                override fun onMessage(webSocket: WebSocket, bytes: ByteString) = post { finish("handshakeFailed") }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    post { finish(when (code) { 4001 -> "peerLeft"; 4002 -> "expired"; else -> "signalUnavailable" }) }
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    response?.body?.close()
                    post { finish("signalUnavailable") }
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
                    paired = true
                    schedule(frame.long("ttlMs").coerceIn(0, 3_600_000), "expired")
                    sendSignal(buildJsonObject { put("type", "hello") })
                }
                "signal" -> {
                    require(paired)
                    receiveSignal(cipher.open(frame))
                }
                else -> error("unsupported signaling frame")
            }
        }

        private fun receiveSignal(message: JsonObject) {
            val epoch = message.long("epoch")
            require(epoch in 0L..1L)
            val current = round
            if (current != null && epoch < current.epoch) return
            when (message.requiredString("type")) {
                "description" -> {
                    require(if (epoch == 0L) current == null else current?.epoch == 0 && hasTurn())
                    val description = message["description"]?.jsonObject ?: error("missing description")
                    val sdp = description.requiredString("sdp")
                    require(description.requiredString("type") == "offer")
                    validateOffer(sdp, epoch.toInt())
                    current?.dispose()
                    val next = Round(this, epoch.toInt(), sdp)
                    round = next
                    mutableState.value = AssistanceViewerState(phase = if (epoch == 0L) AssistanceViewerPhase.NEGOTIATING else AssistanceViewerPhase.FALLBACK)
                    next.start(ice.flatMap { it.forEpoch(next.epoch) })
                }
                "candidate" -> {
                    require(current != null && epoch == current.epoch.toLong())
                    current.addCandidate(message["candidate"]?.jsonObject ?: error("missing candidate"))
                }
                else -> error("unsupported remote signal")
            }
        }

        fun hasTurn(): Boolean = ice.any { it.urls.any { url -> url.startsWith("turn:") || url.startsWith("turns:") } }

        private fun send(frame: String) { check(socket?.send(frame) == true) }
        fun sendSignal(message: JsonObject) = send(cipher.seal(message))

        fun dispose() {
            expiry?.let(main::removeCallbacks)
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
        private var timeout: Runnable? = null
        private var stats: Runnable? = null
        private var statsGeneration = 0
        private val sampler = AssistanceStatsSampler()
        private var controlRequestTimeout: Runnable? = null
        private var qualityRequestTimeout: Runnable? = null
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
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
                iceTransportsType = if (epoch == 0) PeerConnection.IceTransportsType.ALL else PeerConnection.IceTransportsType.RELAY
            }
            val current = peerFactory().createPeerConnection(config, observer) ?: error("peer unavailable")
            peer = current
            current.setAudioRecording(false)
            current.setAudioPlayout(false)
            schedule(if (epoch == 0) 12_000 else 20_000)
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
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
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
                val track = transceiver.receiver.track() as? VideoTrack ?: return@post
                if (video != null) return@post
                video = track
                renderer?.let(track::addSink)
                watchDisplayFrame()
            }
            override fun onDataChannel(incoming: DataChannel) {
                main.post {
                    if (!active() || channel != null || incoming.label() != channelLabel) {
                        runCatching { incoming.close(); incoming.dispose() }
                    } else guarded { attachChannel(incoming) }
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
                    if (epoch == 0 && owner.hasTurn()) {
                        waitingFallback = true
                        mutableState.value = mutableState.value.copy(phase = AssistanceViewerPhase.FALLBACK, path = null)
                        owner.sendSignal(buildJsonObject { put("type", "retry"); put("epoch", 0) })
                        timeout = Runnable { if (active() && !connected) finish("connectionFailed") }
                            .also { main.postDelayed(it, 25_000) }
                    } else finish(if (owner.hasTurn()) "connectionFailed" else "noRelay")
                }
            }.also { main.postDelayed(it, delay) }
        }

        private fun pollStats() {
            stats?.let(main::removeCallbacks)
            val generation = statsGeneration
            peer?.getStats { report ->
                post {
                    if (!connected || generation != statsGeneration) return@post
                    val pairs = selectedPairs(report)
                    val metrics = sampler.sample(inboundVideo(report), pairs.firstNotNullOfOrNull {
                        (it.members["currentRoundTripTime"] as? Number)?.toDouble()
                    })
                    mutableState.value = mutableState.value.copy(path = selectedPath(report, pairs), metrics = metrics)
                    if (mutableState.value.quality != null) sendChannel(metrics.toWire().toString())
                }
            }
            stats = Runnable { if (active() && connected) guarded(::pollStats) }.also { main.postDelayed(it, 2_000) }
        }

        private fun attachChannel(incoming: DataChannel) {
            channel = incoming
            val scheduled = AtomicBoolean()
            val latestQuality = AtomicReference<QualityReport?>()
            val scheduledQuality = AtomicBoolean()
            val latestDisplays = AtomicReference<AssistanceDisplayList?>()
            val scheduledDisplays = AtomicBoolean()
            incoming.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previousAmount: Long) = Unit
                override fun onStateChange() = post {
                    if (incoming.state() == DataChannel.State.OPEN) {
                        applyOfferedGrant()
                    } else if (incoming.state() != DataChannel.State.CONNECTING) {
                        offered.set(AssistanceControlGrant())
                        latestQuality.set(null)
                        latestDisplays.set(null)
                        updateGrant(false)
                        resetPeerDetails()
                    }
                }
                override fun onMessage(buffer: DataChannel.Buffer) {
                    if (buffer.binary || buffer.data.remaining() !in 13..AssistanceDisplayList.maxMessageBytes) return
                    val bytes = ByteArray(buffer.data.remaining())
                    buffer.data.duplicate().get(bytes)
                    val message = bytes.toString(Charsets.UTF_8)
                    if (message.startsWith('{')) {
                        val frame = runCatching { wireJson.parseToJsonElement(message).jsonObject }.getOrNull() ?: return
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
                        val quality = QualityReport.read(message) ?: return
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
                    offered.updateAndGet { grant -> grant.receive(message) ?: grant }
                    if (scheduled.compareAndSet(false, true)) post {
                        scheduled.set(false)
                        if (channel === incoming) applyOfferedGrant()
                    }
                }
            })
        }

        private fun applyOfferedGrant() {
            val grant = offered.get().available(connected, channel?.state() == DataChannel.State.OPEN)
            updateGrant(grant.enabled, grant.extended)
        }

        private fun updateGrant(enabled: Boolean, additionalInput: Boolean = false) {
            granted = enabled
            extended = enabled && additionalInput
            controlRequestTimeout?.let(main::removeCallbacks)
            controlRequestTimeout = null
            mutableState.value = mutableState.value.copy(controlEnabled = enabled, extendedControl = extended, controlRequestPending = false)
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

        private fun resetPeerDetails() {
            statsGeneration++
            sampler.reset()
            qualityRequestTimeout?.let(main::removeCallbacks)
            qualityRequestTimeout = null
            cancelDisplayTimeout()
            stopDisplayFrameWatch()
            mutableState.value = mutableState.value.copy(
                metrics = AssistanceStreamStats(), quality = null, pendingQuality = null, qualityNotice = null,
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
            if (snapshot.quality == null || snapshot.quality == mode || snapshot.pendingQuality != null) return
            val request = buildJsonObject { put("type", "stream-quality-request"); put("mode", mode.wire) }
            if (!sendChannel(request.toString())) return
            mutableState.value = snapshot.copy(pendingQuality = mode, qualityNotice = null)
            qualityRequestTimeout = Runnable {
                if (active()) mutableState.value = mutableState.value.copy(
                    pendingQuality = null, qualityNotice = AssistanceQualityNotice.TimedOut,
                )
            }.also { main.postDelayed(it, 8_000) }
        }

        fun requestDisplay(id: String) {
            val snapshot = mutableState.value
            val displays = snapshot.displays ?: return
            if (snapshot.pendingDisplay != null || (displays.selected == id && !snapshot.displayInputPaused) ||
                displays.displays.none { it.id == id }) return
            val request = buildJsonObject { put("type", "display-select"); put("id", id) }
            if (!sendChannel(request.toString())) return
            stopDisplayFrameWatch()
            mutableState.value = snapshot.copy(pendingDisplay = id, displayNotice = null, displayInputPaused = true)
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

        private fun sendChannel(message: String): Boolean {
            val current = channel ?: return false
            if (!connected || current.state() != DataChannel.State.OPEN || current.bufferedAmount() > 2048) return false
            val data = ByteBuffer.wrap(message.toByteArray(Charsets.UTF_8))
            return current.send(DataChannel.Buffer(data, false))
        }

        fun sendInput(frame: JsonObject) {
            val current = channel ?: return
            val offeredGrant = offered.get()
            if (suppressLocalInput || mutableState.value.displayInputPaused || !connected || !granted || !offeredGrant.enabled ||
                current.state() != DataChannel.State.OPEN || current.bufferedAmount() > 2048) return
            val now = SystemClock.uptimeMillis()
            val type = frame.requiredString("type")
            if ((type == "drag" || type == "text") && (!extended || !offeredGrant.extended)) return
            if (type == "move") {
                if (now - lastMove < 35) return
                lastMove = now
            }
            val data = ByteBuffer.wrap(frame.toString().toByteArray(Charsets.UTF_8))
            if (!current.send(DataChannel.Buffer(data, false))) {
                offered.set(AssistanceControlGrant())
                updateGrant(false)
            }
        }

        fun dispose() {
            timeout?.let(main::removeCallbacks)
            stats?.let(main::removeCallbacks)
            controlRequestTimeout?.let(main::removeCallbacks)
            qualityRequestTimeout?.let(main::removeCallbacks)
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
        val keyPattern = Regex("(?:Key[A-Z]|Digit[0-9]|Numpad[0-9]|Arrow(?:Up|Right|Down|Left)|Backspace|Delete|End|Enter|Escape|Home|PageDown|PageUp|Space|Tab|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash)")
        val http = OkHttpClient.Builder().connectTimeout(8, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS)
            .followRedirects(false).followSslRedirects(false).build()
    }
}

private val relayCandidate = Regex("\\btyp\\s+relay\\b", RegexOption.IGNORE_CASE)
private fun candidateAllowed(candidate: String, epoch: Int) = relayCandidate.containsMatchIn(candidate) == (epoch == 1)

private fun validateOffer(sdp: String, epoch: Int) {
    require(sdp.length in 1..18_000 && '\u0000' !in sdp)
    val lines = sdp.lineSequence().toList()
    require(lines.size <= 512 && lines.firstOrNull() == "v=0")
    val media = lines.filter { it.startsWith("m=") }
    require(media.count { it.startsWith("m=video ") } == 1 && media.size <= 2 &&
        media.all { it.startsWith("m=video ") || it.startsWith("m=application ") })
    require(lines.filter { it.startsWith("a=candidate:") }.all { candidateAllowed(it, epoch) })
}

private data class AssistanceIceServer(val urls: List<String>, val username: String?, val credential: String?) {
    fun forEpoch(epoch: Int): List<PeerConnection.IceServer> {
        val selected = urls.filter { if (epoch == 0) it.startsWith("stun:") || it.startsWith("stuns:") else it.startsWith("turn:") || it.startsWith("turns:") }
        if (selected.isEmpty()) return emptyList()
        val builder = PeerConnection.IceServer.builder(selected)
        if (epoch == 1) builder.setUsername(checkNotNull(username)).setPassword(checkNotNull(credential))
        return listOf(builder.createIceServer())
    }

    companion object {
        private val urlFormat = Regex("(?:stuns?|turns?):(?:[A-Za-z0-9_.-]+|\\[[A-Fa-f0-9:]+])(?::[0-9]{1,5})?(?:\\?transport=(?:udp|tcp))?")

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

private fun selectedPairs(report: RTCStatsReport): List<RTCStats> = report.statsMap.values
    .filter { it.type == "transport" }
    .mapNotNull { (it.members["selectedCandidatePairId"] as? String)?.let(report.statsMap::get) }
    .distinctBy { it.id }

private fun inboundVideo(report: RTCStatsReport): InboundAssistanceVideo? {
    val video = report.statsMap.values.asSequence().filter { stats ->
        stats.type == "inbound-rtp" && (stats.members["kind"] ?: stats.members["mediaType"]) == "video"
    }.maxByOrNull { (it.members["framesDecoded"] as? Number)?.toLong() ?: -1 } ?: return null
    val values = video.members
    return InboundAssistanceVideo(
        id = "${video.id}/${values["ssrc"]}", timestampUs = video.timestampUs,
        bytes = (values["bytesReceived"] as? Number)?.toLong(),
        received = (values["packetsReceived"] as? Number)?.toLong(),
        lost = (values["packetsLost"] as? Number)?.toLong(),
        frames = (values["framesDecoded"] as? Number)?.toLong(),
        fps = (values["framesPerSecond"] as? Number)?.toDouble(),
        jitterSeconds = (values["jitter"] as? Number)?.toDouble(),
    )
}

private fun selectedPath(report: RTCStatsReport, pairs: List<RTCStats>): AssistanceViewerPath? {
    val stats = report.statsMap
    val directTypes = setOf("host", "srflx", "prflx")
    var direct = false
    for (pair in pairs) {
        val local = (pair.members["localCandidateId"] as? String)?.let(stats::get)?.members?.get("candidateType")
        val remote = (pair.members["remoteCandidateId"] as? String)?.let(stats::get)?.members?.get("candidateType")
        if (local == "relay" || remote == "relay") return AssistanceViewerPath.RELAY
        if (local in directTypes && remote in directTypes) direct = true
    }
    return if (direct) AssistanceViewerPath.DIRECT else null
}
