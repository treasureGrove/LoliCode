package art.treasuregrove.lolicode.mobile.ui

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.provider.OpenableColumns
import android.view.View
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalView
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import art.treasuregrove.lolicode.mobile.data.*
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import kotlinx.coroutines.*

@Composable
internal fun rememberDesktopTransfers(viewer: RemoteAssistanceViewer): DesktopTransfers {
    val view = LocalView.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val scope = rememberCoroutineScope()
    val transfers = remember(viewer, view, lifecycle) { DesktopTransfers(viewer, view, lifecycle, scope) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument(), transfers::picked)
    val create = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream"), transfers::picked)
    SideEffect {
        transfers.launchPicker = { name ->
            if (name == null) pick.launch(arrayOf("*/*")) else create.launch(name)
        }
    }
    DisposableEffect(transfers) { onDispose { transfers.cancel() } }
    return transfers
}

internal class DesktopTransfers(
    private val viewer: RemoteAssistanceViewer, private val view: View,
    private val lifecycle: Lifecycle, private val scope: CoroutineScope,
) {
    var busy by mutableStateOf(false)
        private set
    var notice by mutableStateOf<String?>(null)
        private set
    lateinit var launchPicker: (String?) -> Unit
    private var task: Job? = null
    private var selection: CompletableDeferred<Uri?>? = null
    private val context = view.context.applicationContext
    private val resolver = context.contentResolver
    private val clipboard get() = checkNotNull(context.getSystemService(ClipboardManager::class.java))

    fun cancel() { task?.cancel() }
    fun picked(uri: Uri?) { selection?.complete(uri) }

    private fun checkForeground() {
        if (!view.isAttachedToWindow || !view.hasWindowFocus() || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
            throw TransferFailure(TransferIssue.Denied)
    }

    private suspend fun pick(name: String?): Uri = withContext(Dispatchers.Main.immediate) {
        checkForeground()
        val result = CompletableDeferred<Uri?>()
        selection = result
        viewer.documentPicker(true)
        var returned = false
        try {
            launchPicker(name)
            val picked = result.await()
            returned = true
            val uri = picked ?: throw TransferFailure(TransferIssue.Cancelled)
            if (uri.scheme != ContentResolver.SCHEME_CONTENT) invalidTransfer()
            uri
        } finally {
            selection = null
            viewer.documentPicker(false)
            // Never keep the viewer connected in the background when a picker times out.
            // Normal SAF results arrive in onActivityResult before onStart() advances lifecycle to STARTED.
            if (!returned && !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) viewer.end()
        }
    }

    fun start(kind: TransferKind, sending: Boolean) {
        if (busy || !view.hasWindowFocus()) return
        val image = kind == TransferKind.Image
        val item = if (image) "图片" else "文件"
        task = scope.launch {
            busy = true
            notice = if (sending) "正在准备$item…" else if (image) "正在读取电脑剪贴板…" else "请在电脑上选择要发送的文件"
            try {
                viewer.transfer(
                    kind,
                    prepare = if (sending) { file -> prepare(file, image) } else null,
                    save = { file, name ->
                        if (image) saveImage(file)
                        else {
                            val target = pick(name)
                            currentCoroutineContext().ensureActive()
                            val output = resolver.openOutputStream(target, "wt") ?: throw TransferFailure(TransferIssue.Unavailable)
                            output.use { file.inputStream().use { input -> copyLimited(input, it) } }
                        }
                    },
                    progress = { percent ->
                        notice = when {
                            percent < 100 -> (if (sending) "正在发送" else "正在接收") + "$item $percent%"
                            sending -> "等待电脑保存$item…"
                            else -> "正在保存$item…"
                        }
                    },
                )
                notice = when {
                    image -> if (sending) "图片已复制到电脑剪贴板" else "图片已复制到本机剪贴板"
                    sending -> "文件已保存到电脑"
                    else -> "文件已保存到本机"
                }
            } catch (failure: TransferFailure) {
                notice = failure.issue.message
            } catch (cancelled: CancellationException) {
                notice = "已取消传输"
                throw cancelled
            } finally { busy = false }
        }
    }

    private suspend fun prepare(file: File, image: Boolean): String {
        val uri = if (!image) pick(null) else withContext(Dispatchers.Main.immediate) {
            checkForeground()
            clipboard.primaryClip?.getItemAt(0)?.uri?.takeIf { it.scheme == ContentResolver.SCHEME_CONTENT }
                ?: throw TransferFailure(TransferIssue.Empty)
        }
        val name = if (image) "clipboard.png" else resolver.query(uri,
            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null
        )?.use {
            if (!it.moveToFirst()) return@use null
            val size = it.getColumnIndex(OpenableColumns.SIZE)
            if (size >= 0 && !it.isNull(size) && it.getLong(size) > transferMaxBytes)
                throw TransferFailure(TransferIssue.TooLarge)
            it.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { index -> index >= 0 }?.let(it::getString)
        } ?: "document.bin"
        val input = resolver.openInputStream(uri) ?: throw TransferFailure(TransferIssue.Unavailable)
        input.use { file.outputStream().use { output -> copyLimited(it, output) } }
        if (image) normalizeImage(file, file, requirePng = false)
        return if (image) name else sanitizeTransferFileName(name)
    }

    private fun sanitizeTransferFileName(raw: String): String {
        val cleaned = buildString(raw.length) {
            for (ch in raw) {
                val illegal = ch.isISOControl() || ch in "/\\:*?\"<>|%" ||
                    ch in '\u202a'..'\u202e' || ch in '\u2066'..'\u2069' ||
                    ch == '\u061c' || ch == '\u200e' || ch == '\u200f'
                append(if (illegal) '_' else ch)
            }
        }.trim().trimEnd('.')
        if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") return "document.bin"
        val stem = cleaned.substringBefore('.').trimEnd().uppercase()
        val reserved = stem in setOf("CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$") ||
            ((stem.startsWith("COM") || stem.startsWith("LPT")) && stem.length == 4 && stem[3] in "0123456789\u00b9\u00b2\u00b3")
        val safe = if (reserved) "_$cleaned" else cleaned
        if (safe.length <= 180) return safe
        val dot = safe.lastIndexOf('.')
        if (dot in 1 until safe.length - 1 && safe.length - dot <= 24) {
            val ext = safe.substring(dot)
            return safe.substring(0, (180 - ext.length).coerceAtLeast(1)).trimEnd('.') + ext
        }
        return safe.substring(0, 180).trimEnd('.')
    }

    private suspend fun saveImage(file: File) {
        val directory = File(context.cacheDir, "desktop-clipboard").apply { mkdirs() }
        val cutoff = System.currentTimeMillis() - 3_600_000
        directory.listFiles()?.filter { it.isFile && it.lastModified() < cutoff }?.forEach { it.delete() }
        val image = File(directory, UUID.randomUUID().toString() + ".png")
        var published = false
        try {
            normalizeImage(file, image, requirePng = true)
            val uri = FileProvider.getUriForFile(context, context.packageName + ".desktop.clipboard", image)
            withContext(Dispatchers.Main.immediate) {
                checkForeground()
                val clip = ClipData("远程图片", arrayOf("image/png"), ClipData.Item(uri))
                if (Build.VERSION.SDK_INT >= 33) {
                    clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
                }
                clipboard.setPrimaryClip(clip)
                published = true
                android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
                    java.util.concurrent.ForkJoinPool.commonPool().execute { image.delete() }
                }, 3_600_000)
            }
        } finally { if (!published) image.delete() }
    }
}

internal suspend fun copyLimited(input: InputStream, output: OutputStream) {
    val bytes = ByteArray(32 * 1024)
    var total = 0
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(bytes)
        if (read < 0) break
        total += read
        if (total > transferMaxBytes) throw TransferFailure(TransferIssue.TooLarge)
        output.write(bytes, 0, read)
    }
    if (total == 0) throw TransferFailure(TransferIssue.Empty)
}

private fun normalizeImage(source: File, target: File, requirePng: Boolean) {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(source.path, bounds)
    if (requirePng && bounds.outMimeType != "image/png") invalidTransfer()
    validateTransferImage(bounds.outWidth, bounds.outHeight)
    try {
        val bitmap = BitmapFactory.decodeFile(source.path) ?: invalidTransfer()
        try {
            validateTransferImage(bitmap.width, bitmap.height)
            target.outputStream().buffered().use { output ->
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) invalidTransfer()
            }
            if (target.length() > transferMaxBytes) throw TransferFailure(TransferIssue.TooLarge)
        } finally { bitmap.recycle() }
    } catch (_: OutOfMemoryError) { throw TransferFailure(TransferIssue.TooLarge) }
}
