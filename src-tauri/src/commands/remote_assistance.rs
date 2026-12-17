use serde::Deserialize;
use tauri::{State, WebviewWindow};

use crate::services::mobile_companion::MobileCompanionState;

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum AssistanceInput {
    Move {
        x: f64,
        y: f64,
    },
    Click {
        x: f64,
        y: f64,
        button: Button,
    },
    Drag {
        x: f64,
        y: f64,
        #[serde(rename = "toX")]
        to_x: f64,
        #[serde(rename = "toY")]
        to_y: f64,
    },
    Wheel {
        x: f64,
        y: f64,
        steps: i32,
    },
    Key {
        code: String,
        shift: bool,
    },
    Text {
        text: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Left,
    Middle,
    Right,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AssistanceClipboardAction {
    Read,
    Write,
    Paste,
    Copy,
    CopyRead,
    SelectAll,
    Undo,
    Redo,
    #[serde(other)]
    Invalid,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AssistanceTransferAction {
    PickFile,
    SaveFile,
    ReadImage,
    WriteImage,
    Cancel,
    #[serde(other)]
    Invalid,
}

#[derive(serde::Serialize)]
pub struct AssistanceTransferPayload {
    name: String,
    data: String,
}

#[tauri::command]
pub async fn begin_remote_assistance_input(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    request_id: Option<String>,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        if let Some(request_id) = request_id {
            if !state.remote_assistance_allows_unattended(&request_id).await {
                return Err("同账号桌面控制未启用或已经结束。".into());
            }
            let token = windows::begin(window.clone(), Some(request_id.clone())).await?;
            if !state.remote_assistance_allows_unattended(&request_id).await {
                let _ = windows::end(&window, &token);
                return Err("同账号桌面控制已经结束。".into());
            }
            Ok(token)
        } else {
            windows::begin(window, None).await
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, request_id);
        Err("桌面控制目前支持 Windows。".into())
    }
}

#[tauri::command]
pub async fn remote_assistance_input_status(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
) -> Result<bool, String> {
    #[cfg(windows)]
    {
        if let Some(request_id) = windows::unattended_request(&window, &token)? {
            if !state.remote_assistance_allows_unattended(&request_id).await {
                windows::end(&window, &token)?;
                return Ok(false);
            }
        }
        windows::status(&window, &token)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, token);
        Ok(false)
    }
}

#[tauri::command]
pub async fn send_remote_assistance_input(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
    input: AssistanceInput,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        if let Some(request_id) = windows::unattended_request(&window, &token)? {
            if !state.remote_assistance_allows_unattended(&request_id).await {
                windows::end(&window, &token)?;
                return Err("同账号桌面控制已经结束。".into());
            }
        }
        windows::send(&window, &token, input)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, token, input);
        Err("桌面控制目前支持 Windows。".into())
    }
}

#[tauri::command]
pub async fn remote_assistance_clipboard(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
    action: AssistanceClipboardAction,
    text: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        authorize_remote_media(&window, &state, &token).await?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
        let task = tokio::task::spawn_blocking(move || {
            windows::clipboard::transfer(&window, &token, action, text.as_deref(), deadline)
        });
        // A clipboard owner may stall Windows delayed rendering. Stop waiting and
        // discard any later read result without blocking the session's input queue.
        let result = if matches!(
            action,
            AssistanceClipboardAction::Read | AssistanceClipboardAction::CopyRead
        ) {
            tokio::time::timeout_at(deadline.into(), task)
                .await
                .map_err(|_| "unavailable")?
        } else {
            task.await
        };
        result.map_err(|_| "unavailable")?.map_err(String::from)
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, token, action, text);
        Err("unavailable".into())
    }
}

#[cfg(windows)]
pub(crate) async fn authorize_remote_media(
    window: &WebviewWindow,
    state: &MobileCompanionState,
    token: &str,
) -> Result<windows::RemoteMediaGrant, String> {
    if let Some(request_id) = windows::unattended_request(window, token).map_err(|_| "denied")? {
        if !state.remote_assistance_allows_unattended(&request_id).await {
            let _ = windows::end(window, token);
            return Err("denied".into());
        }
    }
    windows::RemoteMediaGrant::new(window, token)
}

#[tauri::command]
pub async fn remote_assistance_transfer(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
    job_id: u32,
    action: AssistanceTransferAction,
    name: Option<String>,
    data: Option<String>,
) -> Result<Option<AssistanceTransferPayload>, String> {
    #[cfg(windows)]
    return windows::transfer::run(window, &state, token, job_id, action, name, data).await;
    #[cfg(not(windows))]
    {
        let _ = (window, state, token, job_id, action, name, data);
        Err("unavailable".into())
    }
}

#[tauri::command]
pub async fn end_remote_assistance_input(
    window: WebviewWindow,
    token: String,
) -> Result<(), String> {
    #[cfg(windows)]
    return windows::end(&window, &token);
    #[cfg(not(windows))]
    {
        let _ = (window, token);
        Ok(())
    }
}

pub(crate) fn revoke_remote_assistance_input() {
    #[cfg(windows)]
    windows::revoke();
}

pub(crate) fn revoke_remote_assistance_window_input(label: &str) {
    #[cfg(windows)]
    windows::revoke_window(label);
    #[cfg(not(windows))]
    let _ = label;
}

