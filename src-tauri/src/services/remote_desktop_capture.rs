use crate::services::mobile_companion::MobileCompanionState;
use serde::Serialize;
use tauri::{ipc::Response, State, WebviewWindow};

const UNAVAILABLE: &str = "remoteDesktopCaptureUnavailable";
const UNAUTHORIZED: &str = "remoteDesktopCaptureUnauthorized";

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
    displays: Vec<CaptureDisplay>,
    selected: String,
}

#[tauri::command]
pub(crate) async fn begin_remote_desktop_capture(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    request_id: String,
    display_id: Option<String>,
) -> Result<CaptureDescriptor, String> {
    #[cfg(windows)]
    {
        let owner = windows::host_window(&window)?;
        if !state.remote_assistance_allows_unattended(&request_id).await {
            return Err(UNAUTHORIZED.into());
        }
        let descriptor = windows::begin(owner, request_id.clone(), display_id.as_deref())?;
        if !state.remote_assistance_allows_unattended(&request_id).await {
            windows::end(owner, &descriptor.token);
            return Err(UNAUTHORIZED.into());
        }
        return Ok(descriptor);
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, request_id, display_id, UNAUTHORIZED);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub(crate) async fn remote_desktop_capture_frame(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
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
        let pixels = frame.capture().await?;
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
        let _ = (window, state, token);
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
    use super::{CaptureDescriptor, CaptureDisplay, WebviewWindow, UNAUTHORIZED, UNAVAILABLE};
    use image::{codecs::jpeg::JpegEncoder, ExtendedColorType};
    use std::{
        mem::size_of,
        ptr::{null_mut, NonNull},
        sync::{Arc, Mutex, MutexGuard},
        time::{Duration, Instant},
    };
    use uuid::Uuid;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors,
            GdiFlush, GetDC, GetMonitorInfoW, GetObjectW, ReleaseDC, SelectObject, SetBrushOrgEx,
            SetStretchBltMode, StretchBlt, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            CAPTUREBLT, DIB_RGB_COLORS, HALFTONE, HDC, HGDIOBJ, HMONITOR, MONITORINFOEXW, SRCCOPY,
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

    const FPS: u32 = 10;
    const FRAME_INTERVAL: Duration = Duration::from_millis(1000 / FPS as u64);
    const LEASE: Duration = Duration::from_secs(6);
    const SESSION_LIMIT: Duration = Duration::from_secs(20 * 60);
    const ENDED: &str = "remoteDesktopCaptureEnded";
    const BUSY: &str = "remoteDesktopCaptureBusy";
    const INVALID_DISPLAY: &str = "remoteDesktopCaptureInvalidDisplay";
    const MAX_DISPLAYS: usize = 32;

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

    struct Grant {
        owner: usize,
        token: Uuid,
        request_id: String,
        source: DesktopCaptureSource,
        size: (u32, u32),
        expires: Instant,
        lease: Instant,
        next_frame: Instant,
        in_flight: bool,
    }

    pub(super) struct Frame {
        owner: usize,
        token: Uuid,
        pub(super) request_id: String,
        source: DesktopCaptureSource,
        size: (u32, u32),
        after: Instant,
    }

    static GRANT: Mutex<Option<Grant>> = Mutex::new(None);

    fn grant() -> MutexGuard<'static, Option<Grant>> {
        GRANT.lock().unwrap_or_else(|error| error.into_inner())
    }

    impl Grant {
        fn active(&self, now: Instant) -> bool {
            now < self.expires && now < self.lease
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

        fn is_current(&self) -> bool {
            Topology::current().as_ref() == Some(self.topology.as_ref())
        }
    }

    pub(super) fn unattended_source(
        owner: usize,
        request_id: &str,
    ) -> Option<DesktopCaptureSource> {
        let source = grant()
            .as_ref()
            .filter(|current| {
                current.owner == owner
                    && current.request_id == request_id
                    && current.active(Instant::now())
            })?
            .source
            .clone();
        source.is_current().then_some(source)
    }

    pub(super) fn with_source<T>(
        owner: usize,
        request_id: &str,
        source: &DesktopCaptureSource,
        run: impl FnOnce() -> T,
    ) -> Option<T> {
        let current = grant();
        current.as_ref().filter(|current| {
            current.owner == owner
                && current.request_id == request_id
                && current.active(Instant::now())
                && &current.source == source
        })?;
        source.is_current().then(run)
    }

    fn fit_dimensions(width: u32, height: u32) -> (u32, u32) {
        if width <= 1280 && height <= 720 {
            return (width, height);
        }
        let (width, height) = (u64::from(width), u64::from(height));
        if width * 720 >= height * 1280 {
            (1280, (height * 1280 / width).max(1) as u32)
        } else {
            ((width * 720 / height).max(1) as u32, 720)
        }
    }

    pub(super) fn begin(
        owner: usize,
        request_id: String,
        display_id: Option<&str>,
    ) -> Result<CaptureDescriptor, String> {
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
        let bounds = source.bounds();
        let size = fit_dimensions(bounds.width as u32, bounds.height as u32);
        let now = Instant::now();
        let mut current = grant();
        if current.as_ref().is_some_and(|current| current.active(now)) {
            return Err(BUSY.into());
        }
        *current = Some(Grant {
            owner,
            token,
            request_id,
            source,
            size,
            expires: now + SESSION_LIMIT,
            lease: now + LEASE,
            next_frame: now,
            in_flight: false,
        });
        Ok(CaptureDescriptor {
            token: token.to_string(),
            width: size.0,
            height: size.1,
            fps: FPS,
            displays: topology.displays(),
            selected: selected.into(),
        })
    }

    pub(super) fn reserve_frame(owner: usize, token: &str) -> Result<Frame, String> {
        let token = Uuid::parse_str(token).map_err(|_| ENDED)?;
        let now = Instant::now();
        let mut state = grant();
        let current = state
            .as_mut()
            .filter(|current| {
                current.owner == owner && current.token == token && current.active(now)
            })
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
            size: current.size,
            after: current.next_frame,
        })
    }

    pub(super) fn end(owner: usize, token: &str) {
        if let Ok(token) = Uuid::parse_str(token) {
            let mut state = grant();
            if state
                .as_ref()
                .is_some_and(|current| current.owner == owner && current.token == token)
            {
                *state = None;
            }
        }
    }

    pub(super) fn revoke() {
        *grant() = None;
    }

    impl Frame {
        fn with_current<T>(&self, run: impl FnOnce(&mut Grant) -> T) -> Result<T, String> {
            let mut state = grant();
            let now = Instant::now();
            let current = state
                .as_mut()
                .filter(|current| {
                    current.owner == self.owner
                        && current.token == self.token
                        && current.active(now)
                })
                .ok_or(ENDED)?;
            Ok(run(current))
        }

        pub(super) fn end(&self) {
            let mut state = grant();
            if state
                .as_ref()
                .is_some_and(|current| current.owner == self.owner && current.token == self.token)
            {
                *state = None;
            }
        }

        pub(super) fn complete(&self) -> Result<(), String> {
            self.with_current(|current| current.lease = Instant::now() + LEASE)
        }

        pub(super) async fn capture(&self) -> Result<Vec<u8>, String> {
            tokio::time::sleep_until(self.after.into()).await;
            self.with_current(|current| current.next_frame = Instant::now() + FRAME_INTERVAL)?;
            let (owner, source, size) = (self.owner, self.source.clone(), self.size);
            let result =
                tauri::async_runtime::spawn_blocking(move || capture_jpeg(owner, &source, size))
                    .await
                    .map_err(|_| UNAVAILABLE)
                    .and_then(|result| result);
            if result.is_err() {
                self.end();
            }
            result.map_err(String::from)
        }
    }

    impl Drop for Frame {
        fn drop(&mut self) {
            let _ = self.with_current(|current| current.in_flight = false);
        }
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

    fn capture_jpeg(
        owner: usize,
        source: &DesktopCaptureSource,
        (width, height): (u32, u32),
    ) -> Result<Vec<u8>, &'static str> {
        let _dpi = DpiContext::physical_pixels().map_err(|_| UNAVAILABLE)?;
        let active = || valid_app_window(owner) && interactive_desktop() && source.is_current();
        if !active() {
            return Err(ENDED);
        }
        let rgb = read_display(source, width, height).ok_or(UNAVAILABLE)?;
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 72)
            .encode(&rgb, width, height, ExtendedColorType::Rgb8)
            .map_err(|_| UNAVAILABLE)?;
        if !active() {
            return Err(ENDED);
        }
        Ok(jpeg)
    }

    fn read_display(source: &DesktopCaptureSource, width: u32, height: u32) -> Option<Vec<u8>> {
        let (width_i, height_i) = (width as i32, height as i32);
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width_i,
                biHeight: -height_i,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        // GDI owns this top-down bitmap allocation and provides the pointer to its pixels.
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
            let _selected = SelectedBitmap(target.0, previous);
            if SetStretchBltMode(target.0, HALFTONE) == 0
                || SetBrushOrgEx(target.0, 0, 0, null_mut()) == 0
            {
                return None;
            }
            let pixel_count = width as usize * height as usize;
            // A virtual desktop may contain space that belongs to no display.
            std::ptr::write_bytes(bits.as_ptr(), 0, pixel_count * 4);
            let bounds = source.bounds();
            let scale_x = |x: i32| scale(x - bounds.left, width_i, bounds.width);
            let scale_y = |y: i32| scale(y - bounds.top, height_i, bounds.height);
            for monitor in source.monitors() {
                let rect = monitor.bounds;
                let (left, top) = (scale_x(rect.left), scale_y(rect.top));
                let (width, height) = (scale_x(rect.right()) - left, scale_y(rect.bottom()) - top);
                if width > 0
                    && height > 0
                    && StretchBlt(
                        target.0,
                        left,
                        top,
                        width,
                        height,
                        display.0,
                        rect.left,
                        rect.top,
                        rect.width,
                        rect.height,
                        SRCCOPY | CAPTUREBLT,
                    ) == 0
                {
                    return None;
                }
            }
            draw_cursor(target.0, source, width_i, height_i);
            if GdiFlush() == 0 {
                return None;
            }
            let bgra = std::slice::from_raw_parts(bits.as_ptr(), pixel_count * 4);
            let mut rgb = Vec::with_capacity(pixel_count * 3);
            for pixel in bgra.chunks_exact(4) {
                rgb.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
            }
            Some(rgb)
        }
    }

    fn scale(value: i32, target: i32, source: i32) -> i32 {
        (i64::from(value) * i64::from(target) / i64::from(source)) as i32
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
        fn capture_size_fits_the_full_screen_without_upscaling() {
            assert_eq!(fit_dimensions(800, 600), (800, 600));
            assert_eq!(fit_dimensions(3840, 2160), (1280, 720));
            assert_eq!(fit_dimensions(1600, 1200), (960, 720));
            assert_eq!(fit_dimensions(2560, 1080), (1280, 540));
            assert_eq!(fit_dimensions(1080, 1920), (405, 720));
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
            *grant() = Some(Grant {
                owner,
                token,
                request_id: "test-grant".into(),
                source: source.clone(),
                size: (800, 600),
                expires: now + SESSION_LIMIT,
                lease: now + LEASE,
                next_frame: now,
                in_flight: false,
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
    }
}
