package art.treasuregrove.lolicode.mobile.ui

import androidx.activity.compose.LocalActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPath
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPhase
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerState
import art.treasuregrove.lolicode.mobile.data.AssistanceCaptureFormat
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplayNotice
import art.treasuregrove.lolicode.mobile.data.AssistanceHostVideoLimit
import art.treasuregrove.lolicode.mobile.data.AssistanceHostVideoStats
import art.treasuregrove.lolicode.mobile.data.AssistanceQuality
import art.treasuregrove.lolicode.mobile.data.AssistanceQualityNotice
import art.treasuregrove.lolicode.mobile.data.TransferKind
import art.treasuregrove.lolicode.mobile.data.AssistanceAudio
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamStats
import art.treasuregrove.lolicode.mobile.data.RemoteAssistanceViewer
import art.treasuregrove.lolicode.mobile.data.validAssistanceText
import art.treasuregrove.lolicode.mobile.data.ClipboardAction
import art.treasuregrove.lolicode.mobile.data.clipboardTextIssue
import kotlinx.coroutines.delay
import kotlin.math.min
import kotlin.math.roundToInt

private val desktopCanvas = Color(0xFF100D17)
private val desktopChrome = Color(0xFF241A31)
private val desktopInk = Color(0xFFF7EFFF)
private val desktopMuted = Color(0xFFD0B9DF)
private val desktopAccent = Color(0xFFF1C6E8)
private val desktopSelected = Color(0xFF634184)

private enum class DesktopTouchMode(val label: String) {
    Touch("直触"), Pointer("鼠标"), Drag("拖动"),
}

private enum class DesktopPanel(val label: String, val glyph: Glyph) {
    Operation("操作", Glyph.Devices), Keyboard("键盘", Glyph.Keyboard),
    Clipboard("剪贴板", Glyph.File),
    Display("显示", Glyph.Expand), Network("网络", Glyph.Signal),
}

