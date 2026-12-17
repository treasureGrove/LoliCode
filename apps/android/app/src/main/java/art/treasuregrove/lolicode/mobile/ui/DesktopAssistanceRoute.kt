package art.treasuregrove.lolicode.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import art.treasuregrove.lolicode.mobile.BuildConfig
import art.treasuregrove.lolicode.mobile.CompanionViewModel
import art.treasuregrove.lolicode.mobile.data.AccountExpired
import art.treasuregrove.lolicode.mobile.data.AssistanceViewerPhase
import art.treasuregrove.lolicode.mobile.data.DesktopAssistanceRequest
import art.treasuregrove.lolicode.mobile.data.RemoteAssistanceViewer
import art.treasuregrove.lolicode.mobile.data.RemoteDeviceAuthorizationFailure
import art.treasuregrove.lolicode.mobile.data.remoteDeviceSignInAgain
import art.treasuregrove.lolicode.mobile.protocol.AccountDevice
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The route owns the foreground viewer. Leaving it never retains a remote input grant. */
@Composable
internal fun DesktopAssistanceRoute(model: CompanionViewModel, accountId: String?, onBack: () -> Unit) {
    val context = LocalContext.current
    val viewer = remember(context, model) { RemoteAssistanceViewer(context.applicationContext, model::desktopFilePicker) }
    val session by viewer.state.collectAsStateWithLifecycle()
    val assistance by model.desktopAssistance.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val currentBack by rememberUpdatedState(onBack)
    var manual by remember { mutableStateOf(false) }
    var showingViewer by remember { mutableStateOf(false) }
    var hostName by remember { mutableStateOf<String?>(null) }
    var pending by remember { mutableStateOf<DesktopAssistanceRequest?>(null) }
    var activeRequest by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun leave() {
        viewer.end()
        currentBack()
    }

    fun clearRequest(requestId: String) {
        if (pending?.requestId == requestId) pending = null
        if (activeRequest == requestId) activeRequest = null
        model.finishDesktopAssistance(requestId)
    }

    fun disconnect() {
        viewer.end()
        activeRequest?.let(::clearRequest)
        showingViewer = false
    }

    DisposableEffect(viewer, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP && !viewer.pickingDocument) leave()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            viewer.close()
            (activeRequest ?: pending?.requestId)?.let(model::finishDesktopAssistance)
        }
    }
    BackHandler { if (showingViewer) disconnect() else leave() }

    val reply = assistance.directory?.request
    LaunchedEffect(manual, accountId, pending?.requestId, reply) {
        if (manual || accountId == null) return@LaunchedEffect
        val expected = pending?.requestId ?: return@LaunchedEffect
        if (reply == null || reply.requestId != expected) return@LaunchedEffect
        when (reply.status) {
            "rejected" -> {
                clearRequest(expected)
                error = if (model.needsDeviceSignInForAssistance(accountId)) remoteDeviceSignInAgain
                    else "这台电脑当前无法自动接入，请查看电脑端的「远程桌面」状态后重试。"
            }
            "approved" -> {
                val grant = reply.connection ?: return@LaunchedEffect
                if (activeRequest != null) return@LaunchedEffect
                activeRequest = expected
                pending = null
                hostName = reply.host.deviceName
                showingViewer = true
                viewer.connect(grant.server, grant.invite, grant.room, grant.ticket)
            }
            else -> Unit
        }
    }
    LaunchedEffect(pending?.requestId) {
        val awaiting = pending ?: return@LaunchedEffect
        delay((awaiting.expiresAt - System.currentTimeMillis()).coerceAtLeast(0))
        if (pending?.requestId == awaiting.requestId) {
            clearRequest(awaiting.requestId)
            error = if (model.needsDeviceSignInForAssistance(accountId)) remoteDeviceSignInAgain
                else "连接超时，请查看电脑端的「远程桌面」状态后重试。"
        }
    }
    LaunchedEffect(session.phase) {
        if (session.phase == AssistanceViewerPhase.ENDED) activeRequest?.let(::clearRequest)
    }

    LoliTheme {
        if (showingViewer) {
            DesktopAssistanceViewer(viewer, session, hostName, accountConnection = !manual, onDisconnect = ::disconnect)
            return@LoliTheme
        }
        Scaffold(
            modifier = Modifier.fillMaxSize().safeDrawingPadding().imePadding(),
            containerColor = LoliColors.Background,
            contentWindowInsets = WindowInsets(0, 0, 0, 0),
            topBar = {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 62.dp).padding(end = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = ::leave) { AppGlyph(Glyph.Back, description = "返回上一页") }
                    Column(Modifier.weight(1f)) {
                        Text("远程桌面", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                    }
                    if (!manual && accountId != null) {
                        IconButton(onClick = {
                            error = null
                            model.refreshDesktopAssistance()
                        }, enabled = !busy) {
                            AppGlyph(Glyph.Refresh, description = "刷新远程桌面设备")
                        }
                    }
                }
            },
        ) { padding ->
            Column(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding)) {
                if (BuildConfig.DEBUG) {
                    TabRow(selectedTabIndex = if (manual) 1 else 0, containerColor = LoliColors.Background) {
                        Tab(selected = !manual, onClick = { manual = false }, text = { Text("同账号设备") }, enabled = !busy)
                        Tab(selected = manual, onClick = {
                            pending?.requestId?.let(::clearRequest)
                            error = null
                            manual = true
                        }, text = { Text("邀请码测试") }, enabled = !busy)
                    }
                }
                if (manual) {
                    ManualAssistanceInvite { server, invite ->
                        hostName = null
                        showingViewer = true
                        viewer.connect(server, invite)
                    }
                } else {
                    DesktopDirectory(
                        signedIn = accountId != null,
                        devices = assistance.directory?.devices,
                        unavailable = assistance.unavailable,
                        pending = pending,
                        busy = busy,
                        error = error,
                        onCancel = { pending?.requestId?.let(::clearRequest) },
                        onConnect = { id ->
                            if (!busy && pending == null) {
                                busy = true
                                error = null
                                scope.launch {
                                    try {
                                        pending = model.requestDesktopAssistance(id).copy(connection = null)
                                    } catch (canceled: CancellationException) {
                                        throw canceled
                                    } catch (_: AccountExpired) {
                                        error = remoteDeviceSignInAgain
                                    } catch (failure: RemoteDeviceAuthorizationFailure) {
                                        error = failure.message
                                    } catch (_: Exception) {
                                        error = "发起连接失败，请检查电脑是否在线后重试。"
                                    } finally {
                                        busy = false
                                    }
                                }
                            }
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun DesktopDirectory(
    signedIn: Boolean,
    devices: List<AccountDevice>?,
    unavailable: Boolean,
    pending: DesktopAssistanceRequest?,
    busy: Boolean,
    error: String?,
    onCancel: () -> Unit,
    onConnect: (String) -> Unit,
) {
    LazyVerticalGrid(
        columns = GridCells.Adaptive(300.dp), modifier = Modifier.fillMaxSize(), contentPadding = PaddingValues(20.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (!signedIn) {
            item(span = { GridItemSpan(maxLineSpan) }) { LoliCard {
                Text("登录后查看同账号电脑", fontWeight = FontWeight.SemiBold)
                Text("请返回设备页登录 LoliCode。", color = LoliColors.Muted)
            } }
        } else {
            if (pending != null) item(key = "pending", span = { GridItemSpan(maxLineSpan) }) { LoliCard {
                Text("正在连接 ${pending.host.deviceName}", fontWeight = FontWeight.SemiBold)
                Text("正在等待电脑自动接入。", color = LoliColors.Muted)
                TextButton(onClick = onCancel, modifier = Modifier.testTag("cancel_desktop_request")) { Text("取消请求") }
            } }
            val message = error ?: if (unavailable) "远程桌面设备服务暂不可用。" else null
            if (message != null) item(key = "error", span = { GridItemSpan(maxLineSpan) }) {
                Text(message, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }
            if ((devices == null && message == null) || busy) item(key = "loading", span = { GridItemSpan(maxLineSpan) }) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            }
            if (devices?.isEmpty() == true && !unavailable) item(key = "empty", span = { GridItemSpan(maxLineSpan) }) { LoliCard {
                Text("未发现同账号电脑", fontWeight = FontWeight.SemiBold)
                Text("在电脑端登录同一 LoliCode 账号后重试。", color = LoliColors.Muted)
            } }
            items(devices.orEmpty().sortedByDescending { it.online && !unavailable }, key = AccountDevice::deviceId) { device ->
                LoliCard {
                    val online = device.online && !unavailable
                    val awaiting = pending?.host?.deviceId == device.deviceId
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        GlyphTile(Glyph.Devices, color = LoliColors.Violet, background = LoliColors.VioletSoft, size = 48.dp)
                        Text(device.deviceName, Modifier.weight(1f), fontWeight = FontWeight.SemiBold,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        StatusPill(when {
                            unavailable -> "状态待更新"
                            online -> "在线"
                            else -> "离线"
                        }, color = if (online) LoliColors.Green else LoliColors.Muted,
                            background = if (online) LoliColors.GreenSoft else LoliColors.VioletSoft)
                    }
                    FilledTonalButton(
                        onClick = { onConnect(device.deviceId) }, enabled = online && !busy && pending == null,
                        modifier = Modifier.align(Alignment.End).heightIn(min = 48.dp).testTag("remote_desktop_${device.deviceId}"),
                    ) {
                        Text(if (awaiting) "正在连接" else "连接")
                        if (online && !awaiting) {
                            Spacer(Modifier.width(4.dp))
                            AppGlyph(Glyph.Right, size = 17.dp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ManualAssistanceInvite(onConnect: (String, String) -> Unit) {
    var server by remember { mutableStateOf("") }
    var invite by remember { mutableStateOf("") }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        LoliCard {
            OutlinedTextField(
                value = server, onValueChange = { server = it.take(512) },
                modifier = Modifier.fillMaxWidth().testTag("desktop_test_server"),
                label = { Text("信令服务器地址") }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            )
            OutlinedTextField(
                value = invite, onValueChange = { invite = it.take(64) },
                modifier = Modifier.fillMaxWidth().testTag("desktop_test_invite"),
                label = { Text("一次性邀请码") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            )
            Button(
                onClick = {
                    val code = invite.trim()
                    invite = ""
                    onConnect(server.trim(), code)
                },
                modifier = Modifier.fillMaxWidth(),
                enabled = server.isNotBlank() && invite.trim().startsWith("lcra1."),
                shape = RoundedCornerShape(14.dp),
            ) { Text("连接") }
        }
    }
}