#[cfg(windows)]
pub(crate) fn has_standard_input_privileges() -> bool {
    windows::has_standard_privileges()
}

#[cfg(windows)]
pub(crate) fn remote_assistance_input_is_idle() -> bool {
    windows::input_is_idle()
}

#[cfg(windows)]
mod windows {
    pub(super) mod clipboard;
    pub(super) mod transfer;

    use super::{AssistanceInput, Button, WebviewWindow};
    use crate::services::remote_desktop_capture::{
        unattended_capture_source, with_unattended_capture, DesktopBounds, DesktopCaptureSource,
    };
    use std::{
        mem::size_of,
        ptr::null_mut,
        sync::{Mutex, MutexGuard},
        time::{Duration, Instant},
    };
    use tokio::sync::oneshot;
    use uuid::Uuid;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HWND, POINT},
        Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL},
        Security::{GetTokenInformation, TokenElevation, TokenUIAccess, TOKEN_QUERY},
        System::Threading::{GetCurrentProcess, GetCurrentProcessId, OpenProcessToken},
        UI::{
            Input::KeyboardAndMouse::*,
            WindowsAndMessaging::{
                GetAncestor, GetForegroundWindow, GetGUIThreadInfo, GetSystemMetrics,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, MessageBoxW, PeekMessageW,
                WindowFromPhysicalPoint, GA_ROOTOWNER, GUITHREADINFO, IDYES, MB_DEFBUTTON2,
                MB_ICONWARNING, MB_YESNO, MSG, PM_REMOVE, SM_CMONITORS, SM_CXDRAG,
                SM_CXVIRTUALSCREEN, SM_CYDRAG, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
                SM_YVIRTUALSCREEN, WM_HOTKEY,
            },
        },
    };

    const LEASE: Duration = Duration::from_secs(3);
    const SESSION_LIMIT: Duration = Duration::from_secs(20 * 60);
    const MAX_EVENTS_PER_SECOND: u32 = 240;
    const DRAG_POINTS: usize = 9;
    const MAX_TEXT_UNITS: usize = 64;
    const STOP_HOTKEY_ID: i32 = 1;
    const ENDED: &str = "桌面控制授权已结束。";

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum InputWindow {
        Main,
        BackgroundHost,
    }

    impl InputWindow {
        fn from_label(label: &str) -> Option<Self> {
            match label {
                "main" => Some(Self::Main),
                crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW => {
                    Some(Self::BackgroundHost)
                }
                _ => None,
            }
        }

        fn permits(self, unattended: bool) -> bool {
            (self == Self::BackgroundHost) == unattended
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct InputOwner {
        window: InputWindow,
        hwnd: usize,
    }

    /// A media operation may outlive the IPC call that started it. Recheck the
    /// exact lease for each operation without extending its lifetime.
    #[derive(Clone)]
    pub(crate) struct RemoteMediaGrant {
        owner: InputOwner,
        token: String,
    }

    impl RemoteMediaGrant {
        pub(super) fn new(window: &WebviewWindow, token: &str) -> Result<Self, String> {
            let owner = input_owner(window).map_err(|_| "denied")?;
            active(&mut gate(), owner, token).ok_or("denied")?;
            Ok(Self {
                owner,
                token: token.to_owned(),
            })
        }

        pub(crate) fn is_active(&self) -> bool {
            active(&mut gate(), self.owner, &self.token).is_some()
        }
    }

    struct Grant {
        token: Uuid,
        owner: InputOwner,
        screen: Screen,
        unattended_request: Option<String>,
        lease_until: Instant,
        expires_at: Instant,
        rate_since: Instant,
        events: u32,
    }

    impl Grant {
        fn belongs_to(&self, owner: InputOwner, token: Uuid) -> bool {
            self.owner == owner && self.token == token
        }

        fn consume(&mut self, now: Instant, cost: u32) -> bool {
            if now.duration_since(self.rate_since) >= Duration::from_secs(1) {
                self.rate_since = now;
                self.events = 0;
            }
            if cost > MAX_EVENTS_PER_SECOND - self.events {
                return false;
            }
            self.events += cost;
            true
        }

        fn while_captured<T>(&self, run: impl FnOnce() -> T) -> Option<T> {
            if transfer::picker_active() {
                return None;
            }
            if let Some(request_id) = &self.unattended_request {
                let source = self.screen.capture.as_ref()?;
                with_unattended_capture(self.owner.hwnd, request_id, source, run)
            } else {
                Some(run())
            }
        }
    }

    enum Gate {
        Idle,
        Awaiting {
            owner: InputOwner,
            token: Uuid,
            canceled: bool,
        },
        Active(Grant),
    }

    static GATE: Mutex<Gate> = Mutex::new(Gate::Idle);

    fn gate() -> MutexGuard<'static, Gate> {
        GATE.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(super) fn input_is_idle() -> bool {
        matches!(*gate(), Gate::Idle)
    }

    struct PendingApproval(Uuid);

    impl Drop for PendingApproval {
        fn drop(&mut self) {
            let mut state = gate();
            if matches!(&*state, Gate::Awaiting { token, .. } if *token == self.0) {
                *state = Gate::Idle;
            }
        }
    }

    pub(super) fn revoke() {
        revoke_if(|_| true);
    }

    pub(super) fn revoke_window(label: &str) {
        if let Some(window) = InputWindow::from_label(label) {
            revoke_if(|owner| owner.window == window);
        }
    }

    fn revoke_if(owns: impl Fn(InputOwner) -> bool) {
        let mut state = gate();
        match &mut *state {
            Gate::Awaiting {
                owner, canceled, ..
            } if owns(*owner) => *canceled = true,
            Gate::Active(grant) if owns(grant.owner) => *state = Gate::Idle,
            _ => {}
        }
    }

    pub(super) async fn begin(
        window: WebviewWindow,
        unattended_request: Option<String>,
    ) -> Result<String, String> {
        let unattended = unattended_request.is_some();
        let owner = input_owner(&window)?;
        if !owner.window.permits(unattended) {
            return Err(ENDED.into());
        }
        if !unattended {
            let hwnd = owner.hwnd as HWND;
            if !visible(hwnd) || unsafe { GetForegroundWindow() } != hwnd {
                return Err("请在本机打开 LoliCode 窗口并确认桌面控制。".into());
            }
        }
        if !has_standard_privileges()
            && !(unattended && crate::remote_assistance_trust::elevated_host_capable())
        {
            return Err("请以普通权限启动 LoliCode 后再允许桌面控制。".into());
        }
        if unattended && !crate::services::remote_desktop_capture::active_local_desktop() {
            return Err("同账号控制需要 Windows 已登录且桌面已解锁。".into());
        }
        let screen =
            Screen::current(owner, unattended_request.as_deref()).ok_or(if unattended {
                "无法匹配同账号会话正在共享的屏幕。"
            } else {
                "桌面控制需要本机仅启用一块屏幕。"
            })?;
        let token = Uuid::new_v4();
        {
            let mut state = gate();
            if !matches!(*state, Gate::Idle) {
                return Err("已有桌面控制授权或确认窗口。".into());
            }
            *state = Gate::Awaiting {
                owner,
                token,
                canceled: false,
            };
        }
        let _pending = PendingApproval(token);
        if !unattended {
            let (approval_tx, approval_rx) = oneshot::channel();
            window
                .run_on_main_thread(move || {
                    let hwnd = owner.hwnd as HWND;
                    let approved = visible(hwnd)
                        && unsafe { GetForegroundWindow() } == hwnd
                        && confirm_control(hwnd);
                    let _ = approval_tx.send(approved);
                })
                .map_err(|_| "无法打开本机授权窗口。")?;
            if !approval_rx.await.unwrap_or(false) {
                return Err("本机未批准桌面控制。".into());
            }
        }
        let (stop_tx, stop_rx) = oneshot::channel();
        std::thread::Builder::new()
            .name("remote-assistance-stop".into())
            .spawn(move || watch_stop_hotkey(token, stop_tx))
            .map_err(|_| "无法启用本机停止快捷键。")?;
        if !stop_rx.await.unwrap_or(false) {
            return Err("无法注册 Ctrl+Shift+F11，请释放快捷键后重试。".into());
        }
        let mut state = gate();
        if !matches!(&*state, Gate::Awaiting { token: pending, canceled: false, .. } if *pending == token)
            || (!unattended && !visible(owner.hwnd as HWND))
            || (unattended && !crate::services::remote_desktop_capture::active_local_desktop())
            || Screen::current(owner, unattended_request.as_deref()).as_ref() != Some(&screen)
        {
            return Err(ENDED.into());
        }
        let now = Instant::now();
        *state = Gate::Active(Grant {
            token,
            owner,
            screen,
            unattended_request,
            lease_until: now + LEASE,
            expires_at: now + SESSION_LIMIT,
            rate_since: now,
            events: 0,
        });
        Ok(token.to_string())
    }

    fn input_owner(window: &WebviewWindow) -> Result<InputOwner, String> {
        let role = InputWindow::from_label(window.label()).ok_or(ENDED)?;
        let hwnd = window.hwnd().map_err(|_| "无法访问 LoliCode 控制窗口。")?;
        Ok(InputOwner {
            window: role,
            hwnd: hwnd.0 as usize,
        })
    }

    fn visible(hwnd: HWND) -> bool {
        // The control grant requires the desktop app to stay open and out of the tray.
        unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 }
    }

    pub(super) fn has_standard_privileges() -> bool {
        let (mut token, mut returned) = (null_mut(), 0);
        // Refuse anything that would let the injector interact as an elevated or UIAccess app.
        unsafe {
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return false;
            }
            let (mut elevated, mut ui_access) = (0u32, 0u32);
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                (&mut elevated as *mut u32).cast(),
                4,
                &mut returned,
            ) != 0
                && GetTokenInformation(
                    token,
                    TokenUIAccess,
                    (&mut ui_access as *mut u32).cast(),
                    4,
                    &mut returned,
                ) != 0;
            CloseHandle(token);
            ok && elevated == 0 && ui_access == 0
        }
    }

    fn confirm_control(hwnd: HWND) -> bool {
        let title = "允许远程桌面控制？\0".encode_utf16().collect::<Vec<_>>();
        let message = "对方可在共享屏幕上使用键鼠、读取或覆盖本机剪贴板中的文字和图片（可能含密码等敏感信息），也可打开系统声音传输（默认关闭）。\n\n每次收发文件均需你在本机选择文件或保存位置，单个文件最大 32 MiB。请仅允许可信的人协助。\n\n按 Ctrl+Shift+F11 可立即停止控制。授权最多持续 20 分钟。\0"
            .encode_utf16()
            .collect::<Vec<_>>();
        // A local native modal asks even if a renderer requests permission without a click.
        unsafe {
            MessageBoxW(
                hwnd,
                message.as_ptr(),
                title.as_ptr(),
                MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
            ) == IDYES
        }
    }

    fn watch_stop_hotkey(token: Uuid, ready: oneshot::Sender<bool>) {
        // This thread owns the Windows message queue for the duration of the grant.
        let registered = unsafe {
            RegisterHotKey(
                null_mut(),
                STOP_HOTKEY_ID,
                MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT,
                VK_F11.into(),
            ) != 0
        };
        let reported = ready.send(registered).is_ok();
        if !registered {
            return;
        }
        while reported {
            let mut message = MSG::default();
            let stop =
                unsafe { PeekMessageW(&mut message, null_mut(), WM_HOTKEY, WM_HOTKEY, PM_REMOVE) }
                    != 0
                    && message.wParam == STOP_HOTKEY_ID as usize;
            let mut state = gate();
            match &mut *state {
                Gate::Awaiting {
                    token: pending,
                    canceled,
                    ..
                } if *pending == token && !*canceled => {
                    *canceled = stop;
                    if stop {
                        break;
                    }
                }
                Gate::Active(grant) if grant.token == token => {
                    let now = Instant::now();
                    if stop || now >= grant.lease_until || now >= grant.expires_at {
                        let unattended = grant.unattended_request.is_some();
                        *state = Gate::Idle;
                        drop(state);
                        if unattended {
                            crate::services::remote_desktop_capture::revoke();
                        }
                        break;
                    }
                }
                _ => break,
            }
            drop(state);
            std::thread::sleep(Duration::from_millis(12));
        }
        unsafe { UnregisterHotKey(null_mut(), STOP_HOTKEY_ID) };
    }

    fn active<'a>(state: &'a mut Gate, owner: InputOwner, token: &str) -> Option<&'a mut Grant> {
        let Gate::Active(grant) = &*state else {
            return None;
        };
        if !grant.belongs_to(owner, Uuid::parse_str(token).ok()?) {
            return None;
        }
        let now = Instant::now();
        if now >= grant.lease_until
            || now >= grant.expires_at
            || (grant.unattended_request.is_none() && !visible(owner.hwnd as HWND))
            || (grant.unattended_request.is_some()
                && !crate::services::remote_desktop_capture::active_local_desktop_fast())
            || Screen::current(owner, grant.unattended_request.as_deref()).as_ref()
                != Some(&grant.screen)
            || foreground().is_none()
        {
            *state = Gate::Idle;
            return None;
        }
        match state {
            Gate::Active(grant) => Some(grant),
            _ => None,
        }
    }

    pub(super) fn status(window: &WebviewWindow, token: &str) -> Result<bool, String> {
        let owner = input_owner(window)?;
        let mut state = gate();
        let Some(grant) = active(&mut state, owner, token) else {
            return Ok(false);
        };
        grant.lease_until = Instant::now() + LEASE;
        Ok(true)
    }

    pub(super) fn unattended_request(
        window: &WebviewWindow,
        token: &str,
    ) -> Result<Option<String>, String> {
        let owner = input_owner(window)?;
        let Ok(token) = Uuid::parse_str(token) else {
            return Ok(None);
        };
        Ok(match &*gate() {
            Gate::Active(grant) if grant.belongs_to(owner, token) => {
                grant.unattended_request.clone()
            }
            _ => None,
        })
    }

    pub(super) fn end(window: &WebviewWindow, token: &str) -> Result<(), String> {
        let owner = input_owner(window)?;
        let mut state = gate();
        if matches!(&*state, Gate::Active(grant) if Uuid::parse_str(token).is_ok_and(|token| grant.belongs_to(owner, token)))
        {
            *state = Gate::Idle;
        }
        Ok(())
    }

    pub(super) fn send(
        window: &WebviewWindow,
        token: &str,
        input: AssistanceInput,
    ) -> Result<(), String> {
        let owner = input_owner(window)?;
        let mut state = gate();
        let grant = active(&mut state, owner, token).ok_or(ENDED)?;
        // The native picker is local-only. Ignore remote input without ending
        // the grant or interrupting the independent status heartbeat.
        if transfer::picker_active() {
            return Ok(());
        }
        let cost = match &input {
            AssistanceInput::Text { text } => {
                text.encode_utf16().take(MAX_TEXT_UNITS + 1).count() as u32
            }
            AssistanceInput::Drag { .. } => (DRAG_POINTS + 2) as u32,
            _ => 1,
        }
        .max(1);
        if !grant.consume(Instant::now(), cost) || locally_held_input() {
            return Ok(());
        }
        let Some(gui) = foreground() else {
            return Err(ENDED.into());
        };
        let allowed = match &input {
            AssistanceInput::Move { x, y } | AssistanceInput::Click { x, y, .. } => {
                let point = grant.screen.point(*x, *y).ok_or("桌面坐标无效。")?;
                gui.hwndCapture.is_null()
                    && external_owner(unsafe { WindowFromPhysicalPoint(point) }).is_some()
            }
            AssistanceInput::Wheel { x, y, .. } => {
                let point = grant.screen.point(*x, *y).ok_or("桌面坐标无效。")?;
                gui.hwndCapture.is_null()
                    && grant.screen.contains_window(gui.hwndActive)
                    && external_owner(unsafe { WindowFromPhysicalPoint(point) }).is_some()
            }
            AssistanceInput::Drag { .. } => gui.hwndCapture.is_null(),
            AssistanceInput::Key { .. } => accepts_keys(&grant.screen, &gui),
            AssistanceInput::Text { .. } => {
                let active = external_owner(gui.hwndActive);
                grant.screen.contains_window(gui.hwndActive)
                    && grant.screen.contains_window(gui.hwndFocus)
                    && active.is_some()
                    && external_owner(gui.hwndFocus) == active
            }
        };
        if allowed {
            return grant
                .while_captured(|| inject(&grant.screen, input))
                .ok_or(ENDED)?;
        }
        Ok(())
    }

    fn accepts_keys(screen: &Screen, gui: &GUITHREADINFO) -> bool {
        screen.contains_window(gui.hwndActive)
            && external_owner(gui.hwndActive).is_some()
            && (gui.hwndFocus.is_null()
                || (screen.contains_window(gui.hwndFocus)
                    && external_owner(gui.hwndFocus).is_some()))
    }

    fn foreground() -> Option<GUITHREADINFO> {
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let available = unsafe { GetGUIThreadInfo(0, &mut gui) } != 0;
        (available && !gui.hwndActive.is_null()).then_some(gui)
    }

    fn external_owner(hwnd: HWND) -> Option<HWND> {
        // Protect LoliCode's controls and its native dialogs even when they appear in the shared view.
        let (mut owner_pid, mut target_pid) = (0, 0);
        unsafe {
            let owner = GetAncestor(hwnd, GA_ROOTOWNER);
            let local_pid = GetCurrentProcessId();
            (!owner.is_null()
                && GetWindowThreadProcessId(owner, &mut owner_pid) != 0
                && GetWindowThreadProcessId(hwnd, &mut target_pid) != 0
                && owner_pid != local_pid
                && target_pid != local_pid)
                .then_some(owner)
        }
    }

    fn locally_held_input() -> bool {
        [
            VK_SHIFT,
            VK_CONTROL,
            VK_MENU,
            VK_LWIN,
            VK_RWIN,
            VK_LBUTTON,
            VK_RBUTTON,
            VK_MBUTTON,
            VK_XBUTTON1,
            VK_XBUTTON2,
        ]
        .into_iter()
        .any(|key| (unsafe { GetAsyncKeyState(i32::from(key)) }) < 0)
    }

    #[derive(PartialEq, Eq)]
    struct Screen {
        width: i32,
        height: i32,
        capture: Option<DesktopCaptureSource>,
    }

    impl Screen {
        fn current(owner: InputOwner, request_id: Option<&str>) -> Option<Self> {
            if let Some(request_id) = request_id {
                let source = unattended_capture_source(owner.hwnd, request_id)?;
                let DesktopBounds { width, height, .. } = source.bounds();
                let desktop = source.virtual_bounds();
                if desktop.width > 65536 || desktop.height > 65536 {
                    return None;
                }
                return Some(Self {
                    width,
                    height,
                    capture: Some(source),
                });
            }
            // A single primary display has its origin at (0, 0). This avoids matching
            // Chromium's capture metadata to an unrelated physical output.
            unsafe {
                if GetSystemMetrics(SM_CMONITORS) != 1
                    || GetSystemMetrics(SM_XVIRTUALSCREEN) != 0
                    || GetSystemMetrics(SM_YVIRTUALSCREEN) != 0
                {
                    return None;
                }
                let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
                let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
                (width > 0 && height > 0).then_some(Self {
                    width,
                    height,
                    capture: None,
                })
            }
        }

        fn contains_window(&self, hwnd: HWND) -> bool {
            self.capture.as_ref().is_none_or(|source| {
                source.contains_monitor(
                    unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL) } as usize
                )
            })
        }

        fn point(&self, x: f64, y: f64) -> Option<POINT> {
            let mut point =
                ((0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y)).then(|| POINT {
                    x: (x * f64::from(self.width - 1)).round() as i32,
                    y: (y * f64::from(self.height - 1)).round() as i32,
                })?;
            if let Some(source) = &self.capture {
                let bounds = source.bounds();
                point.x += bounds.left;
                point.y += bounds.top;
                if !source.contains_point(point.x, point.y) {
                    return None;
                }
            }
            Some(point)
        }

        fn motion(&self, x: f64, y: f64) -> Result<INPUT, String> {
            let point = self.point(x, y).ok_or("桌面坐标无效。")?;
            Ok(self.motion_to(point, 0))
        }

        fn motion_to(&self, point: POINT, extra: MOUSE_EVENT_FLAGS) -> INPUT {
            if let Some(source) = &self.capture {
                let desktop = source.virtual_bounds();
                return absolute_motion(point, desktop, MOUSEEVENTF_VIRTUALDESK | extra);
            }
            absolute_motion(
                point,
                DesktopBounds {
                    left: 0,
                    top: 0,
                    width: self.width,
                    height: self.height,
                },
                extra,
            )
        }

        fn drag_path(
            &self,
            x: f64,
            y: f64,
            to_x: f64,
            to_y: f64,
        ) -> Result<[POINT; DRAG_POINTS], String> {
            let start = self.point(x, y).ok_or("拖动起点无效。")?;
            let end = self.point(to_x, to_y).ok_or("拖动终点无效。")?;
            let path = std::array::from_fn(|index| {
                let fraction = index as f64 / (DRAG_POINTS - 1) as f64;
                POINT {
                    x: (f64::from(start.x) + f64::from(end.x - start.x) * fraction).round() as i32,
                    y: (f64::from(start.y) + f64::from(end.y - start.y) * fraction).round() as i32,
                }
            });
            if self.capture.as_ref().is_some_and(|source| {
                !source.contains_segment((start.x, start.y), (end.x, end.y))
                    || path
                        .iter()
                        .any(|point| !source.contains_point(point.x, point.y))
            }) {
                return Err("拖动路径跨越未共享的屏幕区域。".into());
            }
            Ok(path)
        }
    }

    fn absolute_motion(point: POINT, desktop: DesktopBounds, flags: MOUSE_EVENT_FLAGS) -> INPUT {
        // Target the center of the selected pixel or the first code that reaches it.
        let absolute = |pixel, size| {
            let start = i64::from(pixel) * 65536;
            let size = i64::from(size);
            ((start + 32768) / size).max((start + size - 1) / size) as i32
        };
        mouse(
            absolute(point.x - desktop.left, desktop.width),
            absolute(point.y - desktop.top, desktop.height),
            0,
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | flags,
        )
    }

    fn drag(screen: &Screen, path: [POINT; DRAG_POINTS]) -> Result<(), String> {
        let start = path[0];
        let end = path[DRAG_POINTS - 1];
        let (min_x, min_y) = unsafe { (GetSystemMetrics(SM_CXDRAG), GetSystemMetrics(SM_CYDRAG)) };
        if (end.x - start.x).abs() <= min_x.max(1) && (end.y - start.y).abs() <= min_y.max(1) {
            return Ok(());
        }
        let Some(owner) = external_owner(unsafe { WindowFromPhysicalPoint(start) }) else {
            return Ok(());
        };
        if !path
            .iter()
            .all(|point| external_owner(unsafe { WindowFromPhysicalPoint(*point) }) == Some(owner))
        {
            return Ok(());
        }
        let (batch, release) = drag_batch(screen, &path);
        // A single bounded mouse-down/move/up batch cannot leave a held button
        // waiting on the peer, network or renderer. No cross-window drops.
        let sent = insert_inputs(&batch);
        if sent == batch.len() {
            return Ok(());
        }
        if sent >= 2 {
            insert_inputs(&[release]);
        }
        Err("Windows 拒绝了该输入。".into())
    }

    fn drag_batch(
        screen: &Screen,
        path: &[POINT; DRAG_POINTS],
    ) -> ([INPUT; DRAG_POINTS + 2], INPUT) {
        let down = mouse(0, 0, 0, MOUSEEVENTF_LEFTDOWN);
        let up = mouse(0, 0, 0, MOUSEEVENTF_LEFTUP);
        let ordered_motion = |point| screen.motion_to(point, MOUSEEVENTF_MOVE_NOCOALESCE);
        let batch = std::array::from_fn(|index| match index {
            0 => ordered_motion(path[0]),
            1 => down,
            index if index == DRAG_POINTS + 1 => up,
            index => ordered_motion(path[index - 1]),
        });
        (batch, up)
    }

    fn mouse(dx: i32, dy: i32, data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: data,
                    dwFlags: flags,
                    ..Default::default()
                },
            },
        }
    }

    fn key(vk: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    dwFlags: flags,
                    ..Default::default()
                },
            },
        }
    }

    fn text_units(text: &str) -> Result<Vec<u16>, String> {
        let units = text
            .encode_utf16()
            .take(MAX_TEXT_UNITS + 1)
            .collect::<Vec<_>>();
        if !(1..=MAX_TEXT_UNITS).contains(&units.len())
            || text.chars().any(|character| {
                character.is_control() || matches!(character, '\u{2028}' | '\u{2029}')
            })
        {
            return Err("桌面文本必须是 1 到 64 个 UTF-16 单元，且不能含控制符或换行。".into());
        }
        Ok(units)
    }

    fn unicode_key(unit: u16, released: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE | if released { KEYEVENTF_KEYUP } else { 0 },
                    ..Default::default()
                },
            },
        }
    }

    fn inject_text(text: &str) -> Result<(), String> {
        let batch = text_units(text)?
            .into_iter()
            .flat_map(|unit| [unicode_key(unit, false), unicode_key(unit, true)])
            .collect::<Vec<_>>();
        let sent = insert_inputs(&batch);
        if sent == batch.len() {
            return Ok(());
        }
        if sent % 2 != 0 && sent < batch.len() {
            // Only release the final key whose down event reached the input stream.
            insert_inputs(&batch[sent..sent + 1]);
        }
        Err("Windows 拒绝了该输入。".into())
    }

    fn allowed_key(code: &str) -> Option<(VIRTUAL_KEY, KEYBD_EVENT_FLAGS)> {
        let vk = match code.as_bytes() {
            [b'K', b'e', b'y', value @ b'A'..=b'Z'] => u16::from(*value),
            [b'D', b'i', b'g', b'i', b't', value @ b'0'..=b'9'] => u16::from(*value),
            [b'N', b'u', b'm', b'p', b'a', b'd', value @ b'0'..=b'9'] => {
                VK_NUMPAD0 + u16::from(*value - b'0')
            }
            _ => match code {
                "ArrowUp" => VK_UP,
                "ArrowDown" => VK_DOWN,
                "ArrowLeft" => VK_LEFT,
                "ArrowRight" => VK_RIGHT,
                "Home" => VK_HOME,
                "End" => VK_END,
                "PageUp" => VK_PRIOR,
                "PageDown" => VK_NEXT,
                "Delete" => VK_DELETE,
                "Backspace" => VK_BACK,
                "Enter" => VK_RETURN,
                "Tab" => VK_TAB,
                "Escape" => VK_ESCAPE,
                "Space" => VK_SPACE,
                "Minus" => VK_OEM_MINUS,
                "Equal" => VK_OEM_PLUS,
                "BracketLeft" => VK_OEM_4,
                "BracketRight" => VK_OEM_6,
                "Backslash" => VK_OEM_5,
                "Semicolon" => VK_OEM_1,
                "Quote" => VK_OEM_7,
                "Comma" => VK_OEM_COMMA,
                "Period" => VK_OEM_PERIOD,
                "Slash" => VK_OEM_2,
                "Backquote" => VK_OEM_3,
                _ => return None,
            },
        };
        let flags = match vk {
            VK_UP | VK_DOWN | VK_LEFT | VK_RIGHT | VK_HOME | VK_END | VK_PRIOR | VK_NEXT
            | VK_DELETE => KEYEVENTF_EXTENDEDKEY,
            _ => 0,
        };
        Some((vk, flags))
    }

    fn inject(screen: &Screen, input: AssistanceInput) -> Result<(), String> {
        match input {
            AssistanceInput::Move { x, y } => send_batch(&[screen.motion(x, y)?], &[]),
            AssistanceInput::Click { x, y, button } => {
                let (down, up) = match button {
                    Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
                    Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                    Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                };
                let release = mouse(0, 0, 0, up);
                send_batch(
                    &[screen.motion(x, y)?, mouse(0, 0, 0, down), release],
                    &[release],
                )
            }
            AssistanceInput::Wheel { steps: 0, .. } => Ok(()),
            AssistanceInput::Wheel { x, y, steps } if (-3..=3).contains(&steps) => {
                let wheel_data = (steps * 120) as u32;
                send_batch(
                    &[
                        screen.motion(x, y)?,
                        mouse(0, 0, wheel_data, MOUSEEVENTF_WHEEL),
                    ],
                    &[],
                )
            }
            AssistanceInput::Wheel { .. } => Err("滚轮步长无效。".into()),
            AssistanceInput::Drag { x, y, to_x, to_y } => {
                drag(screen, screen.drag_path(x, y, to_x, to_y)?)
            }
            AssistanceInput::Text { text } => inject_text(&text),
            AssistanceInput::Key { code, shift } => {
                let (vk, flags) = allowed_key(&code).ok_or("此按键不可远程发送。")?;
                let (down, up) = (key(vk, flags), key(vk, flags | KEYEVENTF_KEYUP));
                if shift {
                    let shift_up = key(VK_LSHIFT, KEYEVENTF_KEYUP);
                    send_batch(&[key(VK_LSHIFT, 0), down, up, shift_up], &[up, shift_up])
                } else {
                    send_batch(&[down, up], &[up])
                }
            }
        }
    }

    fn send_batch(batch: &[INPUT], releases: &[INPUT]) -> Result<(), String> {
        // Paired transitions stay together in the native input queue. UIPI remains in force.
        let sent = insert_inputs(batch);
        if sent == batch.len() {
            return Ok(());
        }
        if sent != 0 && !releases.is_empty() {
            insert_inputs(releases);
        }
        Err("Windows 拒绝了该输入。".into())
    }

    fn insert_inputs(batch: &[INPUT]) -> usize {
        (unsafe {
            SendInput(
                batch.len() as u32,
                batch.as_ptr(),
                size_of::<INPUT>() as i32,
            )
        }) as usize
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn input_mode_and_token_are_scoped_to_the_native_window() {
            let main = InputWindow::from_label("main").unwrap();
            let host = InputWindow::from_label(
                crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW,
            )
            .unwrap();
            assert!(InputWindow::from_label("unknown").is_none());
            assert!(main.permits(false));
            assert!(!main.permits(true));
            assert!(!host.permits(false));
            assert!(host.permits(true));

            let now = Instant::now();
            let owner = InputOwner {
                window: host,
                hwnd: 42,
            };
            let token = Uuid::new_v4();
            let mut grant = Grant {
                token,
                owner,
                screen: Screen {
                    width: 1920,
                    height: 1080,
                    capture: None,
                },
                unattended_request: Some(Uuid::new_v4().to_string()),
                lease_until: now + LEASE,
                expires_at: now + SESSION_LIMIT,
                rate_since: now,
                events: 0,
            };
            assert!(grant.belongs_to(owner, token));
            assert!(!grant.belongs_to(
                InputOwner {
                    window: main,
                    ..owner
                },
                token
            ));
            assert!(!grant.belongs_to(InputOwner { hwnd: 43, ..owner }, token));
            assert!(!grant.belongs_to(owner, Uuid::new_v4()));
            assert!(grant.while_captured(|| ()).is_none());
            assert!(grant.consume(now, MAX_EVENTS_PER_SECOND));
            assert!(!grant.consume(now, 1));
            assert!(grant.consume(now + Duration::from_secs(1), 1));
            assert_eq!(grant.events, 1);
        }

        #[test]
        fn validates_coordinates_at_physical_pixel_edges() {
            let screen = Screen {
                width: 1920,
                height: 1080,
                capture: None,
            };
            assert_eq!(screen.point(0.0, 0.0).unwrap().x, 0);
            assert_eq!(screen.point(1.0, 1.0).unwrap().y, 1079);
            assert!(screen.point(-0.01, 0.0).is_none());
            assert!(screen.point(0.5, f64::NAN).is_none());
            let first = unsafe { screen.motion(0.0, 0.0).unwrap().Anonymous.mi };
            let last = unsafe { screen.motion(1.0, 1.0).unwrap().Anonymous.mi };
            assert_eq!(first.dx * 1920 / 65536, 0);
            assert_eq!(last.dx * 1920 / 65536, 1919);
            assert_eq!(last.dy * 1080 / 65536, 1079);
            assert_eq!(last.dwFlags & MOUSEEVENTF_VIRTUALDESK, 0);
        }

        #[test]
        fn virtual_motion_offsets_negative_coordinates_and_preserves_the_pixel() {
            let desktop = DesktopBounds {
                left: -1920,
                top: -1080,
                width: 60000,
                height: 3240,
            };
            let point = POINT { x: -1919, y: 0 };
            let motion = unsafe {
                absolute_motion(point, desktop, MOUSEEVENTF_VIRTUALDESK)
                    .Anonymous
                    .mi
            };
            assert_eq!(
                motion.dwFlags & MOUSEEVENTF_VIRTUALDESK,
                MOUSEEVENTF_VIRTUALDESK
            );
            let decode = |code, size| (i64::from(code) * i64::from(size) / 65536) as i32;
            assert_eq!(decode(motion.dx, desktop.width) + desktop.left, point.x);
            assert_eq!(decode(motion.dy, desktop.height) + desktop.top, point.y);
        }

        #[test]
        fn excludes_modifiers_and_the_stop_shortcut() {
            assert_eq!(allowed_key("KeyA"), Some((0x41, 0)));
            assert_eq!(
                allowed_key("ArrowLeft"),
                Some((VK_LEFT, KEYEVENTF_EXTENDEDKEY))
            );
            for code in [
                "F11",
                "F12",
                "MetaLeft",
                "ControlRight",
                "AltLeft",
                "ShiftRight",
            ] {
                assert!(allowed_key(code).is_none());
            }
        }

        #[test]
        fn drag_uses_one_ordered_left_button_batch_between_validated_points() {
            let screen = Screen {
                width: 1920,
                height: 1080,
                capture: None,
            };
            let path = screen.drag_path(0.0, 0.0, 1.0, 1.0).unwrap();
            assert_eq!((path[0].x, path[0].y), (0, 0));
            assert_eq!(
                (path[DRAG_POINTS - 1].x, path[DRAG_POINTS - 1].y),
                (1919, 1079)
            );
            assert!(screen.drag_path(0.0, 0.0, 1.01, 1.0).is_err());
            assert!(screen.drag_path(0.0, f64::NAN, 1.0, 1.0).is_err());

            let (batch, release) = drag_batch(&screen, &path);
            let flags = batch.map(|entry| unsafe { entry.Anonymous.mi.dwFlags });
            assert_eq!(flags[1], MOUSEEVENTF_LEFTDOWN);
            assert_eq!(flags[DRAG_POINTS + 1], MOUSEEVENTF_LEFTUP);
            assert_eq!(unsafe { release.Anonymous.mi.dwFlags }, MOUSEEVENTF_LEFTUP);
            for index in std::iter::once(0).chain(2..=DRAG_POINTS) {
                assert_ne!(flags[index] & MOUSEEVENTF_MOVE_NOCOALESCE, 0);
            }
            let wire = serde_json::json!({
                "type": "drag", "x": 0.1, "y": 0.2, "toX": 0.4, "toY": 0.5
            });
            let AssistanceInput::Drag { to_x, to_y, .. } = serde_json::from_value(wire).unwrap()
            else {
                panic!("expected drag message");
            };
            assert_eq!((to_x, to_y), (0.4, 0.5));
        }

        #[test]
        fn text_preserves_printable_utf16_and_rejects_control_codes_and_overflow() {
            assert_eq!(
                text_units(" 中文🙂 ").unwrap(),
                [0x20, 0x4e2d, 0x6587, 0xd83d, 0xde42, 0x20]
            );
            assert_eq!(text_units(&"🙂".repeat(32)).unwrap().len(), MAX_TEXT_UNITS);
            assert!(text_units(&"🙂".repeat(33)).is_err());
            for blocked in [
                "", "a\n", "\u{0000}", "\u{001f}", "\u{007f}", "\u{009f}", "\u{2028}", "\u{2029}",
            ] {
                assert!(text_units(blocked).is_err());
            }
            assert!(
                serde_json::from_str::<AssistanceInput>(r#"{"type":"text","text":"\uD800"}"#)
                    .is_err()
            );
            let down = unsafe { unicode_key(0x4e2d, false).Anonymous.ki };
            let up = unsafe { unicode_key(0x4e2d, true).Anonymous.ki };
            assert_eq!(
                (down.wVk, down.wScan, down.dwFlags),
                (0, 0x4e2d, KEYEVENTF_UNICODE)
            );
            assert_eq!(up.dwFlags, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
        }
    }
}