@Composable
internal fun DesktopAssistanceViewer(
    viewer: RemoteAssistanceViewer,
    state: AssistanceViewerState,
    hostName: String?,
    accountConnection: Boolean = false,
    onDisconnect: () -> Unit,
) {
    var hideSystemBars by remember { mutableStateOf(true) }
    var expanded by remember { mutableStateOf(false) }
    var panel by remember { mutableStateOf<DesktopPanel?>(null) }
    var viewOnly by remember { mutableStateOf(false) }
    var mode by remember { mutableStateOf(DesktopTouchMode.Touch) }
    val pointer = remember { mutableStateOf(DesktopPoint(0.5, 0.5)) }
    val toolbarPosition = remember { mutableStateOf(Offset.Zero) }
    val videoReady = state.videoWidth > 0 && state.videoHeight > 0
    val connected = state.phase == AssistanceViewerPhase.CONNECTED
    val canControl = connected && videoReady && state.controlEnabled && !viewOnly && !state.displayInputPaused
    val extended = canControl && state.extendedControl
    val keyboardDraft = remember(viewer, canControl, state.displays?.selected) { mutableStateOf("") }
    val clipboard = rememberDesktopClipboard(viewer, canControl && state.clipboardAvailable && state.pendingFormat == null)
    val transfers = rememberDesktopTransfers(viewer)
    val activeMode = if (mode == DesktopTouchMode.Drag && !extended) DesktopTouchMode.Touch else mode
    val pointerMode = activeMode != DesktopTouchMode.Touch

    fun collapse() {
        expanded = false
        panel = null
    }

    LaunchedEffect(canControl) {
        if (!canControl && panel == DesktopPanel.Keyboard) panel = null
    }
    LaunchedEffect(viewer, pointerMode) { viewer.setPointerCursor(pointerMode) }
    LaunchedEffect(state.displays?.selected) { pointer.value = DesktopPoint(0.5, 0.5) }
    LaunchedEffect(connected) { if (connected) collapse() }
    DesktopImmersiveMode(connected && hideSystemBars)

    val status = viewerStatus(state, accountConnection)
    val title = hostName ?: "远程桌面"
    BoxWithConstraints(Modifier.fillMaxSize().background(desktopCanvas)) {
        val wide = maxWidth > maxHeight && maxWidth >= 560.dp
        fun closeActiveLayer() {
            if (panel == DesktopPanel.Keyboard || (!wide && panel != null)) panel = null else collapse()
        }
        BackHandler(enabled = expanded, onBack = ::closeActiveLayer)
        // Keep the renderer and its aspect-fit coordinate space independent of the controls.
        DesktopFrame(
            Modifier.matchParentSize(), viewer, state, status, title, activeMode, pointer,
            videoReady = videoReady, canControl = canControl && !expanded,
            gesturesEnabled = connected && videoReady && !expanded,
            onMode = { mode = it },
            showLocalCursor = canControl && pointerMode && state.localCursorAcknowledged,
        )
        if (expanded) {
            Box(Modifier.matchParentSize().pointerInput(wide) { detectTapGestures { closeActiveLayer() } })
        }
        val keyboard = panel == DesktopPanel.Keyboard && canControl
        val insets = when {
            !expanded && connected && !wide -> Modifier.safeDrawingPadding().padding(horizontal = 14.dp, vertical = 16.dp)
            wide && expanded && connected && !keyboard -> Modifier
            else -> Modifier.safeContentPadding().padding(8.dp)
        }
        BoxWithConstraints(
            Modifier.matchParentSize().then(insets).then(if (keyboard) Modifier.imePadding() else Modifier),
        ) {
            when {
                !expanded -> DesktopFloatingTools(
                    canControl && !wide, clipboard.available && !wide, toolbarPosition,
                    onOpen = { panel = it; expanded = true },
                )
                !connected -> DesktopOverlaySurface(
                    Modifier.align(Alignment.TopEnd).widthIn(max = 360.dp).fillMaxWidth()
                        .testTag("desktop_floating_panel"),
                ) {
                    DesktopStatusCard(title, status, state.phase == AssistanceViewerPhase.ENDED, ::collapse, onDisconnect)
                }
                keyboard -> DesktopOverlaySurface(
                    Modifier.align(Alignment.BottomCenter).widthIn(max = 580.dp).fillMaxWidth()
                        .heightIn(max = maxHeight).testTag("desktop_floating_panel"),
                ) {
                    DesktopKeyboard(viewer, extended, clipboard, state.clipboardBusy, keyboardDraft,
                        compact = maxHeight < 208.dp,
                        onReturnToMenu = { panel = null }, onCollapse = ::collapse, onDisconnect = onDisconnect)
                }
                else -> {
                    val availableHeight = maxHeight
                    val active = panel ?: if (wide) DesktopPanel.Operation else null
                    val details: @Composable (Modifier, DesktopPanel) -> Unit = { modifier, item ->
                        key(item) {
                            Column(modifier.testTag("desktop_floating_detail_" + item.name.lowercase())
                                .verticalScroll(rememberScrollState()).padding(14.dp)) {
                                DesktopDetailTitle(item.label, title, status)
                                when (item) {
                                    DesktopPanel.Operation -> DesktopOperationTools(
                                        viewer = viewer, pointer = pointer.value, mode = activeMode,
                                        audio = state.audio, audioAllowed = clipboard.available,
                                        canControl = canControl, extended = extended, viewOnly = viewOnly,
                                        grant = state.controlEnabled, requestPending = state.controlRequestPending,
                                        accountConnection = accountConnection,
                                        onOpenKeyboard = { panel = DesktopPanel.Keyboard },
                                        onOpenDisplay = { panel = DesktopPanel.Display }, onDisconnect = onDisconnect,
                                        onMode = { mode = it }, onToggleViewOnly = {
                                            viewOnly = !viewOnly
                                            viewer.setLocalViewOnly(viewOnly)
                                        },
                                    )
                                    DesktopPanel.Display -> DesktopDisplayTools(
                                        state, hideSystemBars, viewer::requestDisplay, viewer::requestQuality, viewer::requestFormat,
                                    ) { hideSystemBars = it }
                                    DesktopPanel.Network -> DesktopNetworkStats(state.metrics, state.hostVideoStats)
                                    DesktopPanel.Clipboard -> DesktopClipboardTools(
                                        clipboard, canControl, state.clipboardBusy, transfers, state.transferAvailable,
                                    )
                                    DesktopPanel.Keyboard -> Unit
                                }
                            }
                        }
                    }
                    val menu: @Composable (Modifier) -> Unit = { modifier ->
                        DesktopDock(
                            modifier = modifier.testTag("desktop_floating_panel"),
                            active = active, vertical = wide, canControl = canControl,
                            onSelect = { choice -> panel = if (!wide && choice == panel) null else choice },
                            onCollapse = ::collapse, onDisconnect = onDisconnect,
                        )
                    }
                    if (wide) {
                        DesktopOverlaySurface(
                            Modifier.align(Alignment.CenterEnd).width(414.dp).fillMaxHeight().testTag("desktop_edge_drawer"),
                            shape = RoundedCornerShape(topStart = 16.dp, bottomStart = 16.dp),
                        ) {
                            Row(Modifier.fillMaxSize()) {
                                val safeContent = WindowInsets.safeContent
                                details(
                                    Modifier.weight(1f).fillMaxHeight().windowInsetsPadding(safeContent.only(WindowInsetsSides.Vertical)),
                                    checkNotNull(active),
                                )
                                VerticalDivider(Modifier.fillMaxHeight(), color = desktopMuted.copy(alpha = 0.18f))
                                Box(
                                    Modifier.fillMaxHeight().background(desktopCanvas.copy(alpha = 0.35f))
                                        .windowInsetsPadding(safeContent.only(WindowInsetsSides.Vertical + WindowInsetsSides.End)),
                                ) {
                                    menu(Modifier.width(68.dp).fillMaxHeight())
                                }
                            }
                        }
                    } else {
                        Column(
                            Modifier.align(Alignment.BottomCenter).widthIn(max = 460.dp).fillMaxWidth().heightIn(max = availableHeight),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            active?.let { item ->
                                DesktopOverlaySurface(Modifier.fillMaxWidth().weight(1f, fill = false)) {
                                    details(Modifier.fillMaxWidth(), item)
                                }
                            }
                            menu(Modifier.fillMaxWidth())
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DesktopOverlaySurface(
    modifier: Modifier, shape: Shape = RoundedCornerShape(16.dp), content: @Composable () -> Unit,
) {
    Surface(
        modifier = modifier.pointerInput(Unit) {
            awaitPointerEventScope { while (true) awaitPointerEvent(PointerEventPass.Final) }
        },
        shape = shape,
        color = desktopChrome,
        contentColor = desktopInk,
        border = BorderStroke(1.dp, desktopMuted.copy(alpha = 0.22f)),
        shadowElevation = 9.dp,
        content = content,
    )
}


@Composable
private fun DesktopImmersiveMode(enabled: Boolean) {
    val view = LocalView.current
    val window = LocalActivity.current?.window ?: return
    val controller = remember(window, view) { WindowCompat.getInsetsController(window, view) }
    DisposableEffect(controller) {
        val lightStatus = controller.isAppearanceLightStatusBars
        val lightNavigation = controller.isAppearanceLightNavigationBars
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
        onDispose {
            controller.isAppearanceLightStatusBars = lightStatus
            controller.isAppearanceLightNavigationBars = lightNavigation
        }
    }
    DisposableEffect(controller, enabled) {
        val behavior = controller.systemBarsBehavior
        if (enabled) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        }
        onDispose {
            if (enabled) {
                controller.systemBarsBehavior = behavior
                controller.show(WindowInsetsCompat.Type.systemBars())
            }
        }
    }
}

@Composable
private fun DesktopStatusCard(
    title: String,
    status: String,
    ended: Boolean,
    onCollapse: () -> Unit,
    onDisconnect: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(start = 12.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.titleMedium, color = desktopInk, fontWeight = FontWeight.SemiBold)
            Text(status, Modifier.testTag("desktop_viewer_status").semantics { liveRegion = LiveRegionMode.Polite },
                maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelSmall,
                color = desktopMuted)
        }
        DesktopDisconnect(if (ended) "关闭" else "断开", onDisconnect)
        DesktopFloatingToggle(true, onCollapse)
    }
}

@Composable
private fun DesktopDetailTitle(label: String, title: String, status: String) {
    Text(label, color = desktopInk, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
    Row(Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 7.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(title, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
            color = desktopMuted, style = MaterialTheme.typography.labelSmall)
        Text(status, Modifier.testTag("desktop_viewer_status").semantics { liveRegion = LiveRegionMode.Polite },
            maxLines = 1, color = Color(0xFFACDFC0), style = MaterialTheme.typography.labelSmall)
    }
}

@Composable
private fun DesktopDisconnect(label: String = "断开", onDisconnect: () -> Unit) {
    TextButton(onClick = onDisconnect, modifier = Modifier.heightIn(min = 48.dp).testTag("disconnect_remote_desktop"),
        colors = ButtonDefaults.textButtonColors(contentColor = desktopAccent),
        contentPadding = PaddingValues(horizontal = 6.dp),
    ) { Text(label, maxLines = 1) }
}

@Composable
private fun BoxWithConstraintsScope.DesktopFloatingTools(
    keyboard: Boolean, clipboard: Boolean, position: MutableState<Offset>, onOpen: (DesktopPanel?) -> Unit,
) {
    val width = 48.dp * (1 + (if (keyboard) 1 else 0) + (if (clipboard) 1 else 0))
    val travel = with(LocalDensity.current) {
        Offset((maxWidth - width).toPx().coerceAtLeast(0f), (maxHeight - 48.dp).toPx().coerceAtLeast(0f))
    }
    fun bounded(p: Offset) = Offset(p.x.coerceIn(-travel.x, 0f), p.y.coerceIn(0f, travel.y))
    Surface(
        modifier = Modifier.align(Alignment.TopEnd)
            .offset { bounded(position.value).let { IntOffset(it.x.roundToInt(), it.y.roundToInt()) } }
            .pointerInput(travel) {
                detectDragGestures { change, delta ->
                    change.consume()
                    position.value = bounded(bounded(position.value) + delta)
                }
            }.testTag("desktop_floating_tools"),
        shape = CircleShape, color = desktopChrome.copy(alpha = 0.92f), shadowElevation = 5.dp,
        border = BorderStroke(1.dp, desktopMuted.copy(alpha = 0.22f)),
    ) {
        Row {
            if (keyboard) IconButton(onClick = { onOpen(DesktopPanel.Keyboard) }, modifier = Modifier.testTag("desktop_direct_keyboard")) {
                AppGlyph(Glyph.Keyboard, tint = desktopInk, description = "打开远控键盘")
            }
            if (clipboard) IconButton(onClick = { onOpen(DesktopPanel.Clipboard) }, modifier = Modifier.testTag("desktop_direct_clipboard")) {
                AppGlyph(Glyph.File, tint = desktopInk, description = "打开跨设备剪贴板")
            }
            DesktopFloatingToggle(false) { onOpen(null) }
        }
    }
}

@Composable
private fun DesktopFloatingToggle(expanded: Boolean, onToggle: () -> Unit) {
    IconButton(onClick = onToggle, modifier = Modifier.testTag("desktop_floating_toggle")) {
        AppGlyph(
            if (expanded) Glyph.Close else Glyph.Workbench,
            tint = desktopAccent,
            description = if (expanded) "收起远控工具" else "展开远控工具",
        )
    }
}

@Composable
private fun DesktopFrame(
    modifier: Modifier,
    viewer: RemoteAssistanceViewer,
    state: AssistanceViewerState,
    status: String,
    title: String,
    mode: DesktopTouchMode,
    pointer: MutableState<DesktopPoint>,
    videoReady: Boolean,
    canControl: Boolean,
    gesturesEnabled: Boolean,
    onMode: (DesktopTouchMode) -> Unit,
    showLocalCursor: Boolean,
) {
    val ended = state.phase == AssistanceViewerPhase.ENDED
    BoxWithConstraints(modifier.background(desktopCanvas).clipToBounds(), contentAlignment = Alignment.Center) {
        val density = LocalDensity.current
        val bounds = desktopFrame(constraints.maxWidth.toFloat(), constraints.maxHeight.toFloat(), state.videoWidth, state.videoHeight)
        val home = bounds?.restingViewport(density.density, WindowInsets.safeDrawing.getTop(density)) ?: DesktopViewport()
        val viewport = remember(viewer, state.displays?.selected, state.videoWidth, state.videoHeight) {
            mutableStateOf(home)
        }
        LaunchedEffect(home, bounds) {
            val current = viewport.value
            viewport.value = if (current.zoom <= 1f) {
                home
            } else {
                bounds?.zoomAt(current, Offset.Zero, Offset.Zero, 1f) ?: home
            }
        }
        if (!ended && state.phase != AssistanceViewerPhase.IDLE) {
            val videoModifier = if (videoReady) {
                val fit = min(constraints.maxWidth.toFloat() / state.videoWidth, constraints.maxHeight.toFloat() / state.videoHeight)
                // Retain source detail while zoomed without resizing the WebRTC surface every pinch frame.
                val raster = if (viewport.value.zoom > 1f) min(1f, fit * DesktopViewport.maxZoom).coerceAtLeast(fit) else fit
                with(LocalDensity.current) {
                    Modifier.requiredSize((state.videoWidth * raster).toDp(), (state.videoHeight * raster).toDp())
                        .graphicsLayer {
                            val view = viewport.value
                            scaleX = if (raster > 0f) fit * view.zoom / raster else 1f
                            scaleY = scaleX
                            translationX = view.pan.x
                            translationY = view.pan.y
                        }
                }
            } else Modifier.fillMaxSize()
            AndroidView(
                factory = viewer::createRenderer,
                modifier = videoModifier.testTag("remote_desktop_frame"),
                onReset = null,
                onRelease = viewer::releaseRenderer,
            )
        }
        if (!videoReady || ended) {
            Column(Modifier.padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (ended) AppGlyph(Glyph.Devices, tint = desktopAccent, size = 30.dp)
                else CircularProgressIndicator(Modifier.size(32.dp), color = desktopAccent, strokeWidth = 3.dp)
                Text(status, color = desktopInk, style = MaterialTheme.typography.bodyMedium)
            }
        }
        if (showLocalCursor) Canvas(Modifier.matchParentSize().testTag("desktop_local_cursor")) {
            val frame = desktopFrame(size.width, size.height, state.videoWidth, state.videoHeight)?.transform(viewport.value)
            if (frame != null) {
                val position = pointer.value
                val at = Offset((frame.left + position.x * frame.width).toFloat(),
                    (frame.top + position.y * frame.height).toFloat())
                val s = 1.dp.toPx()
                val cursorPath = Path().apply {
                    moveTo(at.x, at.y)
                    lineTo(at.x, at.y + 18f * s)
                    lineTo(at.x + 4.4f * s, at.y + 14.0f * s)
                    lineTo(at.x + 7.6f * s, at.y + 20.5f * s)
                    lineTo(at.x + 10.2f * s, at.y + 19.3f * s)
                    lineTo(at.x + 7.0f * s, at.y + 12.8f * s)
                    lineTo(at.x + 12.6f * s, at.y + 12.6f * s)
                    close()
                }
                drawPath(cursorPath, Color.White, style = Fill)
                drawPath(
                    cursorPath,
                    desktopCanvas,
                    style = Stroke(width = 1.6f * s, cap = StrokeCap.Round, join = StrokeJoin.Round),
                )
            }
        }
        if (gesturesEnabled) {
            val padBounds = remember { mutableStateOf(Rect.Zero) }
            val origin = remember { mutableStateOf(Offset.Zero) }
            val hardware = if (canControl) {
                val focus = remember { FocusRequester() }
                LaunchedEffect(focus) { focus.requestFocus() }
                Modifier.focusRequester(focus).desktopHardwareKeys(viewer)
                    .desktopMouse(viewer, state.videoWidth, state.videoHeight, state.extendedControl, pointer, viewport.value)
            } else Modifier
            Box(
                Modifier.matchParentSize().then(hardware)
                    .onGloballyPositioned { origin.value = it.boundsInRoot().topLeft }
                    .desktopTouch(viewer, state.videoWidth, state.videoHeight, mode, pointer, viewport, canControl, home,
                        onPad = { it + origin.value in padBounds.value })
                    .semantics { contentDescription = if (canControl) "远程桌面触控区域" else "双指缩放远程桌面" }
                    .testTag(if (canControl) "desktop_touch_surface" else "desktop_zoom_surface"),
            )
            if (viewport.value.zoom > 1f) {
                Button(
                    onClick = { viewport.value = home },
                    modifier = Modifier.align(Alignment.TopStart).safeContentPadding().padding(8.dp)
                        .heightIn(min = 48.dp).testTag("desktop_zoom_fit"),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = desktopChrome.copy(alpha = 0.9f), contentColor = desktopAccent,
                    ),
                    contentPadding = PaddingValues(horizontal = 14.dp),
                ) { Text("${(viewport.value.zoom * 100).roundToInt()}% · 适配") }
            } else if (home.pan.y != 0f && bounds != null) {
                Column(Modifier.align(Alignment.TopStart).safeDrawingPadding()
                    .padding(start = 16.dp, top = 16.dp, end = 170.dp).height(48.dp),
                    verticalArrangement = Arrangement.Center) {
                    Text(title, style = MaterialTheme.typography.titleSmall, color = desktopInk,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    val latency = state.metrics.rttMs?.let { " · $it ms" }.orEmpty()
                    Text(status + latency, style = MaterialTheme.typography.labelSmall,
                        color = Color(0xFFACDFC0), maxLines = 1)
                }
                val top = with(density) { (bounds.top + home.pan.y + bounds.height).toFloat().toDp() }
                val area = Modifier.fillMaxSize().padding(top = top).navigationBarsPadding().padding(14.dp)
                if (canControl) {
                    DesktopPortraitPad(area, viewer, pointer, mode, state.extendedControl, onMode, padBounds)
                } else {
                    Box(area, contentAlignment = Alignment.Center) {
                        Text("仅观看 · 双指捏合缩放画面", color = desktopMuted, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
}

@Composable
private fun DesktopPortraitPad(
    modifier: Modifier, viewer: RemoteAssistanceViewer, pointer: MutableState<DesktopPoint>,
    mode: DesktopTouchMode, extended: Boolean, onMode: (DesktopTouchMode) -> Unit, padBounds: MutableState<Rect>,
) {
    DisposableEffect(padBounds) { onDispose { padBounds.value = Rect.Zero } }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text("画面操作", Modifier.weight(1f), color = desktopMuted, style = MaterialTheme.typography.labelLarge)
            for (item in DesktopTouchMode.entries) {
                if (item == DesktopTouchMode.Drag && !extended) continue
                DesktopChoice(item.label, item == mode, "desktop_pad_mode_" + item.name.lowercase()) { onMode(item) }
            }
        }
        val shape = RoundedCornerShape(24.dp)
        Column(Modifier.weight(1f).fillMaxWidth().background(desktopChrome.copy(alpha = 0.56f), shape)
            .border(1.dp, desktopMuted.copy(alpha = 0.18f), shape).testTag("desktop_portrait_pad")) {
            Box(Modifier.fillMaxWidth().weight(1f).onGloballyPositioned { padBounds.value = it.boundsInRoot() },
                contentAlignment = Alignment.Center) {
                Canvas(Modifier.matchParentSize().padding(18.dp)) {
                    val step = 17.dp.toPx()
                    for (x in 0..(size.width / step).toInt()) for (y in 0..(size.height / step).toInt()) {
                        val at = Offset(x * step + (size.width % step) / 2, y * step + (size.height % step) / 2)
                        if ((at - center).getDistance() > 78.dp.toPx())
                            drawCircle(desktopMuted.copy(alpha = 0.2f), 0.9.dp.toPx(), at)
                    }
                }
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("触控板", color = desktopInk, style = MaterialTheme.typography.titleMedium)
                    Text("单指移动 · 轻点左键 · 双指滚动", style = MaterialTheme.typography.bodySmall, color = desktopMuted)
                }
            }
            HorizontalDivider(color = desktopMuted.copy(alpha = 0.18f))
            Row(Modifier.fillMaxWidth().height(58.dp)) {
                for (right in listOf(false, true)) {
                    if (right) VerticalDivider(color = desktopMuted.copy(alpha = 0.18f))
                    val button = if (right) "right" else "left"
                    TextButton(
                        modifier = Modifier.weight(1f).fillMaxHeight().testTag("desktop_pad_" + button),
                        onClick = { viewer.sendClick(pointer.value.x, pointer.value.y, button) },
                    ) { Text(if (right) "右键" else "左键", color = desktopInk) }
                }
            }
        }
    }
}

@Composable
private fun DesktopDock(
    modifier: Modifier, active: DesktopPanel?, vertical: Boolean, canControl: Boolean,
    onSelect: (DesktopPanel) -> Unit, onCollapse: () -> Unit, onDisconnect: () -> Unit,
) {
    val entry: @Composable (DesktopPanel, Modifier) -> Unit = { item, modifier ->
        val selected = active == item
        TextButton(
            onClick = { onSelect(item) },
            enabled = item != DesktopPanel.Keyboard || canControl,
            modifier = modifier.heightIn(min = 48.dp).testTag(
                if (item == DesktopPanel.Keyboard) "desktop_open_keyboard" else "desktop_panel_" + item.name.lowercase(),
            ),
            colors = ButtonDefaults.textButtonColors(
                containerColor = if (selected) desktopSelected else Color.Transparent, contentColor = desktopInk,
                disabledContentColor = desktopMuted.copy(alpha = 0.52f),
            ),
            contentPadding = PaddingValues(horizontal = 4.dp, vertical = 6.dp),
        ) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(3.dp)) {
                AppGlyph(item.glyph, tint = LocalContentColor.current, size = 17.dp)
                Text(item.label, style = MaterialTheme.typography.labelMedium, maxLines = 1)
            }
        }
    }
    if (vertical) {
        Column(modifier.padding(5.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            DesktopFloatingToggle(true, onCollapse)
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                for (item in DesktopPanel.entries) entry(item, Modifier.fillMaxWidth())
            }
            DesktopDisconnect(onDisconnect = onDisconnect)
        }
    } else {
        DesktopOverlaySurface(modifier) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                for (item in DesktopPanel.entries) entry(item, Modifier.weight(1f))
                DesktopDisconnect(onDisconnect = onDisconnect)
                DesktopFloatingToggle(true, onCollapse)
            }
        }
    }
}

@Composable
private fun DesktopOperationTools(
    viewer: RemoteAssistanceViewer,
    audio: AssistanceAudio,
    audioAllowed: Boolean,
    pointer: DesktopPoint,
    mode: DesktopTouchMode,
    canControl: Boolean,
    extended: Boolean,
    viewOnly: Boolean,
    grant: Boolean,
    requestPending: Boolean,
    accountConnection: Boolean,
    onOpenKeyboard: () -> Unit,
    onOpenDisplay: () -> Unit,
    onDisconnect: () -> Unit,
    onMode: (DesktopTouchMode) -> Unit,
    onToggleViewOnly: () -> Unit,
) {
    Column {
        DesktopSectionTitle("快捷操作")
        Row(Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (grant) {
                DesktopQuickTile(if (viewOnly) "恢复控制" else "仅观看", Glyph.Shield,
                    "desktop_toggle_view_only", Modifier.weight(1f), onClick = onToggleViewOnly)
            } else if (!accountConnection) {
                DesktopQuickTile(if (requestPending) "等待电脑确认" else "请求控制", Glyph.Shield,
                    "desktop_request_control", Modifier.weight(1f), enabled = !requestPending, onClick = viewer::requestControl)
            }
            DesktopQuickTile("打开键盘", Glyph.Keyboard, "desktop_quick_keyboard", Modifier.weight(1f),
                enabled = canControl, onClick = onOpenKeyboard)
            DesktopQuickTile("显示选项", Glyph.Expand, "desktop_quick_display", Modifier.weight(1f), onClick = onOpenDisplay)
            DesktopQuickTile("断开连接", Glyph.Close, "desktop_quick_disconnect", Modifier.weight(1f), onClick = onDisconnect)
        }
        if (audio.available) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("电脑声音", color = desktopInk, style = MaterialTheme.typography.bodyMedium)
                    Text(when {
                        audio.pending -> "正在等待电脑确认，可关闭取消"
                        audio.failed -> "电脑声音暂不可用，请稍后重试"
                        !audioAllowed -> "获得电脑控制权限后可开启"
                        audio.playing -> "正在播放电脑系统声音"
                        else -> "仅接收电脑声音，手机麦克风保持关闭"
                    }, color = desktopMuted, style = MaterialTheme.typography.bodySmall)
                }
                Switch(checked = audio.playing || audio.pending, onCheckedChange = viewer::requestAudio,
                    enabled = audioAllowed || audio.playing || audio.pending, modifier = Modifier.testTag("desktop_audio"))
            }
        }
        if (!canControl) {
            val notice = when {
                viewOnly -> "仅观看模式已开启"
                grant -> "正在等待画面"
                accountConnection -> "正在等待电脑启用键鼠控制。若一直无法控制，请查看电脑端的「远程桌面」状态。"
                requestPending -> "请在电脑端确认键鼠授权"
                else -> "当前仅观看"
            }
            Text(notice, Modifier.padding(bottom = 7.dp), color = desktopMuted, style = MaterialTheme.typography.bodySmall)
        }
        HorizontalDivider(Modifier.padding(bottom = 9.dp), color = desktopMuted.copy(alpha = 0.22f))
        DesktopSectionTitle("触控模式")
        DesktopStrip {
            for (choice in DesktopTouchMode.entries) DesktopChoice(
                choice.label, mode == choice, "desktop_mode_" + choice.name.lowercase(),
                enabled = canControl && (choice != DesktopTouchMode.Drag || extended),
            ) { onMode(choice) }
        }
        if (canControl) {
            DesktopStrip {
                DesktopToolButton("左键", "desktop_left_click") { viewer.sendClick(pointer.x, pointer.y) }
                DesktopToolButton("右键", "desktop_right_click") { viewer.sendClick(pointer.x, pointer.y, "right") }
                DesktopToolButton("上滚", "desktop_scroll_up") { viewer.sendWheel(pointer.x, pointer.y, 1) }
                DesktopToolButton("下滚", "desktop_scroll_down") { viewer.sendWheel(pointer.x, pointer.y, -1) }
            }
            Text(when (mode) {
                DesktopTouchMode.Touch -> "轻点左键，长按松手右键"
                DesktopTouchMode.Pointer -> "滑动移动指针，轻点左键，长按右键"
                DesktopTouchMode.Drag -> "从起点拖到终点，松手发送"
            }, Modifier.padding(vertical = 3.dp), color = desktopMuted, style = MaterialTheme.typography.bodySmall)
        }
        Text("双指捏合缩放，放大后双指平移，点左上角适配。适配时双指上下滑动可滚动网页。",
            color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun DesktopClipboardTools(
    clipboard: DesktopClipboard, canControl: Boolean, busy: Boolean, transfers: DesktopTransfers, channelReady: Boolean,
) {
    if (!clipboard.available) {
        Text(if (canControl) "剪贴板暂不可用。请确认电脑端已更新并完成画面切换。" else "获得电脑控制权限后可传输文字、图片和文件。仅观看时剪贴板已停用。",
            Modifier.testTag("desktop_clipboard_unavailable"), color = desktopMuted, style = MaterialTheme.typography.bodyMedium)
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            DesktopQuickTile("选区复制到本机", Glyph.Down, "desktop_clipboard_selection", Modifier.weight(1f), enabled = !busy) {
                clipboard.run(ClipboardAction.CopyRead)
            }
            DesktopQuickTile("本机粘贴到电脑", Glyph.Send, "desktop_clipboard_paste", Modifier.weight(1f), enabled = !busy) {
                clipboard.sendLocal(paste = true)
            }
        }
        DesktopClipboardNotice(clipboard, busy)
        DesktopSectionTitle("只同步剪贴板")
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            DesktopQuickTile("电脑 → 本机", Glyph.Down, "desktop_clipboard_read", Modifier.weight(1f), enabled = !busy, compact = true) {
                clipboard.run(ClipboardAction.Read)
            }
            DesktopQuickTile("本机 → 电脑", Glyph.Send, "desktop_clipboard_write", Modifier.weight(1f), enabled = !busy, compact = true) {
                clipboard.sendLocal(paste = false)
            }
        }
        Text("点按传输纯文本，最多 12 KiB，覆盖接收端剪贴板。", color = desktopMuted,
            style = MaterialTheme.typography.bodySmall)
        if (channelReady) {
            HorizontalDivider(color = desktopMuted.copy(alpha = 0.18f))
            DesktopSectionTitle("图片与文件")
            for (kind in listOf(TransferKind.Image, TransferKind.File)) {
                val item = if (kind == TransferKind.Image) "图片" else "文件"
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    DesktopQuickTile("接收电脑$item", Glyph.Down, "desktop_get_" + kind.wire, Modifier.weight(1f),
                        enabled = !busy && !transfers.busy, compact = true) { transfers.start(kind, false) }
                    DesktopQuickTile("发送本机$item", Glyph.Send, "desktop_send_" + kind.wire, Modifier.weight(1f),
                        enabled = !busy && !transfers.busy, compact = true) { transfers.start(kind, true) }
                }
            }
            Text("图片通过剪贴板传输，文件由两端选择。每次 1 个，最多 32 MiB。", color = desktopMuted,
                style = MaterialTheme.typography.bodySmall)
            transfers.notice?.let { message ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(message, Modifier.weight(1f).testTag("desktop_transfer_notice"),
                        color = desktopAccent, style = MaterialTheme.typography.bodySmall)
                    if (transfers.busy) TextButton(onClick = transfers::cancel, modifier = Modifier.testTag("desktop_cancel_transfer")) {
                        Text("取消", color = desktopInk)
                    }
                }
            }
        }
        HorizontalDivider(color = desktopMuted.copy(alpha = 0.18f))
        DesktopEditShortcuts(clipboard, busy)
    }
}

