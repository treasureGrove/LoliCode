use crate::services::mobile_companion::MobileCompanionState;
use serde::{Deserialize, Serialize};
use tauri::{ipc::Response, State, WebviewWindow};

const UNAVAILABLE: &str = "remoteDesktopCaptureUnavailable";
const UNAUTHORIZED: &str = "remoteDesktopCaptureUnauthorized";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
enum CaptureResolution {
    #[serde(rename = "720p")]
    Standard,
    #[serde(rename = "1080p")]
    High,
    #[serde(rename = "original")]
    Original,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CaptureFormat {
    resolution: CaptureResolution,
    fps: u32,
}

impl Default for CaptureFormat {
    fn default() -> Self {
        Self {
            resolution: CaptureResolution::Standard,
            fps: 20,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CaptureEncoding {
    Jpeg,
    Bgrx,
    Nv12,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureLimits {
    max_fps: u32,
    max_frame_bytes: u64,
    max_bytes_per_second: u64,
}

#[derive(Serialize)]
struct CaptureDisplay {
    id: String,
    width: u32,
    height: u32,
}

#[derive(Serialize)]
pub(crate) struct CaptureDescriptor {
    token: String,
    width: u32,
    height: u32,
    fps: u32,
    format: CaptureFormat,
    encoding: CaptureEncoding,
    limits: CaptureLimits,
    displays: Vec<CaptureDisplay>,
    selected: String,
}

#[tauri::command]
pub(crate) async fn begin_remote_desktop_capture(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    request_id: String,
    display_id: Option<String>,
    format: Option<CaptureFormat>,
    preferred_encoding: Option<CaptureEncoding>,
) -> Result<CaptureDescriptor, String> {
    #[cfg(windows)]
    {
        let owner = windows::host_window(&window)?;
        if !state.remote_assistance_allows_unattended(&request_id).await {
            return Err(UNAUTHORIZED.into());
        }
        let descriptor = tauri::async_runtime::spawn_blocking(move || {
            windows::begin(
                owner,
                request_id,
                display_id.as_deref(),
                format.unwrap_or_default(),
                preferred_encoding,
            )
        })
        .await
        .map_err(|_| UNAVAILABLE.to_string())??;
        if !state
            .remote_assistance_allows_unattended(&descriptor.request_id)
            .await
        {
            windows::end(owner, &descriptor.descriptor.token);
            return Err(UNAUTHORIZED.into());
        }
        return Ok(descriptor.descriptor);
    }
    #[cfg(not(windows))]
    {
        let _ = (
            window,
            state,
            request_id,
            display_id,
            format,
            preferred_encoding,
            UNAUTHORIZED,
        );
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub(crate) async fn remote_desktop_capture_frame(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
    include_cursor: Option<bool>,
    frame_limit: Option<u32>,
) -> Result<Response, String> {
    #[cfg(windows)]
    {
        let owner = windows::host_window(&window)?;
        let frame = windows::reserve_frame(owner, &token)?;
        if !state
            .remote_assistance_allows_unattended(&frame.request_id)
            .await
        {
            frame.end();
            return Err(UNAUTHORIZED.into());
        }
        let pixels = frame
            .capture(include_cursor.unwrap_or(true), frame_limit)
            .await?;
        if !state
            .remote_assistance_allows_unattended(&frame.request_id)
            .await
        {
            frame.end();
            return Err(UNAUTHORIZED.into());
        }
        frame.complete()?;
        return Ok(Response::new(pixels));
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, token, include_cursor, frame_limit);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub(crate) async fn end_remote_desktop_capture(
    window: WebviewWindow,
    token: String,
) -> Result<(), String> {
    #[cfg(windows)]
    windows::end(windows::host_window(&window)?, &token);
    #[cfg(not(windows))]
    let _ = (window, token);
    Ok(())
}

pub(crate) fn revoke() {
    #[cfg(windows)]
    windows::revoke();
}

#[cfg(windows)]
pub(crate) fn active_local_desktop() -> bool {
    windows::interactive_desktop()
}

#[cfg(windows)]
pub(crate) fn active_local_desktop_fast() -> bool {
    windows::interactive_desktop_fast()
}

#[cfg(windows)]
pub(crate) use windows::{DesktopBounds, DesktopCaptureSource};

#[cfg(windows)]
pub(crate) fn unattended_capture_source(
    owner: usize,
    request_id: &str,
) -> Option<DesktopCaptureSource> {
    windows::unattended_source(owner, request_id)
}

#[cfg(windows)]
pub(crate) fn with_unattended_capture<T>(
    owner: usize,
    request_id: &str,
    source: &DesktopCaptureSource,
    run: impl FnOnce() -> T,
) -> Option<T> {
    windows::with_source(owner, request_id, source, run)
}

#[cfg(windows)]
mod windows {
    use super::{
        CaptureDescriptor, CaptureDisplay, CaptureEncoding, CaptureFormat, CaptureLimits,
        CaptureResolution, WebviewWindow, UNAUTHORIZED, UNAVAILABLE,
    };
    use image::{codecs::jpeg::JpegEncoder, ExtendedColorType};
    use std::{
        mem::size_of,
        ptr::{null_mut, NonNull},
        sync::{
            atomic::{AtomicBool, AtomicU32, Ordering},
            mpsc, Arc, Mutex, MutexGuard,
        },
        time::{Duration, Instant},
    };
    use tokio::sync::Notify;
    use uuid::Uuid;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::Gdi::{
            BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject,
            EnumDisplayMonitors, EnumDisplaySettingsW, GdiFlush, GetDC, GetMonitorInfoW,
            GetObjectW, ReleaseDC, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt,
            BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, COLORONCOLOR, DEVMODEW,
            DIB_RGB_COLORS, ENUM_CURRENT_SETTINGS, HALFTONE, HDC, HGDIOBJ, HMONITOR,
            MONITORINFOEXW, SRCCOPY,
        },
        System::{
            RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId},
            StationsAndDesktops::{
                CloseDesktop, GetProcessWindowStation, GetThreadDesktop, GetUserObjectInformationW,
                OpenInputDesktop, DESKTOP_READOBJECTS, UOI_NAME,
            },
            Threading::{GetCurrentProcessId, GetCurrentThreadId},
        },
        UI::{
            HiDpi::{
                SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            },
            WindowsAndMessaging::{
                DrawIconEx, GetCursorInfo, GetIconInfo, GetSystemMetrics, GetWindowThreadProcessId,
                CURSORINFO, CURSOR_SHOWING, DI_NORMAL, ICONINFO, MONITORINFOF_PRIMARY,
                SM_CMONITORS,
            },
        },
    };

    const LEASE: Duration = Duration::from_secs(6);
    const SESSION_LIMIT: Duration = Duration::from_secs(20 * 60);
    const CACHE_TTL: Duration = Duration::from_millis(200);
    const WORKER_WAIT_STEP: Duration = Duration::from_millis(250);
    const IDLE_REFRESH: Duration = Duration::from_millis(250);
    const MAX_POLL_WAIT: Duration = Duration::from_millis(20);
    const ENDED: &str = "remoteDesktopCaptureEnded";
    const BUSY: &str = "remoteDesktopCaptureBusy";
    const INVALID_DISPLAY: &str = "remoteDesktopCaptureInvalidDisplay";
    const INVALID_FORMAT: &str = "remoteDesktopCaptureInvalidFormat";
    const MAX_DISPLAYS: usize = 32;
    const MAX_RAW_DIMENSION: u32 = 8192;
    const MAX_RAW_FRAME_BYTES: u64 = 32 * 1024 * 1024;
    const MAX_RAW_BYTES_PER_SECOND: u64 = 768 * 1024 * 1024;
    const MAX_FRAME_RATE: u32 = 144;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) struct DesktopBounds {
        pub(crate) left: i32,
        pub(crate) top: i32,
        pub(crate) width: i32,
        pub(crate) height: i32,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct Monitor {
        handle: usize,
        device: [u16; 32],
        primary: bool,
        bounds: DesktopBounds,
    }

    #[derive(Debug, PartialEq, Eq)]
    struct Topology {
        bounds: DesktopBounds,
        monitors: Vec<Monitor>,
    }

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(crate) struct DesktopCaptureSource {
        token: Uuid,
        topology: Arc<Topology>,
        selected: Option<usize>,
    }

    #[derive(Clone, Copy)]
    struct CapturePlan {
        size: (u32, u32),
        encoding: CaptureEncoding,
        interval: Duration,
        fast_scaling: bool,
    }

    impl CapturePlan {
        fn limited_interval(self, limit: Option<u32>) -> Result<Duration, &'static str> {
            let Some(fps) = limit else {
                return Ok(self.interval);
            };
            if !(1..=MAX_FRAME_RATE).contains(&fps) {
                return Err(INVALID_FORMAT);
            }
            let interval = Duration::from_nanos(1_000_000_000 / u64::from(fps));
            if interval < self.interval {
                return Err(INVALID_FORMAT);
            }
            Ok(interval)
        }
    }

    struct FramePacer {
        interval: Duration,
        last: Instant,
        next: Instant,
    }

    impl FramePacer {
        fn new(now: Instant, interval: Duration) -> Self {
            Self {
                interval,
                last: now,
                next: now + interval,
            }
        }

        fn remaining(&mut self, now: Instant, interval: Duration) -> Duration {
            if self.interval != interval {
                // Restore from the actual last frame, never an old slow deadline.
                self.next = self.last + interval;
                self.interval = interval;
            }
            self.next.saturating_duration_since(now)
        }

        fn emitted(&mut self, now: Instant) {
            self.last = now;
            self.next += self.interval;
            if self.next <= now {
                self.next = now + self.interval;
            }
        }
    }

    // Keep the frame-rate deadline separate from idle refresh. DXGI wakes us on
    // changes, so a new desktop image need not wait for the next idle refresh.
    #[derive(Default)]
    struct DxgiOutputTiming {
        last_output: Option<(Instant, bool)>,
        cursor_changed: bool,
    }

    impl DxgiOutputTiming {
        fn idle_wait(&self, now: Instant, dirty: bool, include_cursor: bool) -> Duration {
            let Some((last, previous_cursor)) = self.last_output else {
                return Duration::ZERO;
            };
            if dirty || include_cursor != previous_cursor || (include_cursor && self.cursor_changed)
            {
                return Duration::ZERO;
            }
            IDLE_REFRESH.saturating_sub(now.saturating_duration_since(last))
        }

        fn emitted(&mut self, now: Instant, include_cursor: bool) {
            self.last_output = Some((now, include_cursor));
            self.cursor_changed = false;
        }
    }

    struct FrameSlot {
        latest: Option<(bool, Vec<u8>)>,
        error: Option<&'static str>,
    }

    struct CaptureChannel {
        stop: AtomicBool,
        include_cursor: AtomicBool,
        interval_ns: AtomicU32,
        slot: Mutex<FrameSlot>,
        notify: Notify,
    }

    impl CaptureChannel {
        fn new(include_cursor: bool, interval: Duration) -> Arc<Self> {
            Arc::new(Self {
                stop: AtomicBool::new(false),
                include_cursor: AtomicBool::new(include_cursor),
                // Validated intervals range from 1/144 second to one second.
                interval_ns: AtomicU32::new(interval.as_nanos() as u32),
                slot: Mutex::new(FrameSlot {
                    latest: None,
                    error: None,
                }),
                notify: Notify::new(),
            })
        }

        fn interval(&self) -> Duration {
            Duration::from_nanos(u64::from(self.interval_ns.load(Ordering::Relaxed)))
        }

        fn push_frame(&self, include_cursor: bool, bytes: Vec<u8>) {
            let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            if self.stop.load(Ordering::Acquire) || slot.error.is_some() {
                return;
            }
            slot.latest = Some((include_cursor, bytes));
            drop(slot);
            self.notify.notify_one();
        }

        fn take_frame(&self, include_cursor: bool) -> Result<Option<Vec<u8>>, &'static str> {
            let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            if self.stop.load(Ordering::Acquire) {
                return Err(ENDED);
            }
            if let Some(error) = slot.error {
                return Err(error);
            }
            // A cursor mode switch can race an in-progress capture.
            Ok(slot
                .latest
                .take()
                .and_then(|(with_cursor, bytes)| (with_cursor == include_cursor).then_some(bytes)))
        }

        fn push_error(&self, error: &'static str) {
            let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            slot.error.get_or_insert(error);
            slot.latest = None;
            drop(slot);
            self.notify.notify_waiters();
        }

        fn request_stop(&self) {
            self.stop.store(true, Ordering::Release);
            self.notify.notify_waiters();
        }
    }

    struct Grant {
        owner: usize,
        token: Uuid,
        request_id: String,
        source: DesktopCaptureSource,
        plan: CapturePlan,
        expires: Instant,
        lease: Instant,
        next_frame: Instant,
        in_flight: bool,
        channel: Option<Arc<CaptureChannel>>,
    }

    impl Drop for Grant {
        fn drop(&mut self) {
            if let Some(channel) = &self.channel {
                channel.request_stop();
            }
        }
    }

    pub(super) struct Frame {
        owner: usize,
        token: Uuid,
        pub(super) request_id: String,
        source: DesktopCaptureSource,
        plan: CapturePlan,
        after: Instant,
        channel: Option<Arc<CaptureChannel>>,
    }

    pub(super) struct BeginResult {
        pub(super) request_id: String,
        pub(super) descriptor: CaptureDescriptor,
    }

    enum GrantSlot {
        Empty,
        Pending(Uuid),
        Active(Grant),
    }

    static GRANT: Mutex<GrantSlot> = Mutex::new(GrantSlot::Empty);
    static INTERACTIVE_CACHE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
    static TOPOLOGY_CACHE: Mutex<Option<(Instant, Option<Arc<Topology>>)>> = Mutex::new(None);

    fn grant() -> MutexGuard<'static, GrantSlot> {
        GRANT.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn invalidate_caches() {
        *INTERACTIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
        *TOPOLOGY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    impl Grant {
        fn active(&self, now: Instant) -> bool {
            now < self.expires && now < self.lease
        }
    }

    impl GrantSlot {
        fn active(&self, now: Instant) -> Option<&Grant> {
            match self {
                Self::Active(grant) if grant.active(now) => Some(grant),
                _ => None,
            }
        }

        fn active_mut(&mut self, now: Instant) -> Option<&mut Grant> {
            match self {
                Self::Active(grant) if grant.active(now) => Some(grant),
                _ => None,
            }
        }
    }

    pub(super) fn host_window(window: &WebviewWindow) -> Result<usize, String> {
        if window.label() != crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW {
            return Err(UNAUTHORIZED.into());
        }
        window
            .hwnd()
            .map(|handle| handle.0 as usize)
            .map_err(|_| UNAVAILABLE.into())
    }

    fn valid_app_window(owner: usize) -> bool {
        let hwnd = owner as HWND;
        let mut pid = 0;
        unsafe {
            !hwnd.is_null()
                && GetWindowThreadProcessId(hwnd, &mut pid) != 0
                && pid == GetCurrentProcessId()
        }
    }

    fn is_named(handle: *mut std::ffi::c_void, expected: &str) -> bool {
        let mut name = [0u16; 32];
        let mut bytes = 0;
        !handle.is_null()
            && unsafe {
                GetUserObjectInformationW(
                    handle,
                    UOI_NAME,
                    name.as_mut_ptr().cast(),
                    size_of::<[u16; 32]>() as u32,
                    &mut bytes,
                ) != 0
            }
            && name
                .iter()
                .copied()
                .take_while(|&unit| unit != 0)
                .eq(expected.encode_utf16())
    }

    pub(super) fn interactive_desktop() -> bool {
        unsafe {
            let mut current_session = 0;
            if ProcessIdToSessionId(GetCurrentProcessId(), &mut current_session) == 0
                || current_session == 0
                || current_session != WTSGetActiveConsoleSessionId()
                || !is_named(GetProcessWindowStation(), "WinSta0")
                || !is_named(GetThreadDesktop(GetCurrentThreadId()), "Default")
            {
                return false;
            }
            // Read the name of the current input desktop without switching to it.
            let input = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
            if input.is_null() {
                return false;
            }
            let active = is_named(input, "Default");
            CloseDesktop(input);
            active
        }
    }

    pub(super) fn interactive_desktop_fast() -> bool {
        let now = Instant::now();
        {
            let cache = INTERACTIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, value)) = *cache {
                if now.saturating_duration_since(at) < CACHE_TTL {
                    return value;
                }
            }
        }
        let value = interactive_desktop();
        *INTERACTIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((now, value));
        value
    }

    struct DpiContext(DPI_AWARENESS_CONTEXT);

    impl DpiContext {
        fn physical_pixels() -> Result<Self, String> {
            let previous =
                unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
            if previous.is_null() {
                return Err(UNAVAILABLE.into());
            }
            Ok(Self(previous))
        }
    }

    impl Drop for DpiContext {
        fn drop(&mut self) {
            unsafe { SetThreadDpiAwarenessContext(self.0) };
        }
    }

    impl DesktopBounds {
        fn from_rect(rect: RECT) -> Option<Self> {
            let width = rect.right.checked_sub(rect.left)?;
            let height = rect.bottom.checked_sub(rect.top)?;
            (width > 0 && height > 0).then_some(Self {
                left: rect.left,
                top: rect.top,
                width,
                height,
            })
        }

        fn right(self) -> i32 {
            self.left + self.width
        }
        fn bottom(self) -> i32 {
            self.top + self.height
        }

        fn contains(self, x: i32, y: i32) -> bool {
            (self.left..self.right()).contains(&x) && (self.top..self.bottom()).contains(&y)
        }

        fn clip_axis(start: i32, end: i32, low: i32, high: i32) -> (f64, f64) {
            let center = f64::from(start) + 0.5;
            let delta = f64::from(end) - f64::from(start);
            if delta == 0.0 {
                return if (low..high).contains(&start) {
                    (0.0, 1.0)
                } else {
                    (1.0, 0.0)
                };
            }
            let (a, b) = (
                (f64::from(low) - center) / delta,
                (f64::from(high) - center) / delta,
            );
            (a.min(b), a.max(b))
        }

        fn segment_interval(self, start: (i32, i32), end: (i32, i32)) -> Option<(f64, f64)> {
            let x = Self::clip_axis(start.0, end.0, self.left, self.right());
            let y = Self::clip_axis(start.1, end.1, self.top, self.bottom());
            let (start, end) = (x.0.max(y.0).max(0.0), x.1.min(y.1).min(1.0));
            (start < end).then_some((start, end))
        }

        fn display(self, id: String) -> CaptureDisplay {
            CaptureDisplay {
                id,
                width: self.width as u32,
                height: self.height as u32,
            }
        }
    }

    impl Topology {
        fn current() -> Option<Self> {
            let count = unsafe { GetSystemMetrics(SM_CMONITORS) } as usize;
            if !(1..=MAX_DISPLAYS).contains(&count) {
                return None;
            }
            let _dpi = DpiContext::physical_pixels().ok()?;
            let mut monitors = Vec::with_capacity(count);
            let enumerated = unsafe {
                EnumDisplayMonitors(
                    null_mut(),
                    std::ptr::null(),
                    Some(enum_monitor),
                    (&mut monitors as *mut Vec<Monitor>) as LPARAM,
                )
            };
            if enumerated == 0 || monitors.len() != count {
                return None;
            }
            Self::from_monitors(monitors)
        }

        fn current_cached() -> Option<Arc<Self>> {
            let now = Instant::now();
            {
                let cache = TOPOLOGY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                if let Some((at, ref topology)) = *cache {
                    if now.saturating_duration_since(at) < CACHE_TTL {
                        return topology.clone();
                    }
                }
            }
            let topology = Self::current().map(Arc::new);
            *TOPOLOGY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) =
                Some((now, topology.clone()));
            topology
        }

        fn from_monitors(mut monitors: Vec<Monitor>) -> Option<Self> {
            monitors.sort_by_key(|monitor| {
                (
                    !monitor.primary,
                    monitor.bounds.left,
                    monitor.bounds.top,
                    monitor.device,
                )
            });
            if monitors.iter().filter(|monitor| monitor.primary).count() != 1 {
                return None;
            }
            let bounds = DesktopBounds::from_rect(RECT {
                left: monitors.iter().map(|monitor| monitor.bounds.left).min()?,
                top: monitors.iter().map(|monitor| monitor.bounds.top).min()?,
                right: monitors
                    .iter()
                    .map(|monitor| monitor.bounds.right())
                    .max()?,
                bottom: monitors
                    .iter()
                    .map(|monitor| monitor.bounds.bottom())
                    .max()?,
            })?;
            Some(Self { bounds, monitors })
        }

        fn select(self: Arc<Self>, token: Uuid, id: &str) -> Option<DesktopCaptureSource> {
            let selected = match id {
                "all" if self.monitors.len() > 1 => None,
                _ => {
                    let number = id.parse::<usize>().ok()?;
                    if number.to_string() != id || !(1..=self.monitors.len()).contains(&number) {
                        return None;
                    }
                    Some(number - 1)
                }
            };
            Some(DesktopCaptureSource {
                token,
                topology: self,
                selected,
            })
        }

        fn displays(&self) -> Vec<CaptureDisplay> {
            let mut displays = self
                .monitors
                .iter()
                .enumerate()
                .map(|(index, monitor)| monitor.bounds.display((index + 1).to_string()))
                .collect::<Vec<_>>();
            if self.monitors.len() > 1 {
                displays.push(self.bounds.display("all".into()));
            }
            displays
        }
    }

    unsafe extern "system" fn enum_monitor(
        handle: HMONITOR,
        _: HDC,
        _: *mut RECT,
        data: LPARAM,
    ) -> i32 {
        let monitors = &mut *(data as *mut Vec<Monitor>);
        if monitors.len() >= MAX_DISPLAYS {
            return 0;
        }
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(handle, &mut info.monitorInfo) == 0 {
            return 0;
        }
        let Some(bounds) = DesktopBounds::from_rect(info.monitorInfo.rcMonitor) else {
            return 0;
        };
        monitors.push(Monitor {
            handle: handle as usize,
            device: info.szDevice,
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            bounds,
        });
        1
    }

    impl DesktopCaptureSource {
        pub(crate) fn bounds(&self) -> DesktopBounds {
            self.selected.map_or(self.topology.bounds, |index| {
                self.topology.monitors[index].bounds
            })
        }

        pub(crate) fn virtual_bounds(&self) -> DesktopBounds {
            self.topology.bounds
        }

        fn monitors(&self) -> &[Monitor] {
            match self.selected {
                Some(index) => &self.topology.monitors[index..=index],
                None => &self.topology.monitors,
            }
        }

        pub(crate) fn contains_point(&self, x: i32, y: i32) -> bool {
            self.monitors()
                .iter()
                .any(|monitor| monitor.bounds.contains(x, y))
        }

        pub(crate) fn contains_monitor(&self, handle: usize) -> bool {
            self.monitors()
                .iter()
                .any(|monitor| monitor.handle == handle)
        }

        pub(crate) fn contains_segment(&self, start: (i32, i32), end: (i32, i32)) -> bool {
            let mut intervals = self
                .monitors()
                .iter()
                .filter_map(|monitor| monitor.bounds.segment_interval(start, end))
                .collect::<Vec<_>>();
            intervals.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut covered: f64 = 0.0;
            for (start, end) in intervals {
                if start > covered {
                    return false;
                }
                covered = covered.max(end);
            }
            covered >= 1.0
        }

        fn is_current_fast(&self) -> bool {
            Topology::current_cached()
                .as_deref()
                .is_some_and(|current| current == self.topology.as_ref())
        }
    }

    pub(super) fn unattended_source(
        owner: usize,
        request_id: &str,
    ) -> Option<DesktopCaptureSource> {
        let source = grant()
            .active(Instant::now())
            .filter(|current| current.owner == owner && current.request_id == request_id)?
            .source
            .clone();
        source.is_current_fast().then_some(source)
    }

    pub(super) fn with_source<T>(
        owner: usize,
        request_id: &str,
        source: &DesktopCaptureSource,
        run: impl FnOnce() -> T,
    ) -> Option<T> {
        let current = grant();
        current.active(Instant::now()).filter(|current| {
            current.owner == owner
                && current.request_id == request_id
                && &current.source == source
        })?;
        source.is_current_fast().then(run)
    }

    fn fit_dimensions(width: u32, height: u32, max_width: u32, max_height: u32) -> (u32, u32) {
        if width <= max_width && height <= max_height {
            return (width, height);
        }
        let (width, height) = (u64::from(width), u64::from(height));
        if width * u64::from(max_height) >= height * u64::from(max_width) {
            (
                max_width,
                (height * u64::from(max_width) / width).max(1) as u32,
            )
        } else {
            (
                (width * u64::from(max_height) / height).max(1) as u32,
                max_height,
            )
        }
    }

    fn display_frame_rate(monitor: &Monitor) -> Option<u32> {
        let mut mode = DEVMODEW::default();
        mode.dmSize = size_of::<DEVMODEW>() as u16;
        if unsafe {
            EnumDisplaySettingsW(monitor.device.as_ptr(), ENUM_CURRENT_SETTINGS, &mut mode)
        } == 0
        {
            return None;
        }
        match mode.dmDisplayFrequency {
            0 | 1 => None,
            rate @ (59 | 143) => Some(rate + 1),
            rate => Some(rate.min(MAX_FRAME_RATE)),
        }
    }

    fn capture_limits(source: &DesktopCaptureSource) -> CaptureLimits {
        CaptureLimits {
            max_fps: source
                .monitors()
                .iter()
                .filter_map(display_frame_rate)
                .min()
                .unwrap_or(MAX_FRAME_RATE),
            max_frame_bytes: MAX_RAW_FRAME_BYTES,
            max_bytes_per_second: MAX_RAW_BYTES_PER_SECOND,
        }
    }

    fn frame_byte_size(size: (u32, u32), encoding: CaptureEncoding) -> u64 {
        let pixels = u64::from(size.0) * u64::from(size.1);
        match encoding {
            CaptureEncoding::Nv12 => pixels * 3 / 2,
            CaptureEncoding::Bgrx | CaptureEncoding::Jpeg => pixels * 4,
        }
    }

    fn capture_plan(
        bounds: DesktopBounds,
        format: CaptureFormat,
        limits: CaptureLimits,
        preferred_encoding: Option<CaptureEncoding>,
    ) -> Result<CapturePlan, String> {
        let (width, height) = (bounds.width as u32, bounds.height as u32);
        let base_size = match format.resolution {
            CaptureResolution::Standard => fit_dimensions(width, height, 1280, 720),
            CaptureResolution::High => fit_dimensions(width, height, 1920, 1080),
            CaptureResolution::Original => (width, height),
        };
        let (size, encoding) = match preferred_encoding {
            None => {
                if format == CaptureFormat::default() {
                    return Ok(CapturePlan {
                        size: base_size,
                        encoding: CaptureEncoding::Jpeg,
                        interval: Duration::from_nanos(1_000_000_000 / u64::from(format.fps)),
                        fast_scaling: false,
                    });
                }
                (base_size, CaptureEncoding::Bgrx)
            }
            Some(CaptureEncoding::Jpeg) => {
                if format != CaptureFormat::default() {
                    return Err(INVALID_FORMAT.into());
                }
                return Ok(CapturePlan {
                    size: base_size,
                    encoding: CaptureEncoding::Jpeg,
                    interval: Duration::from_nanos(1_000_000_000 / u64::from(format.fps)),
                    fast_scaling: false,
                });
            }
            Some(CaptureEncoding::Bgrx) => (base_size, CaptureEncoding::Bgrx),
            Some(CaptureEncoding::Nv12) => {
                let even = (base_size.0 & !1, base_size.1 & !1);
                if even.0 < 2
                    || even.1 < 2
                    || (format.resolution == CaptureResolution::Original
                        && (width % 2 != 0 || height % 2 != 0))
                {
                    (base_size, CaptureEncoding::Bgrx)
                } else {
                    (even, CaptureEncoding::Nv12)
                }
            }
        };
        let bytes = frame_byte_size(size, encoding);
        if !matches!(format.fps, 20 | 30 | 60 | 144)
            || format.fps > limits.max_fps
            || size.0 > MAX_RAW_DIMENSION
            || size.1 > MAX_RAW_DIMENSION
            || bytes > limits.max_frame_bytes
            || bytes * u64::from(format.fps) > limits.max_bytes_per_second
        {
            return Err(INVALID_FORMAT.into());
        }
        Ok(CapturePlan {
            size,
            encoding,
            interval: Duration::from_nanos(1_000_000_000 / u64::from(format.fps)),
            fast_scaling: format.fps >= 60,
        })
    }

    struct PendingBegin(Uuid);

    impl Drop for PendingBegin {
        fn drop(&mut self) {
            let mut slot = grant();
            if matches!(&*slot, GrantSlot::Pending(token) if *token == self.0) {
                *slot = GrantSlot::Empty;
            }
        }
    }

    pub(super) fn begin(
        owner: usize,
        request_id: String,
        display_id: Option<&str>,
        format: CaptureFormat,
        preferred_encoding: Option<CaptureEncoding>,
    ) -> Result<BeginResult, String> {
        invalidate_caches();
        if !valid_app_window(owner)
            || !interactive_desktop()
            || !(crate::commands::remote_assistance::has_standard_input_privileges()
                || crate::remote_assistance_trust::elevated_host_capable())
        {
            return Err(UNAVAILABLE.into());
        }
        let topology = Arc::new(Topology::current().ok_or(UNAVAILABLE)?);
        let selected = display_id.unwrap_or("1");
        let token = Uuid::new_v4();
        let source = topology
            .clone()
            .select(token, selected)
            .ok_or(INVALID_DISPLAY)?;
        let limits = capture_limits(&source);
        let plan = capture_plan(source.bounds(), format, limits, preferred_encoding)?;
        {
            let now = Instant::now();
            let mut current = grant();
            if !matches!(&*current, GrantSlot::Empty) && current.active(now).is_some() {
                return Err(BUSY.into());
            }
            if matches!(&*current, GrantSlot::Pending(_)) {
                return Err(BUSY.into());
            }
            *current = GrantSlot::Pending(token);
        }
        let _pending = PendingBegin(token);
        let channel = CaptureChannel::new(true, plan.interval);
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), &'static str>>(1);
        let worker_channel = channel.clone();
        let worker_source = source.clone();
        std::thread::Builder::new()
            .name("remote-desktop-capture".into())
            .spawn(move || {
                capture_worker(owner, worker_source, plan, worker_channel, init_tx);
            })
            .map_err(|_| {
                channel.request_stop();
                UNAVAILABLE.to_string()
            })?;

        match init_rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                channel.request_stop();
                return Err(error.into());
            }
            Err(_) => {
                channel.request_stop();
                return Err(UNAVAILABLE.into());
            }
        }

