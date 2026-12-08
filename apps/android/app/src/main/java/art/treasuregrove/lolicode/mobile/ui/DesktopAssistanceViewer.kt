package art.treasuregrove.lolicode.mobile.ui

import androidx.activity.compose.LocalActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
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
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPath
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPhase
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerState
import art.treasuregrove.lolicode.mobile.data.AssistanceDisplayNotice
import art.treasuregrove.lolicode.mobile.data.AssistanceQuality
import art.treasuregrove.lolicode.mobile.data.AssistanceQualityNotice
import art.treasuregrove.lolicode.mobile.data.AssistanceStreamStats
import art.treasuregrove.lolicode.mobile.data.RemoteAssistanceViewer
import art.treasuregrove.lolicode.mobile.data.validAssistanceText
import kotlinx.coroutines.delay
import kotlin.math.min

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
    val videoReady = state.videoWidth > 0 && state.videoHeight > 0
    val connected = state.phase == AssistanceViewerPhase.CONNECTED
    val canControl = connected && videoReady && state.controlEnabled && !viewOnly && !state.displayInputPaused
    val extended = canControl && state.extendedControl
    val activeMode = if (mode == DesktopTouchMode.Drag && !extended) DesktopTouchMode.Touch else mode

    fun collapse() {
        expanded = false
        panel = null
    }

    LaunchedEffect(canControl) {
        if (!canControl && panel == DesktopPanel.Keyboard) panel = null
    }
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
            Modifier.matchParentSize(), viewer, state, status, activeMode, pointer,
            videoReady = videoReady, canControl = canControl && !expanded,
        )
        if (expanded) {
            Box(Modifier.matchParentSize().pointerInput(wide) { detectTapGestures { closeActiveLayer() } })
        }
        val keyboard = panel == DesktopPanel.Keyboard && canControl
        val insets = if (wide && expanded && connected && !keyboard) Modifier
            else Modifier.safeContentPadding().padding(8.dp)
        BoxWithConstraints(
            Modifier.matchParentSize().then(insets).then(if (keyboard) Modifier.imePadding() else Modifier),
        ) {
            when {
                !expanded -> Surface(
                    modifier = Modifier.align(Alignment.TopEnd),
                    shape = CircleShape, color = desktopChrome.copy(alpha = 0.92f), shadowElevation = 5.dp,
                    border = BorderStroke(1.dp, desktopMuted.copy(alpha = 0.22f)),
                ) {
                    DesktopFloatingToggle(false) { expanded = true }
                }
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
                    DesktopKeyboard(viewer, extended, onReturnToMenu = { panel = null }, onCollapse = ::collapse, onDisconnect = onDisconnect)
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
                                    DesktopPanel.Display -> DesktopDisplayTools(state, hideSystemBars, viewer::requestDisplay, viewer::requestQuality) {
                                        hideSystemBars = it
                                    }
                                    DesktopPanel.Network -> DesktopNetworkStats(state.metrics)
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
    mode: DesktopTouchMode,
    pointer: MutableState<DesktopPoint>,
    videoReady: Boolean,
    canControl: Boolean,
) {
    val ended = state.phase == AssistanceViewerPhase.ENDED
    BoxWithConstraints(modifier.background(desktopCanvas), contentAlignment = Alignment.Center) {
        if (!ended && state.phase != AssistanceViewerPhase.IDLE) {
            val videoModifier = if (videoReady) {
                val scale = min(maxWidth.value / state.videoWidth, maxHeight.value / state.videoHeight)
                Modifier.size((state.videoWidth * scale).dp, (state.videoHeight * scale).dp)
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
        if (canControl) {
            val focus = remember { FocusRequester() }
            LaunchedEffect(focus) { focus.requestFocus() }
            if (mode != DesktopTouchMode.Touch) Canvas(Modifier.matchParentSize()) {
                val frame = desktopFrame(size.width, size.height, state.videoWidth, state.videoHeight)
                if (frame != null) {
                    val position = pointer.value
                    val at = Offset((frame.left + position.x * frame.width).toFloat(),
                        (frame.top + position.y * frame.height).toFloat())
                    drawCircle(desktopCanvas, 9.dp.toPx(), at, style = Stroke(3.dp.toPx()))
                    drawCircle(desktopAccent, 9.dp.toPx(), at, style = Stroke(1.5.dp.toPx()))
                    drawCircle(desktopAccent, 1.5.dp.toPx(), at)
                }
            }
            Box(
                Modifier.matchParentSize().focusRequester(focus).desktopHardwareKeys(viewer)
                    .desktopMouse(viewer, state.videoWidth, state.videoHeight, state.extendedControl, pointer)
                    .desktopTouch(viewer, state.videoWidth, state.videoHeight, mode, pointer)
                    .semantics { contentDescription = "远程桌面触控区域" }.testTag("desktop_touch_surface"),
            )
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
                DesktopTouchMode.Touch -> "轻点左键，长按松手右键，双指滚动"
                DesktopTouchMode.Pointer -> "滑动移动指针，轻点执行点击，双指滚动"
                DesktopTouchMode.Drag -> "从起点拖到终点，松手发送"
            }, Modifier.padding(vertical = 3.dp), color = desktopMuted, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
private fun DesktopSectionTitle(title: String) {
    Text(title, color = desktopInk, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
}

@Composable
private fun DesktopQuickTile(
    label: String, glyph: Glyph, tag: String, modifier: Modifier, enabled: Boolean = true, onClick: () -> Unit,
) {
    val ink = if (enabled) desktopInk else desktopMuted.copy(alpha = 0.62f)
    Surface(
        onClick = onClick, enabled = enabled, modifier = modifier.height(72.dp).testTag(tag),
        shape = RoundedCornerShape(10.dp), color = desktopSelected.copy(alpha = if (enabled) 0.46f else 0.24f),
        contentColor = ink,
    ) {
        Column(Modifier.fillMaxSize().padding(horizontal = 4.dp), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            AppGlyph(glyph, tint = ink, size = 19.dp)
            Text(label, Modifier.padding(top = 4.dp), style = MaterialTheme.typography.labelSmall,
                maxLines = 2, textAlign = TextAlign.Center)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DesktopDisplayTools(
    state: AssistanceViewerState, hideSystemBars: Boolean,
    onDisplay: (String) -> Unit,
    onQuality: (AssistanceQuality) -> Unit, onHideSystemBars: (Boolean) -> Unit,
) {
    DesktopSectionTitle("屏幕")
    val displays = state.displays
    if (displays == null) {
        Text("此连接未提供屏幕选择", Modifier.padding(vertical = 5.dp),
            color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    } else {
        val canSelect = state.pendingDisplay == null &&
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
    if (quality != null) {
        val text = when {
            state.pendingQuality != null -> "正在应用 " + state.pendingQuality.label
            state.qualityNotice == AssistanceQualityNotice.Rejected -> "电脑未改变画质"
            state.qualityNotice == AssistanceQualityNotice.TimedOut -> "电脑暂未回复"
            else -> "画质上限"
        }
        Text(text, Modifier.padding(horizontal = 6.dp, vertical = 3.dp), color = desktopMuted, style = MaterialTheme.typography.bodySmall)
        DesktopStrip {
            for (mode in AssistanceQuality.entries) DesktopChoice(
                mode.label, quality == mode, "desktop_quality_" + mode.wire, enabled = state.pendingQuality == null,
            ) { onQuality(mode) }
        }
    } else {
        Text("此连接未提供画质选项", Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
            color = desktopMuted, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun DesktopNetworkStats(stats: AssistanceStreamStats) {
    val values = listOf(
        "延迟" to stats.rttMs?.let { "$it ms" },
        "码率" to stats.bitrateKbps?.let { "$it kbps" },
        "丢包" to stats.lossPermille?.let { "${it / 10}.${it % 10}%" },
        "抖动" to stats.jitterMs?.let { "$it ms" },
        "帧率" to stats.fps?.let { "$it fps" },
    )
    val item: @Composable (String, String?, Modifier) -> Unit = { label, value, modifier ->
        Column(modifier.padding(horizontal = 5.dp, vertical = 5.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = desktopMuted)
            Text(value ?: "—", style = MaterialTheme.typography.bodySmall, color = desktopInk, maxLines = 1,
                overflow = TextOverflow.Ellipsis)
        }
    }
    Row(Modifier.fillMaxWidth()) { for ((label, value) in values) item(label, value, Modifier.weight(1f)) }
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
        colors = ButtonDefaults.textButtonColors(contentColor = desktopAccent),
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

internal data class DesktopPoint(val x: Double, val y: Double)

private data class DesktopFrameBounds(val left: Double, val top: Double, val width: Double, val height: Double)

private fun desktopFrame(width: Float, height: Float, videoWidth: Int, videoHeight: Int): DesktopFrameBounds? {
    if (width <= 0 || height <= 0 || videoWidth <= 0 || videoHeight <= 0) return null
    val scale = min(width.toDouble() / videoWidth, height.toDouble() / videoHeight)
    val fittedWidth = videoWidth * scale
    val fittedHeight = videoHeight * scale
    return DesktopFrameBounds((width - fittedWidth) / 2, (height - fittedHeight) / 2, fittedWidth, fittedHeight)
}

/** Maps only the visible, aspect-fitted frame. The surrounding bars are never input targets. */
internal fun desktopPoint(
    x: Float, y: Float, width: Int, height: Int, videoWidth: Int, videoHeight: Int,
): DesktopPoint? {
    val frame = desktopFrame(width.toFloat(), height.toFloat(), videoWidth, videoHeight) ?: return null
    val u = (x - frame.left) / frame.width
    val v = (y - frame.top) / frame.height
    if (u !in 0.0..1.0 || v !in 0.0..1.0) return null
    return DesktopPoint(u, v)
}

internal fun relativeDesktopPoint(
    current: DesktopPoint, deltaX: Float, deltaY: Float, width: Int, height: Int, videoWidth: Int, videoHeight: Int,
): DesktopPoint {
    val frame = desktopFrame(width.toFloat(), height.toFloat(), videoWidth, videoHeight) ?: return current
    if (!deltaX.isFinite() || !deltaY.isFinite()) return current
    return DesktopPoint(
        (current.x + deltaX / frame.width).coerceIn(0.0, 1.0),
        (current.y + deltaY / frame.height).coerceIn(0.0, 1.0),
    )
}

private fun Modifier.desktopTouch(
    viewer: RemoteAssistanceViewer, frameWidth: Int, frameHeight: Int,
    mode: DesktopTouchMode, pointer: MutableState<DesktopPoint>,
) = pointerInput(viewer, frameWidth, frameHeight, mode) {
    val wheelTick = 38.dp.toPx()
    val touchSlop = viewConfiguration.touchSlop
    val longPress = viewConfiguration.longPressTimeoutMillis
    awaitEachGesture {
        val down = awaitFirstDown()
        if (down.type == PointerType.Mouse) return@awaitEachGesture
        fun point(position: Offset) = desktopPoint(position.x, position.y, size.width, size.height, frameWidth, frameHeight)
        val start = point(down.position) ?: return@awaitEachGesture
        down.consume()
        if (mode == DesktopTouchMode.Drag) pointer.value = start
        var moved = false
        var scrolled = false
        var wheelTravel = 0f
        var lastMotion = down.uptimeMillis - 40
        while (true) {
            val changes = awaitPointerEvent().changes.filter { it.type != PointerType.Mouse }
            val fingers = changes.filter { it.pressed }
            if (fingers.isEmpty()) {
                val up = changes.find { it.id == down.id }
                if (!scrolled && up != null && !up.isConsumed) {
                    val target = if (mode == DesktopTouchMode.Pointer) pointer.value else point(up.position)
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
            if (fingers.size >= 2) {
                scrolled = true
                val a = fingers[0]
                val b = fingers[1]
                val center = (a.position + b.position) / 2f
                val target = if (mode == DesktopTouchMode.Pointer) pointer.value else point(center)
                if (a.previousPressed && b.previousPressed && target != null) {
                    val previousY = (a.previousPosition.y + b.previousPosition.y) / 2f
                    wheelTravel += center.y - previousY
                    val steps = (wheelTravel / wheelTick).toInt().coerceIn(-3, 3)
                    if (steps != 0) {
                        wheelTravel -= steps * wheelTick
                        pointer.value = target
                        viewer.sendWheel(target.x, target.y, steps)
                    }
                } else wheelTravel = 0f
            } else if (!scrolled) {
                val finger = fingers.single()
                moved = moved || (finger.position - down.position).getDistance() > touchSlop
                if (moved) {
                    val target = if (mode == DesktopTouchMode.Pointer) {
                        val delta = finger.position - finger.previousPosition
                        relativeDesktopPoint(pointer.value, delta.x, delta.y, size.width, size.height, frameWidth, frameHeight)
                    } else point(finger.position)
                    if (target != null) {
                        pointer.value = target
                        if (mode != DesktopTouchMode.Drag && finger.uptimeMillis - lastMotion >= 40) {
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
    onReturnToMenu: () -> Unit,
    onCollapse: () -> Unit,
    onDisconnect: () -> Unit,
) {
    var shortcuts by remember { mutableStateOf(false) }
    var text by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf<List<DesktopKey>?>(null) }
    val focus = LocalFocusManager.current
    val inputMethod = LocalSoftwareKeyboardController.current
    val keys = text.mapNotNull(::desktopKey)
    val supported = text.isEmpty() || if (extended) validAssistanceText(text) else keys.size == text.length
    val canSend = supported && text.isNotEmpty() && sending == null

    fun leaveInput() {
        inputMethod?.hide()
        focus.clearFocus()
    }

    fun send() {
        if (!canSend) return
        if (extended) {
            viewer.sendText(text)
            text = ""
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
        Row(Modifier.fillMaxWidth().padding(horizontal = 5.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = { leaveInput(); onReturnToMenu() }) {
                AppGlyph(Glyph.Back, tint = desktopAccent, description = "返回远控菜单")
            }
            Text("键盘", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            DesktopDisconnect(onDisconnect = { leaveInput(); onDisconnect() })
            DesktopFloatingToggle(true) { leaveInput(); onCollapse() }
        }
        Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            DesktopChoice("输入法", !shortcuts, "desktop_keyboard_ime", enabled = sending == null) { shortcuts = false }
            DesktopChoice("快捷键", shortcuts, "desktop_keyboard_shortcuts", enabled = sending == null) {
                leaveInput()
                shortcuts = true
            }
        }
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 10.dp, vertical = 6.dp)) {
            if (shortcuts) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), maxItemsInEachRow = 4) {
                    for ((label, code) in listOf("←" to "ArrowLeft", "↑" to "ArrowUp", "↓" to "ArrowDown", "→" to "ArrowRight",
                        "回车" to "Enter", "退格" to "Backspace", "Tab" to "Tab", "Esc" to "Escape")) {
                        OutlinedButton(
                            onClick = { viewer.sendKey(code) },
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = desktopInk),
                            contentPadding = PaddingValues(horizontal = 5.dp),
                            modifier = Modifier.width(54.dp).heightIn(min = 48.dp).testTag("desktop_key_" + code.lowercase()),
                        ) { Text(label) }
                    }
                }
            } else {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = text, onValueChange = { if (it.length <= 64) text = it }, enabled = sending == null,
                        modifier = Modifier.weight(1f).testTag("desktop_keyboard_text"), singleLine = true,
                        label = { Text(if (extended) "输入文字" else "英文、数字与常见标点") }, isError = !supported,
                        supportingText = if (supported) null else ({ Text("含有电脑端暂不支持的字符") }),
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
                    DesktopToolButton(if (sending == null) "发送" else "正在发送", "desktop_keyboard_send", enabled = canSend) {
                        send()
                    }
                }
            }
        }
    }
}