@Composable
private fun DesktopClipboardNotice(clipboard: DesktopClipboard, busy: Boolean) {
    val message = if (busy) "正在等待电脑回复…" else clipboard.notice ?: return
    Text(message, Modifier.testTag("desktop_clipboard_notice").semantics { liveRegion = LiveRegionMode.Polite },
        color = desktopAccent, style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun DesktopEditShortcuts(clipboard: DesktopClipboard, busy: Boolean) {
    Row(Modifier.fillMaxWidth()) {
        for ((label, action) in listOf(
            "全选" to ClipboardAction.SelectAll, "复制" to ClipboardAction.Copy, "粘贴" to ClipboardAction.Paste,
            "撤销" to ClipboardAction.Undo, "重做" to ClipboardAction.Redo,
        )) {
            TextButton(
                onClick = { clipboard.run(action) }, enabled = !busy, contentPadding = PaddingValues(0.dp),
                modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("desktop_edit_" + action.wire),
                colors = ButtonDefaults.textButtonColors(contentColor = desktopAccent),
            ) { Text(label, maxLines = 1) }
        }
    }
}

@Composable
private fun DesktopSectionTitle(title: String) {
    Text(title, color = desktopInk, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
}

@Composable
private fun DesktopQuickTile(
    label: String, glyph: Glyph, tag: String, modifier: Modifier, enabled: Boolean = true,
    compact: Boolean = false, onClick: () -> Unit,
) {
    val ink = if (enabled) desktopInk else desktopMuted.copy(alpha = 0.62f)
    Surface(
        onClick = onClick, enabled = enabled, modifier = modifier.height(if (compact) 48.dp else 72.dp).testTag(tag),
        shape = RoundedCornerShape(10.dp), color = desktopSelected.copy(alpha = if (enabled) 0.46f else 0.24f),
        contentColor = ink,
    ) {
        Column(Modifier.fillMaxSize().padding(horizontal = 4.dp), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            if (!compact) AppGlyph(glyph, tint = ink, size = 19.dp)
            Text(label, Modifier.padding(top = if (compact) 0.dp else 4.dp), style = MaterialTheme.typography.labelMedium,
                maxLines = 2, textAlign = TextAlign.Center)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DesktopDisplayTools(
    state: AssistanceViewerState, hideSystemBars: Boolean,
    onDisplay: (String) -> Unit,
    onQuality: (AssistanceQuality) -> Unit,
    onFormat: (AssistanceCaptureFormat) -> Unit,
    onHideSystemBars: (Boolean) -> Unit,
) {
    DesktopSectionTitle("屏幕")
    val displays = state.displays
    if (displays == null) {
        Text("此连接未提供屏幕选择", Modifier.padding(vertical = 5.dp),
            color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    } else {
        val canSelect = state.pendingFormat == null && state.pendingDisplay == null &&
            (!state.displayInputPaused || state.displayNotice == AssistanceDisplayNotice.TimedOut)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 4) {
            for (display in displays.displays) DesktopChoice(
                display.label, display.id == displays.selected, "desktop_display_" + display.id,
                enabled = canSelect,
            ) { onDisplay(display.id) }
        }
        val pending = displays.displays.firstOrNull { it.id == state.pendingDisplay }
        val notice = when {
            pending != null -> "正在切换到 ${pending.label}"
            state.displayNotice == AssistanceDisplayNotice.TimedOut -> "切屏确认超时，请重试或重新连接。"
            state.displayNotice == AssistanceDisplayNotice.Rejected -> "电脑未能切换到所选屏幕。"
            state.displayInputPaused -> "正在等待切换后的画面。"
            else -> null
        }
        if (notice != null) {
            Text(notice, Modifier.padding(vertical = 5.dp).testTag("desktop_display_status"),
                color = desktopMuted, style = MaterialTheme.typography.bodySmall)
        }
    }
    HorizontalDivider(Modifier.padding(vertical = 9.dp), color = desktopMuted.copy(alpha = 0.22f))
    DesktopStrip {
        DesktopChoice("隐藏系统栏", hideSystemBars, "desktop_toggle_fullscreen") { onHideSystemBars(true) }
        DesktopChoice("显示系统栏", !hideSystemBars, "desktop_show_system_bars") { onHideSystemBars(false) }
    }
    val quality = state.quality
    val bitrates = state.bitrateChoices
    if (quality != null && bitrates.isNotEmpty()) {
        DesktopSectionTitle("码率上限")
        val notice = when {
            state.pendingQuality != null -> "正在应用 " + state.pendingQuality.label
            state.qualityNotice == AssistanceQualityNotice.Rejected -> "电脑未改变码率上限"
            state.qualityNotice == AssistanceQualityNotice.TimedOut -> "电脑暂未回复"
            else -> null
        }
        if (notice != null) {
            Text(notice, Modifier.padding(vertical = 3.dp), color = desktopMuted, style = MaterialTheme.typography.bodySmall)
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 4) {
            for (mode in bitrates) DesktopChoice(
                mode.label, quality == mode, "desktop_quality_" + mode.wire, enabled = state.pendingQuality == null,
            ) { onQuality(mode) }
        }
    } else {
        Text("此连接未提供画质选项", Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
            color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    }
    DesktopCaptureTools(state, onFormat)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DesktopCaptureTools(state: AssistanceViewerState, onFormat: (AssistanceCaptureFormat) -> Unit) {
    val options = state.streamOptions ?: return
    val current = options.current ?: return
    val selection = current.format
    val canSelect = state.pendingFormat == null && state.pendingDisplay == null && !state.displayInputPaused
    HorizontalDivider(Modifier.padding(vertical = 9.dp), color = desktopMuted.copy(alpha = 0.22f))
    DesktopSectionTitle("采集分辨率")
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 3) {
        for ((resolution, formats) in options.formats.groupBy { it.resolution }) {
            val target = formats.firstOrNull { it.fps == selection.fps } ?: formats.minBy { it.fps }
            DesktopChoice(resolution.label, selection.resolution == resolution, "desktop_capture_resolution_" + resolution.wire,
                enabled = canSelect) { onFormat(target) }
        }
    }
    Text("当前采集 ${current.width} × ${current.height}", Modifier.padding(vertical = 3.dp),
        color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    DesktopSectionTitle("采集目标帧率")
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), maxItemsInEachRow = 4) {
        for (format in options.formats.filter { it.resolution == selection.resolution }.sortedBy { it.fps }) {
            DesktopChoice("${format.fps} FPS", selection == format, "desktop_capture_fps_" + format.fps,
                enabled = canSelect) { onFormat(format) }
        }
    }
    val pending = state.pendingFormat
    val notice = when {
        pending != null -> "正在应用 ${pending.resolution.label} · ${pending.fps} FPS"
        state.formatNotice == AssistanceQualityNotice.Rejected -> "电脑未能应用所选采集设置"
        state.formatNotice == AssistanceQualityNotice.TimedOut -> "采集设置确认超时，请重试"
        else -> null
    }
    if (notice != null) {
        Text(notice, Modifier.padding(vertical = 3.dp).testTag("desktop_capture_status"),
            color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun DesktopNetworkStats(stats: AssistanceStreamStats, host: AssistanceHostVideoStats?) {
    val values = listOf(
        "延迟" to stats.rttMs?.let { "$it ms" },
        "码率" to stats.bitrateKbps?.let { "$it kbps" },
        "丢包" to stats.lossPermille?.let { "${it / 10}.${it % 10}%" },
        "抖动" to stats.jitterMs?.let { "$it ms" },
        "接收帧率" to stats.fps?.let { "$it fps" },
    )
    val item: @Composable (String, String?, Modifier) -> Unit = { label, value, modifier ->
        Column(modifier.padding(horizontal = 5.dp, vertical = 5.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = desktopMuted)
            Text(value ?: "—", style = MaterialTheme.typography.bodySmall, color = desktopInk, maxLines = 1,
                overflow = TextOverflow.Ellipsis)
        }
    }
    Row(Modifier.fillMaxWidth()) { for ((label, value) in values) item(label, value, Modifier.weight(1f)) }
    if (host != null) {
        val reason = when (host.limit) {
            AssistanceHostVideoLimit.Cpu -> " · 主机性能受限"
            AssistanceHostVideoLimit.Bandwidth -> " · 带宽受限"
            else -> ""
        }
        if (host.captureFps != null || host.encodeFps != null || reason.isNotEmpty()) {
            val captured = host.captureFps?.let { "$it FPS" } ?: "—"
            val encoded = host.encodeFps?.let { "$it FPS" } ?: "—"
            Text("主机供帧 $captured · 编码 $encoded$reason",
                Modifier.padding(horizontal = 5.dp, vertical = 5.dp).testTag("desktop_host_video_stats"),
                style = MaterialTheme.typography.bodySmall, color = desktopMuted)
        }
    }
}

@Composable
private fun DesktopStrip(contents: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)) { contents() }
}

@Composable
private fun DesktopChoice(label: String, selected: Boolean, tag: String, enabled: Boolean = true, onClick: () -> Unit) {
    FilterChip(
        selected = selected, onClick = onClick, label = { Text(label) }, enabled = enabled,
        modifier = Modifier.heightIn(min = 48.dp).testTag(tag),
        colors = FilterChipDefaults.filterChipColors(
            labelColor = desktopInk, selectedLabelColor = Color.White, selectedContainerColor = desktopSelected,
        ),
    )
}

@Composable
private fun DesktopToolButton(label: String, tag: String, enabled: Boolean = true, onClick: () -> Unit) {
    TextButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.heightIn(min = 48.dp).testTag(tag),
        colors = ButtonDefaults.textButtonColors(contentColor = desktopAccent, disabledContentColor = desktopMuted.copy(alpha = 0.56f)),
        contentPadding = PaddingValues(horizontal = 8.dp),
    ) {
        Text(label, maxLines = 1)
    }
}

private fun viewerStatus(state: AssistanceViewerState, accountConnection: Boolean): String = when (state.phase) {
    AssistanceViewerPhase.IDLE, AssistanceViewerPhase.CONNECTING -> "正在连接"
    AssistanceViewerPhase.WAITING_APPROVAL -> if (accountConnection) "正在等待电脑画面" else "等待电脑共享屏幕"
    AssistanceViewerPhase.NEGOTIATING -> "正在尝试直连"
    AssistanceViewerPhase.FALLBACK -> "正在通过服务器中转"
    AssistanceViewerPhase.CONNECTED -> when (state.path) {
        AssistanceViewerPath.DIRECT -> "点对点直连"
        AssistanceViewerPath.RELAY -> "服务器中转"
        null -> "连接已建立"
    }
    AssistanceViewerPhase.ENDED -> when (state.error) {
        null -> "连接已结束"
        "invalidInvite" -> "邀请码无效，请重新获取。"
        "invalidServer" -> "信令服务器地址无效。"
        "expired" -> "连接授权已过期。"
        "peerLeft" -> "电脑已结束本次远程桌面。"
        "roomUnavailable" -> "共享已结束或邀请码已使用。"
        "noRelay" -> "直连失败，信令服务器未配置中转。"
        else -> "远程桌面连接失败，请检查电脑和网络后重试。"
    }
}

private fun Modifier.desktopTouch(
    viewer: RemoteAssistanceViewer, frameWidth: Int, frameHeight: Int,
    screenMode: DesktopTouchMode, pointer: MutableState<DesktopPoint>, viewport: MutableState<DesktopViewport>, canControl: Boolean,
    home: DesktopViewport, onPad: (Offset) -> Boolean,
) = pointerInput(viewer, frameWidth, frameHeight, screenMode, viewport, canControl, home) {
    val wheelTick = 38.dp.toPx()
    val touchSlop = viewConfiguration.touchSlop
    val longPress = viewConfiguration.longPressTimeoutMillis
    awaitEachGesture {
        val down = awaitFirstDown()
        if (down.type == PointerType.Mouse) return@awaitEachGesture
        val fit = desktopFrame(size.width.toFloat(), size.height.toFloat(), frameWidth, frameHeight) ?: return@awaitEachGesture
        fun point(position: Offset) =
            desktopPoint(position.x, position.y, size.width, size.height, frameWidth, frameHeight, viewport.value)
        fun relative(delta: Offset) =
            relativeDesktopPoint(pointer.value, delta.x, delta.y, size.width, size.height, frameWidth, frameHeight, viewport.value)

        val usePad = viewport.value == home && onPad(down.position)
        val mode = if (usePad) DesktopTouchMode.Pointer else screenMode
        val start = when {
            !canControl -> null
            usePad -> pointer.value
            else -> point(down.position)
        }
        down.consume()
        var moved = false
        var multiple = false
        var pair: DesktopTwoFingerGesture? = null
        var lastMotion = down.uptimeMillis - 40
        while (true) {
            val changes = awaitPointerEvent().changes.filter { it.type != PointerType.Mouse }
            val fingers = changes.filter { it.pressed }
            if (fingers.isEmpty()) {
                val up = changes.find { it.id == down.id }
                if (!multiple && start != null && up != null && !up.isConsumed) {
                    val target = if (mode == DesktopTouchMode.Pointer) relative(Offset.Zero) else point(up.position)
                    if (target != null) {
                        pointer.value = target
                        if (mode == DesktopTouchMode.Drag) {
                            if (moved) viewer.sendDrag(start.x, start.y, target.x, target.y)
                        } else if (!moved) {
                            val button = if (up.uptimeMillis - down.uptimeMillis >= longPress) "right" else "left"
                            viewer.sendClick(target.x, target.y, button)
                        } else if (mode == DesktopTouchMode.Pointer) viewer.sendMove(target.x, target.y)
                    }
                }
                changes.forEach { it.consume() }
                break
            }
            if (fingers.size >= 2) multiple = true
            if (fingers.size == 2) {
                val (a, b) = fingers
                if (!a.previousPressed || !b.previousPressed) pair = null
                val gesture = pair ?: DesktopTwoFingerGesture(
                    fit, viewport.value, a.position, b.position, touchSlop, wheelTick, allowZoom = !usePad,
                ).also { pair = it }
                val steps = gesture.update(a.position, b.position)
                val next = if (gesture.viewport.zoom == 1f) home else gesture.viewport
                if (viewport.value != next) {
                    viewport.value = next
                    pointer.value = fit.visiblePointer(next, pointer.value)
                }
                if (canControl && steps != 0) {
                    val target = if (mode == DesktopTouchMode.Pointer) pointer.value else point((a.position + b.position) / 2f)
                    if (target != null) {
                        pointer.value = target
                        viewer.sendWheel(target.x, target.y, steps)
                    }
                }
            } else if (multiple) {
                pair = null
            } else if (start != null) {
                val finger = fingers.single()
                moved = moved || (finger.position - down.position).getDistance() > touchSlop
                if (moved) {
                    val target = if (mode == DesktopTouchMode.Pointer) {
                        relative(finger.position - finger.previousPosition)
                    } else point(finger.position)
                    if (target != null) {
                        pointer.value = target
                        if (mode != DesktopTouchMode.Drag && finger.uptimeMillis - lastMotion >= 16) {
                            viewer.sendMove(target.x, target.y)
                            lastMotion = finger.uptimeMillis
                        }
                    }
                }
            }
            changes.forEach { it.consume() }
        }
    }
}

internal data class DesktopKey(val code: String, val shift: Boolean = false)

private val punctuationKeys = listOf(
    "Minus" to "-_", "Equal" to "=+", "BracketLeft" to "[{", "BracketRight" to "]}",
    "Backslash" to "\\|", "Semicolon" to ";:", "Quote" to "'\"", "Backquote" to "`~",
    "Comma" to ",<", "Period" to ".>", "Slash" to "/?",
)

internal fun desktopKey(character: Char): DesktopKey? = when (character) {
    in 'a'..'z' -> DesktopKey("Key${character.uppercaseChar()}")
    in 'A'..'Z' -> DesktopKey("Key$character", shift = true)
    in '0'..'9' -> DesktopKey("Digit$character")
    in "!@#$%^&*()" -> DesktopKey("Digit${"1234567890"["!@#$%^&*()".indexOf(character)]}", shift = true)
    ' ' -> DesktopKey("Space")
    else -> punctuationKeys.firstOrNull { character in it.second }
        ?.let { (code, form) -> DesktopKey(code, shift = character == form[1]) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DesktopKeyboard(
    viewer: RemoteAssistanceViewer,
    extended: Boolean,
    clipboard: DesktopClipboard,
    busy: Boolean,
    draftState: MutableState<String>,
    compact: Boolean,
    onReturnToMenu: () -> Unit,
    onCollapse: () -> Unit,
    onDisconnect: () -> Unit,
) {
    var shortcuts by remember { mutableStateOf(false) }
    var text by draftState
    var sending by remember { mutableStateOf<List<DesktopKey>?>(null) }
    var sendFailed by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val inputMethod = LocalSoftwareKeyboardController.current
    val keys = if (!extended && text.length <= 64) text.mapNotNull(::desktopKey) else emptyList()
    val direct = if (extended) validAssistanceText(text) else text.length <= 64 && keys.size == text.length
    val usePaste = !direct && text.isNotEmpty() && clipboard.available
    val supported = text.isEmpty() || direct || (usePaste && clipboardTextIssue(text) == null)
    val canSend = supported && text.isNotEmpty() && sending == null && !busy

    fun leaveInput() {
        inputMethod?.hide()
        focus.clearFocus()
    }

    fun send() {
        if (!canSend) return
        sendFailed = false
        if (usePaste) {
            val draft = text
            clipboard.run(ClipboardAction.Paste, draft) { if (text == draft) text = "" }
        } else if (extended) {
            viewer.sendText(text) { sent -> if (sent) text = "" else sendFailed = true }
        } else {
            sending = keys
        }
    }

    LaunchedEffect(sending) {
        val queued = sending ?: return@LaunchedEffect
        queued.forEach { key ->
            viewer.sendKey(key.code, key.shift)
            delay(45)
        }
        text = ""
        sending = null
    }
    Column(Modifier.fillMaxWidth().testTag("desktop_keyboard_panel")) {
        if (!compact || shortcuts) Row(Modifier.fillMaxWidth().padding(horizontal = 5.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { leaveInput(); onReturnToMenu() }) {
                AppGlyph(Glyph.Back, tint = desktopAccent, description = "返回远控菜单")
            }
            Text("键盘", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            DesktopDisconnect(onDisconnect = { leaveInput(); onDisconnect() })
            DesktopFloatingToggle(true) { leaveInput(); onCollapse() }
        }
        if (!compact || shortcuts) Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 10.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            DesktopChoice("输入法", !shortcuts, "desktop_keyboard_ime", enabled = sending == null) { shortcuts = false }
            DesktopChoice("快捷键", shortcuts, "desktop_keyboard_shortcuts", enabled = sending == null) {
                leaveInput()
                shortcuts = true
            }
            if (clipboard.available) DesktopToolButton("粘贴本机文字", "desktop_keyboard_paste", enabled = !busy && sending == null) {
                clipboard.sendLocal(paste = true)
            }
        }
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 10.dp, vertical = 6.dp)) {
            if (shortcuts) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), maxItemsInEachRow = 4) {
                    for ((label, code) in listOf("←" to "ArrowLeft", "↑" to "ArrowUp", "↓" to "ArrowDown", "→" to "ArrowRight",
                        "回车" to "Enter", "退格" to "Backspace", "Tab" to "Tab", "Esc" to "Escape",
                        "删除" to "Delete", "行首" to "Home", "行尾" to "End", "上页" to "PageUp", "下页" to "PageDown")) {
                        OutlinedButton(
                            onClick = { viewer.sendKey(code) },
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = desktopInk),
                            contentPadding = PaddingValues(horizontal = 5.dp),
                            modifier = Modifier.width(54.dp).heightIn(min = 48.dp).testTag("desktop_key_" + code.lowercase()),
                        ) { Text(label) }
                    }
                }
                DesktopStrip {
                    DesktopToolButton("向左选字", "desktop_select_left") { viewer.sendKey("ArrowLeft", shift = true) }
                    DesktopToolButton("向右选字", "desktop_select_right") { viewer.sendKey("ArrowRight", shift = true) }
                    DesktopToolButton("选到行尾", "desktop_select_end") { viewer.sendKey("End", shift = true) }
                }
                if (clipboard.available) DesktopEditShortcuts(clipboard, busy)
            } else {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = text, onValueChange = { text = it; sendFailed = false }, enabled = sending == null,
                        modifier = Modifier.weight(1f).testTag("desktop_keyboard_text"), maxLines = if (compact) 1 else 3,
                        label = { Text(if (extended) "输入文字" else "英文、数字与常见标点") }, isError = !supported,
                        supportingText = when {
                            !supported && clipboard.available -> ({ Text("仅支持 12 KiB 以内、不含空字符的文字") })
                            !supported -> ({ Text("当前电脑仅支持 64 个字符以内的单行文字") })
                            sendFailed -> ({ Text("发送失败，文字已保留") })
                            usePaste -> ({ Text("将写入电脑剪贴板并粘贴") })
                            else -> null
                        },
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedTextColor = desktopInk, unfocusedTextColor = desktopInk,
                            focusedLabelColor = desktopAccent, unfocusedLabelColor = desktopMuted,
                            focusedBorderColor = desktopAccent, unfocusedBorderColor = desktopMuted,
                            cursorColor = desktopAccent,
                        ),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = if (extended) KeyboardType.Text else KeyboardType.Ascii,
                            autoCorrectEnabled = false, imeAction = ImeAction.Send,
                        ),
                        keyboardActions = KeyboardActions(onSend = { send() }),
                    )
                    DesktopToolButton(if (sending != null) "正在发送" else if (usePaste) "粘贴" else "发送", "desktop_keyboard_send", enabled = canSend) {
                        send()
                    }
                    if (compact) DesktopFloatingToggle(true) { leaveInput(); onCollapse() }
                }
            }
            if (clipboard.available) DesktopClipboardNotice(clipboard, busy)
        }
    }
}