        let now = Instant::now();
        let mut current = grant();
        if !matches!(&*current, GrantSlot::Pending(pending) if *pending == token) {
            channel.request_stop();
            return Err(ENDED.into());
        }
        *current = GrantSlot::Active(Grant {
            owner,
            token,
            request_id: request_id.clone(),
            source,
            plan,
            expires: now + SESSION_LIMIT,
            lease: now + LEASE,
            next_frame: now,
            in_flight: false,
            channel: Some(channel),
        });
        Ok(BeginResult {
            request_id,
            descriptor: CaptureDescriptor {
                token: token.to_string(),
                width: plan.size.0,
                height: plan.size.1,
                fps: format.fps,
                format,
                encoding: plan.encoding,
                limits,
                displays: topology.displays(),
                selected: selected.into(),
            },
        })
    }

    pub(super) fn reserve_frame(owner: usize, token: &str) -> Result<Frame, String> {
        let token = Uuid::parse_str(token).map_err(|_| ENDED)?;
        let now = Instant::now();
        let mut state = grant();
        let current = state
            .active_mut(now)
            .filter(|current| current.owner == owner && current.token == token)
            .ok_or(ENDED)?;
        if current.in_flight {
            return Err(BUSY.into());
        }
        current.in_flight = true;
        Ok(Frame {
            owner,
            token,
            request_id: current.request_id.clone(),
            source: current.source.clone(),
            plan: current.plan,
            after: current.next_frame,
            channel: current.channel.clone(),
        })
    }

    pub(super) fn end(owner: usize, token: &str) {
        invalidate_caches();
        if let Ok(token) = Uuid::parse_str(token) {
            let mut state = grant();
            if matches!(&*state, GrantSlot::Active(current) if current.owner == owner && current.token == token)
                || matches!(&*state, GrantSlot::Pending(pending) if *pending == token)
            {
                *state = GrantSlot::Empty;
            }
        }
    }

    pub(super) fn revoke() {
        invalidate_caches();
        *grant() = GrantSlot::Empty;
    }

    impl Frame {
        fn with_current<T>(&self, run: impl FnOnce(&mut Grant) -> T) -> Result<T, String> {
            let mut state = grant();
            let now = Instant::now();
            let current = state
                .active_mut(now)
                .filter(|current| current.owner == self.owner && current.token == self.token)
                .ok_or(ENDED)?;
            Ok(run(current))
        }

        pub(super) fn end(&self) {
            let mut state = grant();
            if matches!(
                &*state,
                GrantSlot::Active(current) if current.owner == self.owner && current.token == self.token
            ) {
                *state = GrantSlot::Empty;
            }
        }

        pub(super) fn complete(&self) -> Result<(), String> {
            self.with_current(|current| current.lease = Instant::now() + LEASE)
        }

        pub(super) async fn capture(
            &self,
            include_cursor: bool,
            frame_limit: Option<u32>,
        ) -> Result<Vec<u8>, String> {
            let interval = self.plan.limited_interval(frame_limit)?;
            let Some(channel) = &self.channel else {
                tokio::time::sleep_until(self.after.min(Instant::now() + interval).into()).await;
                let plan = self.plan;
                self.with_current(|current| current.next_frame = Instant::now() + interval)?;
                let (owner, source) = (self.owner, self.source.clone());
                let result = tauri::async_runtime::spawn_blocking(move || {
                    capture_pixels_fallback(owner, &source, plan, include_cursor)
                })
                .await
                .map_err(|_| UNAVAILABLE)
                .and_then(|result| result);
                if result.is_err() {
                    self.end();
                }
                return result.map_err(String::from);
            };

            channel
                .include_cursor
                .store(include_cursor, Ordering::Relaxed);
            channel
                .interval_ns
                .store(interval.as_nanos() as u32, Ordering::Relaxed);
            loop {
                let notified = channel.notify.notified();
                match channel.take_frame(include_cursor) {
                    Ok(Some(frame)) => return Ok(frame),
                    Ok(None) => {}
                    Err(error) => {
                        self.end();
                        return Err(error.into());
                    }
                }
                self.with_current(|_| ())?;
                let _ = tokio::time::timeout(WORKER_WAIT_STEP, notified).await;
            }
        }
    }

    impl Drop for Frame {
        fn drop(&mut self) {
            let _ = self.with_current(|current| current.in_flight = false);
        }
    }

    fn capture_worker(
        owner: usize,
        source: DesktopCaptureSource,
        plan: CapturePlan,
        channel: Arc<CaptureChannel>,
        init_tx: mpsc::SyncSender<Result<(), &'static str>>,
    ) {
        let _dpi = match DpiContext::physical_pixels() {
            Ok(dpi) => dpi,
            Err(_) => {
                let _ = init_tx.send(Err(UNAVAILABLE));
                return;
            }
        };
        let is_active = || {
            !channel.stop.load(Ordering::Acquire)
                && valid_app_window(owner)
                && interactive_desktop_fast()
                && source.is_current_fast()
        };
        if !is_active() {
            let _ = init_tx.send(Err(ENDED));
            return;
        }

        let mut dxgi = if source.selected.is_some() && plan.encoding != CaptureEncoding::Jpeg {
            dxgi_capture::DxgiEngine::new(&source, plan).ok()
        } else {
            None
        };
        let mut gdi = GdiEngine::new(&source, plan);
        if dxgi.is_none() && gdi.is_none() {
            let _ = init_tx.send(Err(UNAVAILABLE));
            return;
        }

        let initial_cursor = channel.include_cursor.load(Ordering::Relaxed);
        let first = produce_frame(
            &mut dxgi,
            &mut gdi,
            &source,
            plan,
            initial_cursor,
            Duration::from_millis(30),
        );
        match first {
            Ok(Some(bytes)) => {
                channel.push_frame(initial_cursor, bytes);
                let _ = init_tx.send(Ok(()));
            }
            Ok(None) => {
                let _ = init_tx.send(Err(UNAVAILABLE));
                return;
            }
            Err(error) => {
                let _ = init_tx.send(Err(error));
                return;
            }
        }

        let mut pacer = FramePacer::new(Instant::now(), plan.interval);
        while !channel.stop.load(Ordering::Acquire) {
            if !is_active() {
                channel.push_error(ENDED);
                break;
            }
            let now = Instant::now();
            let interval = channel.interval();
            let remaining = pacer.remaining(now, interval);
            if interval > plan.interval && !remaining.is_zero() {
                // Let DXGI accumulate changes until a frame is due. Polling every
                // update would copy full GPU textures even for frames we skip.
                std::thread::sleep(remaining.min(MAX_POLL_WAIT));
                continue;
            }
            if let Some(engine) = dxgi.as_mut() {
                let include_cursor = channel.include_cursor.load(Ordering::Relaxed);
                let wait = remaining
                    .max(engine.idle_wait(now, include_cursor))
                    .min(MAX_POLL_WAIT);
                match engine.poll_frame(wait) {
                    Ok(()) => {}
                    Err(dxgi_capture::DxgiPollError::Lost) => {
                        invalidate_caches();
                        if !is_active() {
                            channel.push_error(ENDED);
                            break;
                        }
                        dxgi = dxgi_capture::DxgiEngine::new(&source, plan).ok();
                        if dxgi.is_none() && gdi.is_none() {
                            gdi = GdiEngine::new(&source, plan);
                        }
                    }
                    Err(dxgi_capture::DxgiPollError::Fatal) => {
                        dxgi = None;
                        if gdi.is_none() {
                            gdi = GdiEngine::new(&source, plan);
                        }
                    }
                }
            } else if !remaining.is_zero() {
                std::thread::sleep(remaining.min(MAX_POLL_WAIT));
            }

            if channel.stop.load(Ordering::Acquire) {
                break;
            }
            let now = Instant::now();
            let include_cursor = channel.include_cursor.load(Ordering::Relaxed);
            if !pacer.remaining(now, channel.interval()).is_zero()
                || dxgi
                    .as_ref()
                    .is_some_and(|engine| !engine.idle_wait(now, include_cursor).is_zero())
            {
                continue;
            }
            pacer.emitted(now);

            match produce_frame(
                &mut dxgi,
                &mut gdi,
                &source,
                plan,
                include_cursor,
                Duration::ZERO,
            ) {
                Ok(Some(bytes)) => channel.push_frame(include_cursor, bytes),
                Ok(None) => {
                    channel.push_error(UNAVAILABLE);
                    break;
                }
                Err(error) => {
                    channel.push_error(error);
                    break;
                }
            }
        }
    }

    fn produce_frame(
        dxgi: &mut Option<dxgi_capture::DxgiEngine>,
        gdi: &mut Option<GdiEngine>,
        source: &DesktopCaptureSource,
        plan: CapturePlan,
        include_cursor: bool,
        initial_wait: Duration,
    ) -> Result<Option<Vec<u8>>, &'static str> {
        if let Some(engine) = dxgi.as_mut() {
            if !engine.has_frame() && !initial_wait.is_zero() {
                if let Err(dxgi_capture::DxgiPollError::Lost) = engine.poll_frame(initial_wait) {
                    *dxgi = None;
                }
            }
            if let Some(engine) = dxgi.as_mut() {
                if engine.has_frame() {
                    match engine.build_output(include_cursor) {
                        Ok(bytes) => return Ok(Some(bytes)),
                        Err(dxgi_capture::DxgiPollError::Lost) => {
                            invalidate_caches();
                            *dxgi = None;
                        }
                        Err(dxgi_capture::DxgiPollError::Fatal) => {
                            *dxgi = None;
                        }
                    }
                } else if let Some(gdi_engine) = gdi.as_mut() {
                    if let Some(bytes) = gdi_engine.capture(source, plan, false) {
                        engine.seed_base_frame(&bytes);
                        return match engine.build_output(include_cursor) {
                            Ok(out) => Ok(Some(out)),
                            Err(_) => {
                                *dxgi = None;
                                Ok(Some(bytes))
                            }
                        };
                    }
                }
            }
        }
        if let Some(gdi_engine) = gdi.as_mut() {
            return Ok(gdi_engine.capture(source, plan, include_cursor));
        }
        Ok(None)
    }

    fn capture_pixels_fallback(
        owner: usize,
        source: &DesktopCaptureSource,
        plan: CapturePlan,
        include_cursor: bool,
    ) -> Result<Vec<u8>, &'static str> {
        let _dpi = DpiContext::physical_pixels().map_err(|_| UNAVAILABLE)?;
        let active = || valid_app_window(owner) && interactive_desktop() && source.is_current_fast();
        if !active() {
            return Err(ENDED);
        }
        let mut engine = GdiEngine::new(source, plan).ok_or(UNAVAILABLE)?;
        let bytes = engine
            .capture(source, plan, include_cursor)
            .ok_or(UNAVAILABLE)?;
        if !active() {
            return Err(ENDED);
        }
        Ok(bytes)
    }

    struct DisplayDc(HDC);
    struct CaptureDc(HDC);
    struct Bitmap(HGDIOBJ);
    struct SelectedBitmap(HDC, HGDIOBJ);

    impl Drop for DisplayDc {
        fn drop(&mut self) {
            unsafe { ReleaseDC(null_mut(), self.0) };
        }
    }

    impl Drop for CaptureDc {
        fn drop(&mut self) {
            unsafe { DeleteDC(self.0) };
        }
    }

    impl Drop for Bitmap {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { DeleteObject(self.0) };
            }
        }
    }

    impl Drop for SelectedBitmap {
        fn drop(&mut self) {
            unsafe { SelectObject(self.0, self.1) };
        }
    }

    struct GdiEngine {
        // Drop order is declaration order: unselect bitmap before deleting bitmap and DC.
        _selected: SelectedBitmap,
        _bitmap: Bitmap,
        target: CaptureDc,
        display: DisplayDc,
        bits: NonNull<u8>,
        width: i32,
        height: i32,
    }

    impl GdiEngine {
        fn new(_source: &DesktopCaptureSource, plan: CapturePlan) -> Option<Self> {
            let (width, height) = (plan.size.0 as i32, plan.size.1 as i32);
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    ..Default::default()
                },
                ..Default::default()
            };
            unsafe {
                let display = DisplayDc(NonNull::new(GetDC(null_mut()))?.as_ptr());
                let target = CaptureDc(NonNull::new(CreateCompatibleDC(display.0))?.as_ptr());
                let mut bits = null_mut();
                let bitmap = Bitmap(
                    NonNull::new(CreateDIBSection(
                        target.0,
                        &info,
                        DIB_RGB_COLORS,
                        &mut bits,
                        null_mut(),
                        0,
                    ))?
                    .as_ptr(),
                );
                let bits = NonNull::new(bits.cast::<u8>())?;
                let previous = SelectObject(target.0, bitmap.0);
                if previous.is_null() || previous as isize == -1 {
                    return None;
                }
                let selected = SelectedBitmap(target.0, previous);
                let stretch_mode = if plan.fast_scaling {
                    COLORONCOLOR
                } else {
                    HALFTONE
                };
                if SetStretchBltMode(target.0, stretch_mode) == 0
                    || (!plan.fast_scaling && SetBrushOrgEx(target.0, 0, 0, null_mut()) == 0)
                {
                    return None;
                }
                Some(Self {
                    display,
                    target,
                    _bitmap: bitmap,
                    _selected: selected,
                    bits,
                    width,
                    height,
                })
            }
        }

        fn capture(
            &mut self,
            source: &DesktopCaptureSource,
            plan: CapturePlan,
            include_cursor: bool,
        ) -> Option<Vec<u8>> {
            let (width_u, height_u) = plan.size;
            let (width_i, height_i) = (self.width, self.height);
            let pixel_count = width_u as usize * height_u as usize;
            unsafe {
                if source.selected.is_none() {
                    // A virtual desktop may contain space that belongs to no display.
                    std::ptr::write_bytes(self.bits.as_ptr(), 0, pixel_count * 4);
                }
                let bounds = source.bounds();
                let scale_x = |x: i32| scale(x - bounds.left, width_i, bounds.width);
                let scale_y = |y: i32| scale(y - bounds.top, height_i, bounds.height);
                for monitor in source.monitors() {
                    let rect = monitor.bounds;
                    let (left, top) = (scale_x(rect.left), scale_y(rect.top));
                    let (width, height) =
                        (scale_x(rect.right()) - left, scale_y(rect.bottom()) - top);
                    if width == 0 || height == 0 {
                        continue;
                    }
                    let copied = if plan.encoding != CaptureEncoding::Jpeg
                        && (width, height) == (rect.width, rect.height)
                    {
                        BitBlt(
                            self.target.0,
                            left,
                            top,
                            width,
                            height,
                            self.display.0,
                            rect.left,
                            rect.top,
                            SRCCOPY | CAPTUREBLT,
                        )
                    } else {
                        StretchBlt(
                            self.target.0,
                            left,
                            top,
                            width,
                            height,
                            self.display.0,
                            rect.left,
                            rect.top,
                            rect.width,
                            rect.height,
                            SRCCOPY | CAPTUREBLT,
                        )
                    };
                    if copied == 0 {
                        return None;
                    }
                }
                if include_cursor {
                    draw_cursor(self.target.0, source, width_i, height_i);
                }
                if GdiFlush() == 0 {
                    return None;
                }
                let bgrx = std::slice::from_raw_parts(self.bits.as_ptr(), pixel_count * 4);
                match plan.encoding {
                    CaptureEncoding::Bgrx => Some(bgrx.to_vec()),
                    CaptureEncoding::Nv12 => Some(bgrx_to_nv12(bgrx, width_u, height_u)),
                    CaptureEncoding::Jpeg => {
                        let mut rgb = Vec::with_capacity(pixel_count * 3);
                        for pixel in bgrx.chunks_exact(4) {
                            rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
                        }
                        let mut jpeg = Vec::new();
                        JpegEncoder::new_with_quality(&mut jpeg, 72)
                            .encode(&rgb, width_u, height_u, ExtendedColorType::Rgb8)
                            .ok()?;
                        Some(jpeg)
                    }
                }
            }
        }
    }

    fn scale(value: i32, target: i32, source: i32) -> i32 {
        (i64::from(value) * i64::from(target) / i64::from(source)) as i32
    }

    /// Converts packed BGRX pixels into BT.709 limited-range NV12 planes.
    fn bgrx_to_nv12(bgrx: &[u8], width: u32, height: u32) -> Vec<u8> {
        let w = width as usize;
        let h = height as usize;
        let y_len = w * h;
        let uv_len = w * (h / 2);
        let mut nv12 = vec![0u8; y_len + uv_len];
        let (y_plane, uv_plane) = nv12.split_at_mut(y_len);
        for row in 0..h {
            let src_row = &bgrx[row * w * 4..(row + 1) * w * 4];
            let dst_row = &mut y_plane[row * w..(row + 1) * w];
            for col in 0..w {
                let px = &src_row[col * 4..col * 4 + 4];
                let (b, g, r) = (i32::from(px[0]), i32::from(px[1]), i32::from(px[2]));
                let y = ((47 * r + 157 * g + 16 * b + 128) >> 8) + 16;
                dst_row[col] = y.clamp(16, 235) as u8;
            }
        }
        for row_pair in 0..(h / 2) {
            let r0 = &bgrx[(row_pair * 2) * w * 4..(row_pair * 2 + 1) * w * 4];
            let r1 = &bgrx[(row_pair * 2 + 1) * w * 4..(row_pair * 2 + 2) * w * 4];
            let uv_row = &mut uv_plane[row_pair * w..(row_pair + 1) * w];
            for col_pair in 0..(w / 2) {
                let i0 = col_pair * 8;
                let mut b_sum = 0i32;
                let mut g_sum = 0i32;
                let mut r_sum = 0i32;
                for src in [r0, r1] {
                    b_sum += i32::from(src[i0]) + i32::from(src[i0 + 4]);
                    g_sum += i32::from(src[i0 + 1]) + i32::from(src[i0 + 5]);
                    r_sum += i32::from(src[i0 + 2]) + i32::from(src[i0 + 6]);
                }
                let r = (r_sum + 2) >> 2;
                let g = (g_sum + 2) >> 2;
                let b = (b_sum + 2) >> 2;
                let u = ((-26 * r - 86 * g + 112 * b + 128) >> 8) + 128;
                let v = ((112 * r - 102 * g - 10 * b + 128) >> 8) + 128;
                uv_row[col_pair * 2] = u.clamp(16, 240) as u8;
                uv_row[col_pair * 2 + 1] = v.clamp(16, 240) as u8;
            }
        }
        nv12
    }

    fn draw_cursor(target: HDC, source: &DesktopCaptureSource, width: i32, height: i32) {
        let bounds = source.bounds();
        let scale_x = |value: i32| scale(value, width, bounds.width);
        let scale_y = |value: i32| scale(value, height, bounds.height);
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        let mut icon = ICONINFO::default();
        unsafe {
            if GetCursorInfo(&mut cursor) == 0
                || cursor.flags & CURSOR_SHOWING == 0
                || !source.contains_point(cursor.ptScreenPos.x, cursor.ptScreenPos.y)
                || GetIconInfo(cursor.hCursor, &mut icon) == 0
            {
                return;
            }
            // GetIconInfo transfers ownership of the bitmaps but not the cursor handle.
            let (color, mask) = (Bitmap(icon.hbmColor), Bitmap(icon.hbmMask));
            let monochrome = color.0.is_null();
            let bitmap = if monochrome { mask.0 } else { color.0 };
            let mut dimensions = BITMAP::default();
            if GetObjectW(
                bitmap,
                size_of::<BITMAP>() as i32,
                (&mut dimensions as *mut BITMAP).cast(),
            ) == 0
            {
                return;
            }
            // Monochrome cursor masks store two planes vertically.
            let cursor_height = if monochrome {
                dimensions.bmHeight / 2
            } else {
                dimensions.bmHeight
            };
            if dimensions.bmWidth <= 0 || cursor_height <= 0 {
                return;
            }
            DrawIconEx(
                target,
                scale_x(
                    cursor.ptScreenPos.x
                        - bounds.left
                        - icon.xHotspot.min(dimensions.bmWidth as u32) as i32,
                ),
                scale_y(
                    cursor.ptScreenPos.y
                        - bounds.top
                        - icon.yHotspot.min(cursor_height as u32) as i32,
                ),
                cursor.hCursor,
                scale_x(dimensions.bmWidth).max(1),
                scale_y(cursor_height).max(1),
                0,
                null_mut(),
                DI_NORMAL,
            );
        }
    }

    mod dxgi_capture {
        use super::{
            bgrx_to_nv12, scale, CaptureEncoding, CapturePlan, DesktopCaptureSource,
            DxgiOutputTiming, Monitor,
        };
        use std::time::{Duration, Instant};
        use windows::core::Interface;
        use windows::Win32::{
            Foundation::{HMODULE, RECT},
            Graphics::{
                Direct3D::{D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1},
                Direct3D11::{
                    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
                    ID3D11VideoContext, ID3D11VideoDevice, ID3D11VideoProcessor,
                    ID3D11VideoProcessorEnumerator, ID3D11VideoProcessorInputView,
                    ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET, D3D11_CPU_ACCESS_READ,
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                    D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
                    D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
                    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, D3D11_VIDEO_PROCESSOR_COLOR_SPACE,
                    D3D11_VIDEO_PROCESSOR_CONTENT_DESC,
                    D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT,
                    D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT,
                    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC,
                    D3D11_VIDEO_PROCESSOR_STREAM, D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
                    D3D11_VPIV_DIMENSION_TEXTURE2D, D3D11_VPOV_DIMENSION_TEXTURE2D,
                },
                Dxgi::{
                    Common::{
                        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_MODE_ROTATION_IDENTITY,
                        DXGI_RATIONAL, DXGI_SAMPLE_DESC,
                    },
                    CreateDXGIFactory1, IDXGIAdapter, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput,
                    IDXGIOutput1, IDXGIOutputDuplication, DXGI_ERROR_ACCESS_LOST,
                    DXGI_ERROR_DEVICE_HUNG, DXGI_ERROR_DEVICE_REMOVED, DXGI_ERROR_DEVICE_RESET,
                    DXGI_ERROR_NOT_FOUND, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
                    DXGI_OUTDUPL_POINTER_SHAPE_INFO, DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR,
                    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR,
                    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME,
                },
            },
        };

        #[derive(Debug)]
        pub(super) enum DxgiPollError {
            Lost,
            Fatal,
        }

        pub(super) fn timeout_millis(timeout: Duration) -> u32 {
            // Only an explicit zero should poll without blocking. MAX means INFINITE.
            timeout
                .as_nanos()
                .div_ceil(1_000_000)
                .min(u128::from(u32::MAX - 1)) as u32
        }

        #[derive(Clone)]
        pub(super) struct CursorShape {
            pub(super) shape_type: i32,
            pub(super) width: u32,
            pub(super) height: u32,
            pub(super) pitch: u32,
            pub(super) bytes: Vec<u8>,
        }

        pub(super) struct CursorOverlay {
            pub(super) visible: bool,
            pub(super) x: i32,
            pub(super) y: i32,
            pub(super) shape: Option<CursorShape>,
        }

        struct FrameGuard<'a>(&'a IDXGIOutputDuplication);

        impl Drop for FrameGuard<'_> {
            fn drop(&mut self) {
                unsafe {
                    let _ = self.0.ReleaseFrame();
                }
            }
        }

        pub(super) struct DxgiEngine {
            context: ID3D11DeviceContext,
            duplication: IDXGIOutputDuplication,
            src_tex: ID3D11Texture2D,
            video_context: ID3D11VideoContext,
            processor: ID3D11VideoProcessor,
            input_view: ID3D11VideoProcessorInputView,
            output_view: ID3D11VideoProcessorOutputView,
            output_tex: ID3D11Texture2D,
            staging_tex: ID3D11Texture2D,
            src_width: u32,
            src_height: u32,
            dst_width: u32,
            dst_height: u32,
            plan_encoding: CaptureEncoding,
            gpu_nv12: bool,
            has_frame: bool,
            dirty: bool,
            timing: DxgiOutputTiming,
            base_frame: Vec<u8>,
            cursor: CursorOverlay,
        }

        fn wide_eq(a: &[u16], b: &[u16]) -> bool {
            let a_iter = a.iter().copied().take_while(|&c| c != 0);
            let b_iter = b.iter().copied().take_while(|&c| c != 0);
            a_iter.eq(b_iter)
        }

        fn find_adapter_and_output(
            monitor: &Monitor,
        ) -> Result<(IDXGIAdapter1, IDXGIOutput), DxgiPollError> {
            let factory: IDXGIFactory1 =
                unsafe { CreateDXGIFactory1() }.map_err(|_| DxgiPollError::Fatal)?;
            let mut adapter_idx = 0u32;
            loop {
                let adapter = match unsafe { factory.EnumAdapters1(adapter_idx) } {
                    Ok(adapter) => adapter,
                    Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                    Err(_) => return Err(DxgiPollError::Fatal),
                };
                let mut output_idx = 0u32;
                loop {
                    let output = match unsafe { adapter.EnumOutputs(output_idx) } {
                        Ok(output) => output,
                        Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                        Err(_) => break,
                    };
                    if let Ok(desc) = unsafe { output.GetDesc() } {
                        let w = desc.DesktopCoordinates.right - desc.DesktopCoordinates.left;
                        let h = desc.DesktopCoordinates.bottom - desc.DesktopCoordinates.top;
                        if desc.AttachedToDesktop.as_bool()
                            && desc.Rotation == DXGI_MODE_ROTATION_IDENTITY
                            && wide_eq(&desc.DeviceName, &monitor.device)
                            && desc.DesktopCoordinates.left == monitor.bounds.left
                            && desc.DesktopCoordinates.top == monitor.bounds.top
                            && w == monitor.bounds.width
                            && h == monitor.bounds.height
                        {
                            return Ok((adapter, output));
                        }
                    }
                    output_idx += 1;
                }
                adapter_idx += 1;
            }
            Err(DxgiPollError::Fatal)
        }

        fn is_lost(hr: windows::core::HRESULT) -> bool {
            hr == DXGI_ERROR_ACCESS_LOST
                || hr == DXGI_ERROR_DEVICE_REMOVED
                || hr == DXGI_ERROR_DEVICE_RESET
                || hr == DXGI_ERROR_DEVICE_HUNG
        }

        impl DxgiEngine {
            pub(super) fn new(
                source: &DesktopCaptureSource,
                plan: CapturePlan,
            ) -> Result<Self, DxgiPollError> {
                let Some(monitor) = source.monitors().first() else {
                    return Err(DxgiPollError::Fatal);
                };
                if source.monitors().len() != 1 {
                    return Err(DxgiPollError::Fatal);
                }
                let (adapter, output) = find_adapter_and_output(monitor)?;
                let base_adapter: IDXGIAdapter = adapter.into();
                let mut device_opt: Option<ID3D11Device> = None;
                let mut context_opt: Option<ID3D11DeviceContext> = None;
                let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
                unsafe {
                    D3D11CreateDevice(
                        &base_adapter,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        HMODULE::default(),
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                        Some(&levels),
                        D3D11_SDK_VERSION,
                        Some(&mut device_opt),
                        None,
                        Some(&mut context_opt),
                    )
                }
                .map_err(|_| DxgiPollError::Fatal)?;
                let device = device_opt.ok_or(DxgiPollError::Fatal)?;
                let context = context_opt.ok_or(DxgiPollError::Fatal)?;

                let output1: IDXGIOutput1 = output.cast().map_err(|_| DxgiPollError::Fatal)?;
                let duplication =
                    unsafe { output1.DuplicateOutput(&device) }.map_err(|e| {
                        if is_lost(e.code()) {
                            DxgiPollError::Lost
                        } else {
                            DxgiPollError::Fatal
                        }
                    })?;

                let dupl_desc = unsafe { duplication.GetDesc() };
                let src_width = dupl_desc.ModeDesc.Width;
                let src_height = dupl_desc.ModeDesc.Height;
                if src_width != monitor.bounds.width as u32
                    || src_height != monitor.bounds.height as u32
                {
                    return Err(DxgiPollError::Fatal);
                }

                let (dst_width, dst_height) = plan.size;
                let video_device: ID3D11VideoDevice =
                    device.cast().map_err(|_| DxgiPollError::Fatal)?;
                let video_context: ID3D11VideoContext =
                    context.cast().map_err(|_| DxgiPollError::Fatal)?;

                let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: DXGI_RATIONAL {
                        Numerator: 60,
                        Denominator: 1,
                    },
                    InputWidth: src_width,
                    InputHeight: src_height,
                    OutputFrameRate: DXGI_RATIONAL {
                        Numerator: 60,
                        Denominator: 1,
                    },
                    OutputWidth: dst_width,
                    OutputHeight: dst_height,
                    Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
                };
                let enumerator: ID3D11VideoProcessorEnumerator = unsafe {
                    video_device.CreateVideoProcessorEnumerator(&content_desc)
                }
                .map_err(|_| DxgiPollError::Fatal)?;

                let in_support = unsafe {
                    enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM)
                }
                .map_err(|_| DxgiPollError::Fatal)?;
                if (in_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT.0 as u32) == 0 {
                    return Err(DxgiPollError::Fatal);
                }

                let want_nv12 = plan.encoding == CaptureEncoding::Nv12;
                let nv12_supported = want_nv12
                    && unsafe { enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_NV12) }
                        .is_ok_and(|flags| {
                            (flags & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32) != 0
                        });
                let gpu_nv12 = nv12_supported;
                let out_dxgi_format = if gpu_nv12 {
                    DXGI_FORMAT_NV12
                } else {
                    DXGI_FORMAT_B8G8R8A8_UNORM
                };
                if !gpu_nv12 {
                    let out_support =
                        unsafe { enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM) }
                            .map_err(|_| DxgiPollError::Fatal)?;
                    if (out_support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32) == 0 {
                        return Err(DxgiPollError::Fatal);
                    }
                }

                let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0) }
                    .map_err(|_| DxgiPollError::Fatal)?;

                let src_desc = D3D11_TEXTURE2D_DESC {
                    Width: src_width,
                    Height: src_height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: 0,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                };
                let mut src_tex_opt = None;
                unsafe { device.CreateTexture2D(&src_desc, None, Some(&mut src_tex_opt)) }
                    .map_err(|_| DxgiPollError::Fatal)?;
                let src_tex = src_tex_opt.ok_or(DxgiPollError::Fatal)?;

                let out_desc = D3D11_TEXTURE2D_DESC {
                    Width: dst_width,
                    Height: dst_height,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: out_dxgi_format,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                };
                let mut output_tex_opt = None;
                unsafe { device.CreateTexture2D(&out_desc, None, Some(&mut output_tex_opt)) }
                    .map_err(|_| DxgiPollError::Fatal)?;
                let output_tex = output_tex_opt.ok_or(DxgiPollError::Fatal)?;

                let staging_desc = D3D11_TEXTURE2D_DESC {
                    Usage: D3D11_USAGE_STAGING,
                    BindFlags: 0,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    ..out_desc
                };
                let mut staging_tex_opt = None;
                unsafe { device.CreateTexture2D(&staging_desc, None, Some(&mut staging_tex_opt)) }
                    .map_err(|_| DxgiPollError::Fatal)?;
                let staging_tex = staging_tex_opt.ok_or(DxgiPollError::Fatal)?;

                let input_view_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    FourCC: 0,
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    Anonymous: Default::default(),
                };
                let mut input_view_opt = None;
                unsafe {
                    video_device.CreateVideoProcessorInputView(
                        &src_tex,
                        &enumerator,
                        &input_view_desc,
                        Some(&mut input_view_opt),
                    )
                }
                .map_err(|_| DxgiPollError::Fatal)?;
                let input_view = input_view_opt.ok_or(DxgiPollError::Fatal)?;

                let output_view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    Anonymous: Default::default(),
                };
                let mut output_view_opt = None;
                unsafe {
                    video_device.CreateVideoProcessorOutputView(
                        &output_tex,
                        &enumerator,
                        &output_view_desc,
                        Some(&mut output_view_opt),
                    )
                }
                .map_err(|_| DxgiPollError::Fatal)?;
                let output_view = output_view_opt.ok_or(DxgiPollError::Fatal)?;

                let src_rect = RECT {
                    left: 0,
                    top: 0,
                    right: src_width as i32,
                    bottom: src_height as i32,
                };
                let dst_rect = RECT {
                    left: 0,
                    top: 0,
                    right: dst_width as i32,
                    bottom: dst_height as i32,
                };
                unsafe {
                    video_context.VideoProcessorSetStreamFrameFormat(
                        &processor,
                        0,
                        D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    );
                    video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
                    video_context.VideoProcessorSetStreamSourceRect(
                        &processor,
                        0,
                        true,
                        Some(&src_rect),
                    );
                    video_context.VideoProcessorSetStreamDestRect(
                        &processor,
                        0,
                        true,
                        Some(&dst_rect),
                    );
                    video_context.VideoProcessorSetOutputTargetRect(
                        &processor,
                        true,
                        Some(&dst_rect),
                    );
                    if gpu_nv12 {
                        let stream_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: 0 };
                        // Output BT.709 (bit 2) limited 16-235 studio range (bit 4..5 = 1).
                        let output_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                            _bitfield: (1 << 2) | (1 << 4),
                        };
                        video_context.VideoProcessorSetStreamColorSpace(&processor, 0, &stream_cs);
                        video_context.VideoProcessorSetOutputColorSpace(&processor, &output_cs);
                    }
                }

                Ok(Self {
                    context,
                    duplication,
                    src_tex,
                    video_context,
                    processor,
                    input_view,
                    output_view,
                    output_tex,
                    staging_tex,
                    src_width,
                    src_height,
                    dst_width,
                    dst_height,
                    plan_encoding: plan.encoding,
                    gpu_nv12,
                    has_frame: false,
                    dirty: false,
                    timing: DxgiOutputTiming::default(),
                    base_frame: Vec::new(),
                    cursor: CursorOverlay {
                        visible: false,
                        x: 0,
                        y: 0,
                        shape: None,
                    },
                })
            }

            pub(super) fn has_frame(&self) -> bool {
                self.has_frame
            }

            pub(super) fn idle_wait(&self, now: Instant, include_cursor: bool) -> Duration {
                self.timing.idle_wait(now, self.dirty, include_cursor)
            }

            pub(super) fn seed_base_frame(&mut self, bytes: &[u8]) {
                self.base_frame = bytes.to_vec();
                self.has_frame = true;
                self.dirty = false;
            }

            #[cfg(test)]
            pub(super) fn force_gpu_blt_for_test(&mut self) {
                self.has_frame = true;
                self.dirty = true;
            }

            pub(super) fn poll_frame(&mut self, timeout: Duration) -> Result<(), DxgiPollError> {
                let timeout_ms = timeout_millis(timeout);
                let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                let mut resource = None;
                let acquire = unsafe {
                    self.duplication
                        .AcquireNextFrame(timeout_ms, &mut frame_info, &mut resource)
                };
                match acquire {
                    Ok(()) => {
                        let _guard = FrameGuard(&self.duplication);
                        if frame_info.LastMouseUpdateTime != 0 {
                            self.timing.cursor_changed = true;
                            self.cursor.visible = frame_info.PointerPosition.Visible.as_bool();
                            self.cursor.x = frame_info.PointerPosition.Position.x;
                            self.cursor.y = frame_info.PointerPosition.Position.y;
                        }
                        if frame_info.PointerShapeBufferSize > 0 {
                            self.timing.cursor_changed = true;
                            let needed = frame_info.PointerShapeBufferSize as usize;
                            let mut buf = vec![0u8; needed];
                            let mut required = 0u32;
                            let mut shape_info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
                            if unsafe {
                                self.duplication.GetFramePointerShape(
                                    frame_info.PointerShapeBufferSize,
                                    buf.as_mut_ptr().cast(),
                                    &mut required,
                                    &mut shape_info,
                                )
                            }
                            .is_ok()
                            {
                                buf.truncate(required as usize);
                                self.cursor.shape = Some(CursorShape {
                                    shape_type: shape_info.Type as i32,
                                    width: shape_info.Width,
                                    height: shape_info.Height,
                                    pitch: shape_info.Pitch,
                                    bytes: buf,
                                });
                            }
                        }
                        if frame_info.AccumulatedFrames > 0 || frame_info.LastPresentTime != 0 {
                            let res = resource.ok_or(DxgiPollError::Fatal)?;
                            let tex: ID3D11Texture2D =
                                res.cast().map_err(|_| DxgiPollError::Fatal)?;
                            unsafe {
                                self.context.CopyResource(&self.src_tex, &tex);
                            }
                            self.has_frame = true;
                            self.dirty = true;
                        }
                        Ok(())
                    }
                    Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => Ok(()),
                    Err(e) if is_lost(e.code()) => Err(DxgiPollError::Lost),
                    Err(_) => Err(DxgiPollError::Fatal),
                }
            }

            pub(super) fn build_output(
                &mut self,
                include_cursor: bool,
            ) -> Result<Vec<u8>, DxgiPollError> {
                if self.dirty {
                    let stream = D3D11_VIDEO_PROCESSOR_STREAM {
                        Enable: true.into(),
                        pInputSurface: std::mem::ManuallyDrop::new(Some(self.input_view.clone())),
                        ..Default::default()
                    };
                    let streams = [stream];
                    let blt_res = unsafe {
                        self.video_context
                            .VideoProcessorBlt(&self.processor, &self.output_view, 0, &streams)
                    };
                    // ManuallyDrop inside D3D11_VIDEO_PROCESSOR_STREAM doesn't drop our clone automatically.
                    let mut streams = streams;
                    unsafe {
                        std::mem::ManuallyDrop::drop(&mut streams[0].pInputSurface);
                    }
                    blt_res.map_err(|_| DxgiPollError::Fatal)?;
                    unsafe {
                        self.context
                            .CopyResource(&self.staging_tex, &self.output_tex);
                    }
                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    unsafe {
                        self.context.Map(
                            &self.staging_tex,
                            0,
                            D3D11_MAP_READ,
                            0,
                            Some(&mut mapped),
                        )
                    }
                    .map_err(|e| {
                        if is_lost(e.code()) {
                            DxgiPollError::Lost
                        } else {
                            DxgiPollError::Fatal
                        }
                    })?;

                    let row_bytes = if self.gpu_nv12 {
                        self.dst_width as usize
                    } else {
                        self.dst_width as usize * 4
                    };
                    let rows = if self.gpu_nv12 {
                        self.dst_height as usize + self.dst_height as usize / 2
                    } else {
                        self.dst_height as usize
                    };
                    let pitch = mapped.RowPitch as usize;
                    if pitch < row_bytes || mapped.pData.is_null() {
                        unsafe {
                            self.context.Unmap(&self.staging_tex, 0);
                        }
                        return Err(DxgiPollError::Fatal);
                    }
                    let total = row_bytes * rows;
                    if self.gpu_nv12 || self.plan_encoding == CaptureEncoding::Bgrx {
                        self.base_frame.resize(total, 0);
                        let src_ptr = mapped.pData.cast::<u8>();
                        for row in 0..rows {
                            unsafe {
                                std::ptr::copy_nonoverlapping(
                                    src_ptr.add(row * pitch),
                                    self.base_frame.as_mut_ptr().add(row * row_bytes),
                                    row_bytes,
                                );
                            }
                        }
                        unsafe {
                            self.context.Unmap(&self.staging_tex, 0);
                        }
                    } else {
                        let mut bgrx = vec![0u8; total];
                        let src_ptr = mapped.pData.cast::<u8>();
                        for row in 0..rows {
                            unsafe {
                                std::ptr::copy_nonoverlapping(
                                    src_ptr.add(row * pitch),
                                    bgrx.as_mut_ptr().add(row * row_bytes),
                                    row_bytes,
                                );
                            }
                        }
                        unsafe {
                            self.context.Unmap(&self.staging_tex, 0);
                        }
                        self.base_frame = bgrx_to_nv12(&bgrx, self.dst_width, self.dst_height);
                    }
                    self.dirty = false;
                }

                let mut output = self.base_frame.clone();
                if include_cursor && self.cursor.visible {
                    if let Some(shape) = &self.cursor.shape {
                        composite_cursor(
                            &mut output,
                            self.plan_encoding,
                            self.dst_width,
                            self.dst_height,
                            self.src_width,
                            self.src_height,
                            &self.cursor,
                            shape,
                        );
                    }
                }
                self.timing.emitted(Instant::now(), include_cursor);
                Ok(output)
            }
        }

        #[allow(clippy::too_many_arguments)]
        pub(super) fn composite_cursor(
            buffer: &mut [u8],
            encoding: CaptureEncoding,
            dst_w: u32,
            dst_h: u32,
            src_w: u32,
            src_h: u32,
            cursor: &CursorOverlay,
            shape: &CursorShape,
        ) {
            if src_w == 0 || src_h == 0 || shape.width == 0 || shape.height == 0 || shape.pitch == 0
            {
                return;
            }
            let shape_h = if shape.shape_type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME.0 {
                shape.height / 2
            } else {
                shape.height
            };
            if shape_h == 0 {
                return;
            }
            let dst_x0 = scale(cursor.x, dst_w as i32, src_w as i32);
            let dst_y0 = scale(cursor.y, dst_h as i32, src_h as i32);
            let scaled_w = scale(shape.width as i32, dst_w as i32, src_w as i32).max(1);
            let scaled_h = scale(shape_h as i32, dst_h as i32, src_h as i32).max(1);

            let x_start = dst_x0.max(0);
            let y_start = dst_y0.max(0);
            let x_end = (dst_x0 + scaled_w).min(dst_w as i32);
            let y_end = (dst_y0 + scaled_h).min(dst_h as i32);
            if x_start >= x_end || y_start >= y_end {
                return;
            }

            let pitch = shape.pitch as usize;
            let mono_xor_base = shape_h as usize * pitch;
            let sample_pixel = |dx: i32, dy: i32, bg: (u8, u8, u8)| -> Option<(u8, u8, u8)> {
                let sx = ((dx - dst_x0) as u32 * shape.width / scaled_w as u32)
                    .min(shape.width - 1) as usize;
                let sy =
                    ((dy - dst_y0) as u32 * shape_h / scaled_h as u32).min(shape_h - 1) as usize;
                if shape.shape_type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR.0 {
                    let off = sy * pitch + sx * 4;
                    let px = shape.bytes.get(off..off + 4)?;
                    let a = px[3];
                    if a == 0 {
                        return None;
                    }
                    let inv = 255 - u16::from(a);
                    let b = ((u16::from(px[0]) * 255 + u16::from(bg.2) * inv) / 255).min(255) as u8;
                    let g = ((u16::from(px[1]) * 255 + u16::from(bg.1) * inv) / 255).min(255) as u8;
                    let r = ((u16::from(px[2]) * 255 + u16::from(bg.0) * inv) / 255).min(255) as u8;
                    Some((r, g, b))
                } else if shape.shape_type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR.0 {
                    let off = sy * pitch + sx * 4;
                    let px = shape.bytes.get(off..off + 4)?;
                    if px[3] == 0xff {
                        Some((bg.0 ^ px[2], bg.1 ^ px[1], bg.2 ^ px[0]))
                    } else {
                        Some((px[2], px[1], px[0]))
                    }
                } else if shape.shape_type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME.0 {
                    let byte_off = sx / 8;
                    let bit = 7 - (sx % 8);
                    let and_bit = (*shape.bytes.get(sy * pitch + byte_off)? >> bit) & 1;
                    let xor_bit =
                        (*shape.bytes.get(mono_xor_base + sy * pitch + byte_off)? >> bit) & 1;
                    match (and_bit, xor_bit) {
                        (1, 0) => None,
                        (0, 0) => Some((0, 0, 0)),
                        (0, 1) => Some((255, 255, 255)),
                        (1, 1) => Some((255 - bg.0, 255 - bg.1, 255 - bg.2)),
                        _ => None,
                    }
                } else {
                    None
                }
            };

            match encoding {
                CaptureEncoding::Bgrx => {
                    let stride = dst_w as usize * 4;
                    for dy in y_start..y_end {
                        for dx in x_start..x_end {
                            let off = dy as usize * stride + dx as usize * 4;
                            if off + 4 > buffer.len() {
                                continue;
                            }
                            let bg = (buffer[off + 2], buffer[off + 1], buffer[off]);
                            if let Some((r, g, b)) = sample_pixel(dx, dy, bg) {
                                buffer[off] = b;
                                buffer[off + 1] = g;
                                buffer[off + 2] = r;
                            }
                        }
                    }
                }
                CaptureEncoding::Nv12 => {
                    let w = dst_w as usize;
                    let h = dst_h as usize;
                    let y_len = w * h;
                    if buffer.len() < y_len + w * (h / 2) {
                        return;
                    }
                    let (y_plane, uv_plane) = buffer.split_at_mut(y_len);
                    for dy in y_start..y_end {
                        let uy = dy as usize / 2;
                        for dx in x_start..x_end {
                            let y_idx = dy as usize * w + dx as usize;
                            let uv_idx = uy * w + (dx as usize & !1);
                            let c = i32::from(y_plane[y_idx]) - 16;
                            let d = i32::from(uv_plane[uv_idx]) - 128;
                            let e = i32::from(uv_plane[uv_idx + 1]) - 128;
                            let bg_r = ((298 * c + 459 * e + 128) >> 8).clamp(0, 255) as u8;
                            let bg_g =
                                ((298 * c - 55 * d - 136 * e + 128) >> 8).clamp(0, 255) as u8;
                            let bg_b = ((298 * c + 541 * d + 128) >> 8).clamp(0, 255) as u8;
                            if let Some((r, g, b)) = sample_pixel(dx, dy, (bg_r, bg_g, bg_b)) {
                                let (r, g, b) = (i32::from(r), i32::from(g), i32::from(b));
                                let ny = ((47 * r + 157 * g + 16 * b + 128) >> 8) + 16;
                                y_plane[y_idx] = ny.clamp(16, 235) as u8;
                                if dx % 2 == 0 && dy % 2 == 0 {
                                    let nu = ((-26 * r - 86 * g + 112 * b + 128) >> 8) + 128;
                                    let nv = ((112 * r - 102 * g - 10 * b + 128) >> 8) + 128;
                                    uv_plane[uv_idx] = nu.clamp(16, 240) as u8;
                                    uv_plane[uv_idx + 1] = nv.clamp(16, 240) as u8;
                                }
                            }
                        }
                    }
                }
                CaptureEncoding::Jpeg => {}
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn monitor(
            handle: usize,
            primary: bool,
            left: i32,
            top: i32,
            width: i32,
            height: i32,
        ) -> Monitor {
            Monitor {
                handle,
                device: [0; 32],
                primary,
                bounds: DesktopBounds {
                    left,
                    top,
                    width,
                    height,
                },
            }
        }

        #[test]
        fn capture_frame_limits_are_bounded_and_do_not_mutate_the_plan() {
            let plan = CapturePlan {
                size: (1920, 1080),
                encoding: CaptureEncoding::Nv12,
                interval: Duration::from_nanos(1_000_000_000 / 60),
                fast_scaling: true,
            };
            for invalid in [0, 61, 144, 145, u32::MAX] {
                assert_eq!(plan.limited_interval(Some(invalid)), Err(INVALID_FORMAT));
            }
            assert_eq!(plan.limited_interval(Some(1)), Ok(Duration::from_secs(1)));
            assert_eq!(
                plan.limited_interval(Some(20)),
                Ok(Duration::from_millis(50))
            );
            assert_eq!(plan.limited_interval(Some(60)), Ok(plan.interval));
            assert_eq!(plan.limited_interval(None), Ok(plan.interval));
            let fast = CapturePlan {
                interval: Duration::from_nanos(1_000_000_000 / 144),
                ..plan
            };
            assert_eq!(fast.limited_interval(Some(144)), Ok(fast.interval));
            assert_eq!(fast.limited_interval(Some(145)), Err(INVALID_FORMAT));
        }

        #[test]
        fn capture_pacer_switches_at_runtime_without_bursts_or_stale_deadlines() {
            let start = Instant::now();
            let full = Duration::from_millis(10);
            let slow = Duration::from_millis(50);
            let mut pacer = FramePacer::new(start, full);
            assert_eq!(pacer.remaining(start, full), full);
            assert_eq!(pacer.remaining(start + full, slow), slow - full);
            assert!(pacer.remaining(start + slow, slow).is_zero());
            pacer.emitted(start + slow);
            let resume = start + slow + full;
            assert!(pacer.remaining(resume, full).is_zero());
            pacer.emitted(resume);
            assert_eq!(pacer.remaining(resume, full), full);
            let after_idle = resume + IDLE_REFRESH;
            assert!(pacer.remaining(after_idle, full).is_zero());
            pacer.emitted(after_idle);
            assert_eq!(pacer.remaining(after_idle, full), full);
        }

        #[test]
        fn idle_dxgi_refresh_yields_to_first_frame_and_desktop_changes() {
            let now = Instant::now();
            let mut timing = DxgiOutputTiming::default();
            assert!(timing.idle_wait(now, false, true).is_zero());
            timing.emitted(now, true);
            let tick = Duration::from_millis(17);
            assert_eq!(
                timing.idle_wait(now + tick, false, true),
                IDLE_REFRESH - tick
            );
            assert!(timing.idle_wait(now + tick, true, true).is_zero());
            timing.emitted(now + tick, true);
            assert_eq!(timing.idle_wait(now + IDLE_REFRESH, false, true), tick);
            assert!(timing
                .idle_wait(now + tick + IDLE_REFRESH, false, true)
                .is_zero());
        }

        #[test]
        fn dxgi_cursor_events_and_fallback_do_not_wait_for_idle_refresh() {
            let now = Instant::now();
            let mut timing = DxgiOutputTiming::default();
            timing.emitted(now, true);
            timing.cursor_changed = true;
            assert!(timing.idle_wait(now, false, true).is_zero());
            timing.emitted(now, true);
            assert_eq!(timing.idle_wait(now, false, true), IDLE_REFRESH);
            assert!(timing.idle_wait(now, false, false).is_zero());
            timing.emitted(now, false);
            timing.cursor_changed = true;
            assert_eq!(timing.idle_wait(now, false, false), IDLE_REFRESH);
            timing.emitted(now + IDLE_REFRESH, false);
            assert!(timing.idle_wait(now + IDLE_REFRESH, false, true).is_zero());
        }

        #[test]
        fn dxgi_positive_timeout_never_spins_or_waits_forever() {
            use dxgi_capture::timeout_millis;
            assert_eq!(timeout_millis(Duration::ZERO), 0);
            assert_eq!(timeout_millis(Duration::from_nanos(1)), 1);
            assert_eq!(timeout_millis(Duration::from_micros(16_666)), 17);
            assert_eq!(timeout_millis(MAX_POLL_WAIT), 20);
            assert_eq!(timeout_millis(Duration::MAX), u32::MAX - 1);
        }

        #[test]
        fn capture_slot_only_yields_latest_matching_frame_while_active() {
            let channel = CaptureChannel::new(true, Duration::from_millis(50));
            channel.push_frame(true, vec![1]);
            channel.push_frame(true, vec![2]);
            assert_eq!(channel.take_frame(true), Ok(Some(vec![2])));
            assert_eq!(channel.take_frame(true), Ok(None));
            channel.push_frame(true, vec![3]);
            assert_eq!(channel.take_frame(false), Ok(None));
            channel.push_frame(false, vec![4]);
            assert_eq!(channel.take_frame(true), Ok(None));
            channel.push_frame(true, vec![5]);
            channel.push_error(UNAVAILABLE);
            assert_eq!(channel.take_frame(true), Err(UNAVAILABLE));
            let channel = CaptureChannel::new(true, Duration::from_millis(50));
            channel.push_frame(true, vec![6]);
            channel.request_stop();
            assert_eq!(channel.take_frame(true), Err(ENDED));
        }

        #[test]
        fn capture_size_fits_the_full_screen_without_upscaling() {
            assert_eq!(fit_dimensions(800, 600, 1280, 720), (800, 600));
            assert_eq!(fit_dimensions(3840, 2160, 1280, 720), (1280, 720));
            assert_eq!(fit_dimensions(1600, 1200, 1280, 720), (960, 720));
            assert_eq!(fit_dimensions(2560, 1080, 1280, 720), (1280, 540));
            assert_eq!(fit_dimensions(1080, 1920, 1280, 720), (405, 720));
        }

        #[test]
        fn advanced_formats_use_raw_frames_with_bounded_resolution_and_rate() {
            let bounds = monitor(1, true, 0, 0, 3840, 2160).bounds;
            let limits = CaptureLimits {
                max_fps: 144,
                max_frame_bytes: MAX_RAW_FRAME_BYTES,
                max_bytes_per_second: MAX_RAW_BYTES_PER_SECOND,
            };
            let format = |resolution, fps| CaptureFormat { resolution, fps };
            let legacy = capture_plan(bounds, CaptureFormat::default(), limits, None).unwrap();
            assert_eq!(legacy.size, (1280, 720));
            assert_eq!(legacy.encoding, CaptureEncoding::Jpeg);
            assert_eq!(legacy.interval, Duration::from_millis(50));
            assert!(!legacy.fast_scaling);

            for (format, size) in [
                (format(CaptureResolution::Original, 20), (3840, 2160)),
                (format(CaptureResolution::High, 60), (1920, 1080)),
                (format(CaptureResolution::Standard, 144), (1280, 720)),
            ] {
                let plan = capture_plan(bounds, format, limits, None).unwrap();
                assert_eq!(plan.size, size);
                assert_eq!(plan.encoding, CaptureEncoding::Bgrx);
                assert_eq!(plan.fast_scaling, format.fps >= 60);
                assert_eq!(
                    plan.interval.as_nanos(),
                    1_000_000_000 / u128::from(format.fps)
                );
            }

            for format in [
                format(CaptureResolution::Standard, 0),
                format(CaptureResolution::Standard, 240),
                format(CaptureResolution::Original, 30),
                format(CaptureResolution::High, 144),
            ] {
                assert_eq!(
                    capture_plan(bounds, format, limits, None).err().as_deref(),
                    Some(INVALID_FORMAT)
                );
            }
            let slower = CaptureLimits {
                max_fps: 60,
                ..limits
            };
            assert!(capture_plan(
                bounds,
                format(CaptureResolution::Standard, 144),
                slower,
                None
            )
            .is_err());
            let large = monitor(1, true, 0, 0, 7680, 4320).bounds;
            assert!(
                capture_plan(large, format(CaptureResolution::Original, 20), limits, None).is_err()
            );
        }

        #[test]
        fn nv12_capture_plan_rounds_even_dimensions_and_expands_framerate_budget() {
            let bounds = monitor(1, true, 0, 0, 3840, 2160).bounds;
            let limits = CaptureLimits {
                max_fps: 144,
                max_frame_bytes: MAX_RAW_FRAME_BYTES,
                max_bytes_per_second: MAX_RAW_BYTES_PER_SECOND,
            };
            let format = |resolution, fps| CaptureFormat { resolution, fps };
            let fhd_144 = capture_plan(
                bounds,
                format(CaptureResolution::High, 144),
                limits,
                Some(CaptureEncoding::Nv12),
            )
            .unwrap();
            assert_eq!(fhd_144.encoding, CaptureEncoding::Nv12);
            assert_eq!(fhd_144.size, (1920, 1080));

            let uhd_60 = capture_plan(
                bounds,
                format(CaptureResolution::Original, 60),
                limits,
                Some(CaptureEncoding::Nv12),
            )
            .unwrap();
            assert_eq!(uhd_60.encoding, CaptureEncoding::Nv12);
            assert_eq!(uhd_60.size, (3840, 2160));

            let portrait = monitor(1, true, 0, 0, 1080, 1920).bounds;
            let portrait_720 = capture_plan(
                portrait,
                format(CaptureResolution::Standard, 60),
                limits,
                Some(CaptureEncoding::Nv12),
            )
            .unwrap();
            assert_eq!(portrait_720.size, (404, 720));
            assert_eq!(portrait_720.encoding, CaptureEncoding::Nv12);

            let odd_original = monitor(1, true, 0, 0, 1921, 1080).bounds;
            let fallback = capture_plan(
                odd_original,
                format(CaptureResolution::Original, 60),
                limits,
                Some(CaptureEncoding::Nv12),
            )
            .unwrap();
            assert_eq!(fallback.encoding, CaptureEncoding::Bgrx);
            assert_eq!(fallback.size, (1921, 1080));
        }

        #[test]
        fn bgrx_to_nv12_and_cursor_overlay_handle_edges_cleanly() {
            let w = 8u32;
            let h = 8u32;
            let mut bgrx = vec![0u8; (w * h * 4) as usize];
            for px in bgrx.chunks_exact_mut(4) {
                px.copy_from_slice(&[32, 64, 128, 255]);
            }
            let mut nv12 = bgrx_to_nv12(&bgrx, w, h);
            assert_eq!(nv12.len(), (w * h * 3 / 2) as usize);
            let before = nv12[0];
            let shape = dxgi_capture::CursorShape {
                shape_type: 2,
                width: 4,
                height: 4,
                pitch: 16,
                bytes: vec![255u8; 4 * 16],
            };
            let overlay = dxgi_capture::CursorOverlay {
                visible: true,
                x: -1,
                y: -1,
                shape: Some(shape.clone()),
            };
            dxgi_capture::composite_cursor(
                &mut nv12,
                CaptureEncoding::Nv12,
                w,
                h,
                w,
                h,
                &overlay,
                &shape,
            );
            assert_ne!(nv12[0], before);
            assert_eq!(nv12[0], 235);
            dxgi_capture::composite_cursor(
                &mut bgrx,
                CaptureEncoding::Bgrx,
                w,
                h,
                w,
                h,
                &overlay,
                &shape,
            );
            assert_eq!(&bgrx[0..3], &[255, 255, 255]);
        }

        #[test]
        fn display_selection_is_primary_first_and_uses_the_complete_physical_layout() {
            let primary = monitor(12, true, 0, 0, 100, 100);
            let left = monitor(14, false, -70, -40, 70, 60);
            let topology =
                Arc::new(Topology::from_monitors(vec![left.clone(), primary.clone()]).unwrap());
            assert_eq!(topology.monitors, [primary.clone(), left.clone()]);
            let displays = topology.displays();
            assert_eq!(
                displays
                    .iter()
                    .map(|display| display.id.as_str())
                    .collect::<Vec<_>>(),
                ["1", "2", "all"]
            );
            assert_eq!((displays[2].width, displays[2].height), (170, 140));

            let token = Uuid::new_v4();
            let primary_capture = topology.clone().select(token, "1").unwrap();
            let left_capture = topology.clone().select(token, "2").unwrap();
            let all = topology.clone().select(token, "all").unwrap();
            assert_eq!(primary_capture.bounds(), primary.bounds);
            assert_eq!(left_capture.bounds(), left.bounds);
            assert_eq!(left_capture.virtual_bounds(), all.bounds());
            assert!(left_capture.contains_point(-70, -40));
            assert!(!left_capture.contains_point(1, 1));
            assert!(!all.contains_point(-1, 99));
            assert!(all.contains_segment((-60, 5), (50, 5)));
            assert!(!all.contains_segment((-20, -30), (20, 90)));
            for id in ["01", "0", "3", "ALL", "-1"] {
                assert!(topology.clone().select(token, id).is_none());
            }
            assert!(Arc::new(Topology::from_monitors(vec![primary]).unwrap())
                .select(token, "all")
                .is_none());
            assert_ne!(all, topology.select(Uuid::new_v4(), "all").unwrap());
        }

        #[test]
        fn wrong_owner_and_revocation_cannot_release_an_in_flight_frame() {
            let now = Instant::now();
            let token = Uuid::new_v4();
            let owner = 1;
            let topology =
                Arc::new(Topology::from_monitors(vec![monitor(1, true, 0, 0, 800, 600)]).unwrap());
            let source = topology.select(token, "1").unwrap();
            *grant() = GrantSlot::Active(Grant {
                owner,
                token,
                request_id: "test-grant".into(),
                source: source.clone(),
                plan: CapturePlan {
                    size: (800, 600),
                    encoding: CaptureEncoding::Jpeg,
                    interval: Duration::from_millis(50),
                    fast_scaling: false,
                },
                expires: now + SESSION_LIMIT,
                lease: now + LEASE,
                next_frame: now,
                in_flight: false,
                channel: None,
            });
            let token = token.to_string();
            assert!(unattended_source(owner, "different-request").is_none());
            assert!(unattended_source(owner + 1, "test-grant").is_none());
            assert_eq!(
                reserve_frame(owner + 1, &token).err().as_deref(),
                Some(ENDED)
            );
            let frame = reserve_frame(owner, &token).expect("active capture");
            assert_eq!(frame.source, source);
            assert_eq!(reserve_frame(owner, &token).err().as_deref(), Some(BUSY));
            end(owner + 1, &token);
            assert!(frame.complete().is_ok());
            revoke();
            assert!(unattended_source(owner, "test-grant").is_none());
            assert_eq!(frame.complete().err().as_deref(), Some(ENDED));
            assert_eq!(reserve_frame(owner, &token).err().as_deref(), Some(ENDED));
        }

        #[test]
        fn live_dxgi_d3d11_nv12_capture_benchmark() {
            if !interactive_desktop() {
                return;
            }
            // Match capture_worker for the entire benchmark. DXGI output bounds
            // must be compared to the topology in the same physical pixel space.
            let _dpi = DpiContext::physical_pixels().expect("physical pixel coordinates");
            let Some(topology) = Topology::current() else {
                return;
            };
            let source = Arc::new(topology)
                .select(Uuid::new_v4(), "1")
                .expect("primary monitor");
            let limits = capture_limits(&source);
            let plan = capture_plan(
                source.bounds(),
                CaptureFormat {
                    resolution: CaptureResolution::High,
                    fps: 60,
                },
                limits,
                Some(CaptureEncoding::Nv12),
            )
            .expect("1080p60 NV12 plan");
            let mut engine = dxgi_capture::DxgiEngine::new(&source, plan)
                .expect("DXGI Desktop Duplication + D3D11 VideoProcessor should initialize");
            let mut samples_ms = Vec::with_capacity(30);
            let mut gpu_blt_ms = Vec::with_capacity(15);
            for i in 0..30 {
                let _ = engine.poll_frame(Duration::from_millis(20));
                if engine.has_frame() {
                    let started = Instant::now();
                    let bytes = engine.build_output(true).expect("build NV12 output");
                    samples_ms.push(started.elapsed().as_secs_f64() * 1000.0);
                    assert_eq!(bytes.len(), (plan.size.0 * plan.size.1 * 3 / 2) as usize);
                } else if i == 0 {
                    if let Some(mut gdi) = GdiEngine::new(&source, plan) {
                        if let Some(seed) = gdi.capture(&source, plan, false) {
                            engine.seed_base_frame(&seed);
                        }
                    }
                }
            }
            for _ in 0..15 {
                engine.force_gpu_blt_for_test();
                let started = Instant::now();
                let bytes = engine.build_output(true).expect("GPU blt NV12 output");
                gpu_blt_ms.push(started.elapsed().as_secs_f64() * 1000.0);
                assert_eq!(bytes.len(), (plan.size.0 * plan.size.1 * 3 / 2) as usize);
            }
            assert!(!samples_ms.is_empty());
            samples_ms.sort_by(f64::total_cmp);
            gpu_blt_ms.sort_by(f64::total_cmp);
            let p50 = samples_ms[samples_ms.len() / 2];
            let p95 = samples_ms[(samples_ms.len() * 95 / 100).min(samples_ms.len() - 1)];
            let gpu_p50 = gpu_blt_ms[gpu_blt_ms.len() / 2];
            let gpu_p95 = gpu_blt_ms[(gpu_blt_ms.len() * 95 / 100).min(gpu_blt_ms.len() - 1)];
            println!(
                "live_dxgi_nv12_benchmark: samples={} size={}x{} p50={p50:.3}ms p95={p95:.3}ms gpu_blt_p50={gpu_p50:.3}ms gpu_blt_p95={gpu_p95:.3}ms",
                samples_ms.len(),
                plan.size.0,
                plan.size.1
            );
            assert!(p95 < 16.0, "expected <16ms frame build, got p95={p95:.3}ms");
            assert!(gpu_p95 < 16.0, "expected <16ms GPU VideoProcessorBlt+readback, got p95={gpu_p95:.3}ms");
        }
    }
}
