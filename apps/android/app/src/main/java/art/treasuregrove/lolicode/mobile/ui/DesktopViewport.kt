package art.treasuregrove.lolicode.mobile.ui

import androidx.compose.ui.geometry.Offset
import kotlin.math.abs
import kotlin.math.min

internal data class DesktopPoint(val x: Double, val y: Double)

/** Zoom is relative to aspect fit. Pan is the displacement of the image centre in screen pixels. */
internal data class DesktopViewport(val zoom: Float = 1f, val pan: Offset = Offset.Zero) {
    companion object { const val maxZoom = 5f }
}

internal data class DesktopFrameBounds(val left: Double, val top: Double, val width: Double, val height: Double) {
    /** A tall phone can keep a landscape desktop above the keyboard and still fit a trackpad. */
    fun restingViewport(density: Float, safeTop: Int = 0): DesktopViewport {
        val available = top * 2
        val topInset = maxOf(92f * density, safeTop + 80f * density)
        return if (available - topInset >= 330f * density && height + available > width) {
            DesktopViewport(pan = Offset(0f, topInset - top.toFloat()))
        } else DesktopViewport()
    }

    fun transform(viewport: DesktopViewport) = DesktopFrameBounds(
        left + width * (1 - viewport.zoom) / 2 + viewport.pan.x,
        top + height * (1 - viewport.zoom) / 2 + viewport.pan.y,
        width * viewport.zoom,
        height * viewport.zoom,
    )

    /** Menu clicks and trackpad taps should always address a visible pixel after a local pan. */
    fun visiblePointer(viewport: DesktopViewport, pointer: DesktopPoint): DesktopPoint {
        val frame = transform(viewport)
        val centerX = left + width / 2
        val centerY = top + height / 2
        val x = frame.left + frame.width * pointer.x
        val y = frame.top + frame.height * pointer.y
        if (x in 0.0..(2 * centerX) && y in 0.0..(2 * centerY)) return pointer
        return DesktopPoint(((centerX - frame.left) / frame.width).coerceIn(0.0, 1.0),
            ((centerY - frame.top) / frame.height).coerceIn(0.0, 1.0))
    }

    /** Keep the same remote pixel under the pinch centre, stopping at the edges of the video. */
    fun zoomAt(start: DesktopViewport, from: Offset, to: Offset, ratio: Float): DesktopViewport {
        val zoom = (start.zoom * ratio).coerceIn(1f, DesktopViewport.maxZoom)
        if (zoom <= 1f) return DesktopViewport()
        val center = Offset((left + width / 2).toFloat(), (top + height / 2).toFloat())
        val pan = to - center - (from - center - start.pan) * (zoom / start.zoom)
        val limitX = (width * zoom / 2 - center.x).toFloat().coerceAtLeast(0f)
        // A short video may move inside its vertical letterbox while pinching.
        val limitY = abs(height * zoom / 2 - center.y).toFloat()
        return DesktopViewport(zoom, Offset(pan.x.coerceIn(-limitX, limitX), pan.y.coerceIn(-limitY, limitY)))
    }
}

internal fun desktopFrame(width: Float, height: Float, videoWidth: Int, videoHeight: Int): DesktopFrameBounds? {
    if (width <= 0 || height <= 0 || videoWidth <= 0 || videoHeight <= 0) return null
    val scale = min(width.toDouble() / videoWidth, height.toDouble() / videoHeight)
    val fittedWidth = videoWidth * scale
    val fittedHeight = videoHeight * scale
    return DesktopFrameBounds((width - fittedWidth) / 2, (height - fittedHeight) / 2, fittedWidth, fittedHeight)
}

/** Bars surrounding the video and pixels clipped by zoom are never direct input targets. */
internal fun desktopPoint(
    x: Float, y: Float, width: Int, height: Int, videoWidth: Int, videoHeight: Int,
    viewport: DesktopViewport = DesktopViewport(),
): DesktopPoint? {
    if (x !in 0f..width.toFloat() || y !in 0f..height.toFloat()) return null
    val frame = desktopFrame(width.toFloat(), height.toFloat(), videoWidth, videoHeight)?.transform(viewport) ?: return null
    val u = (x - frame.left) / frame.width
    val v = (y - frame.top) / frame.height
    if (u !in 0.0..1.0 || v !in 0.0..1.0) return null
    return DesktopPoint(u, v)
}

/** A trackpad tap must not activate an off-screen pointer after panning. */
internal fun relativeDesktopPoint(
    current: DesktopPoint, deltaX: Float, deltaY: Float, width: Int, height: Int, videoWidth: Int, videoHeight: Int,
    viewport: DesktopViewport = DesktopViewport(),
): DesktopPoint {
    val frame = desktopFrame(width.toFloat(), height.toFloat(), videoWidth, videoHeight)?.transform(viewport) ?: return current
    if (!deltaX.isFinite() || !deltaY.isFinite()) return current
    return DesktopPoint(
        (current.x + deltaX / frame.width).coerceIn(0.0, 1.0)
            .coerceIn(-frame.left / frame.width, (width - frame.left) / frame.width),
        (current.y + deltaY / frame.height).coerceIn(0.0, 1.0)
            .coerceIn(-frame.top / frame.height, (height - frame.top) / frame.height),
    )
}

/** Lock the gesture before emitting a wheel event. A pinch back to fit must never turn into a scroll. */
internal class DesktopTwoFingerGesture(
    private val fit: DesktopFrameBounds,
    private val start: DesktopViewport,
    first: Offset,
    second: Offset,
    private val slop: Float,
    private val wheelTick: Float,
    private val allowZoom: Boolean = true,
) {
    private val origin = (first + second) / 2f
    private val span = (first - second).getDistance().coerceAtLeast(1f)
    private var wheelPosition = origin.y
    private var scrolling = false
    private var pinching = false
    private var panning = false

    var viewport = start
        private set

    /** Returns at most three wheel ticks per event to match the remote input protocol. */
    fun update(first: Offset, second: Offset): Int {
        val center = (first + second) / 2f
        val distance = (first - second).getDistance()
        val travel = center - origin
        if (!scrolling) {
            if (allowZoom) {
                // Two nearly parallel fingers produce some span jitter, especially on long scrolls.
                if (abs(distance - span) >= maxOf(2 * slop, travel.getDistance() * 0.35f)) pinching = true
                if (start.zoom > 1f && travel.getDistance() >= slop) panning = true
                if (pinching || panning) {
                    viewport = fit.zoomAt(start, origin, center, if (pinching) distance / span else 1f)
                    return 0
                }
            }
            if (abs(travel.y) < wheelTick || abs(travel.y) < abs(travel.x)) return 0
            scrolling = true
        }
        val steps = ((center.y - wheelPosition) / wheelTick).toInt().coerceIn(-3, 3)
        wheelPosition += steps * wheelTick
        return steps
    }
}
