use crate::services::mobile_companion::{
    remote_assistance::{
        RemoteAssistanceIncoming, RemoteAssistancePresence, RemoteAssistanceRequest,
        RemoteAssistanceUnattendedSetting,
    },
    MobileCompanionState,
};
use tauri::{AppHandle, State, WebviewWindow};

const UNAVAILABLE: &str = "remoteAssistanceAccountUnavailable";

fn local(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(UNAVAILABLE.into())
    }
}

fn is_background_host(label: &str) -> bool {
    #[cfg(windows)]
    return label == crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW;
    #[cfg(not(windows))]
    {
        let _ = label;
        false
    }
}

fn local_or_host(window: &WebviewWindow) -> Result<(), String> {
    if is_background_host(window.label()) {
        Ok(())
    } else {
        local(window)
    }
}

fn background_host(window: &WebviewWindow) -> Result<(), String> {
    if is_background_host(window.label()) {
        Ok(())
    } else {
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub async fn remote_assistance_account_presence(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
) -> Result<RemoteAssistancePresence, String> {
    local(&window)?;
    state.remote_assistance_presence(&app).await
}

#[tauri::command]
pub async fn remote_assistance_account_incoming(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
) -> Result<Vec<RemoteAssistanceIncoming>, String> {
    local_or_host(&window)?;
    Ok(state.remote_assistance_incoming().await)
}

#[tauri::command]
pub async fn remote_assistance_account_offline(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
) -> Result<(), String> {
    local(&window)?;
    state.remote_assistance_offline().await
}

#[tauri::command]
pub async fn remote_assistance_account_request(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    host_device_id: String,
) -> Result<RemoteAssistanceRequest, String> {
    local(&window)?;
    state.remote_assistance_request(&app, &host_device_id).await
}

#[tauri::command]
pub async fn remote_assistance_account_decide(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    request_id: String,
    accept: bool,
) -> Result<RemoteAssistanceRequest, String> {
    local(&window)?;
    state
        .remote_assistance_decide(&app, &request_id, accept)
        .await
}

#[tauri::command]
pub async fn remote_assistance_account_finish(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    request_id: String,
) -> Result<(), String> {
    local_or_host(&window)?;
    state
        .remote_assistance_finish(&app, &request_id, is_background_host(window.label()))
        .await
}

#[tauri::command]
pub async fn remote_assistance_account_unattended(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
) -> Result<RemoteAssistanceUnattendedSetting, String> {
    local_or_host(&window)?;
    Ok(state.remote_assistance_unattended_setting().await)
}

#[tauri::command]
pub async fn remote_assistance_account_set_unattended(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    enabled: bool,
) -> Result<RemoteAssistanceUnattendedSetting, String> {
    local(&window)?;
    state.set_remote_assistance_unattended(&app, enabled).await
}

#[tauri::command]
pub async fn remote_assistance_account_set_account_login(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    enabled: bool,
) -> Result<RemoteAssistanceUnattendedSetting, String> {
    local(&window)?;
    #[cfg(windows)]
    return state.set_remote_assistance_account_login(&app, enabled, move |account_id| {
        confirm_local_assistance(
            window,
            format!("允许通过设备登录验证的同账号设备直接控制这台电脑。只在此 Windows 用户已登录并解锁时允许查看屏幕、使用键鼠、读取或覆盖剪贴板文字和图片，以及开启系统声音传输（默认关闭）。连接时无需再次确认。\n\n每次收发文件均需在本机选择文件或保存位置，单个文件最大 32 MiB。\n\nLoliCode 账号 ID：{account_id}\n\n可在远程桌面设置中关闭，或按 Ctrl+Shift+F11 结束当前控制。"),
            false,
        )
    }).await;
    #[cfg(not(windows))]
    {
        let _ = (app, state, enabled);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub async fn remote_assistance_account_accept_unattended(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    request_id: String,
) -> Result<RemoteAssistanceRequest, String> {
    background_host(&window)?;
    state
        .remote_assistance_accept_unattended(&app, &request_id)
        .await
}

#[tauri::command]
pub async fn remote_assistance_account_reject_unattended(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    request_id: String,
) -> Result<(), String> {
    background_host(&window)?;
    state
        .remote_assistance_reject_unattended(&app, &request_id)
        .await
}

#[tauri::command]
pub async fn remote_assistance_account_authorize_elevated_device(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    device_id: String,
) -> Result<RemoteAssistanceUnattendedSetting, String> {
    local(&window)?;
    #[cfg(windows)]
    {
        let confirmed_id = device_id.clone();
        return state
            .remote_assistance_authorize_elevated_device(
                &app,
                &device_id,
                move |device_name, fingerprint| {
                    confirm_elevated_device(window, confirmed_id, device_name, fingerprint)
                },
            )
            .await;
    }
    #[cfg(not(windows))]
    {
        let _ = (app, state, device_id);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub async fn remote_assistance_account_revoke_elevated_device(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, MobileCompanionState>,
    device_id: Option<String>,
) -> Result<RemoteAssistanceUnattendedSetting, String> {
    local(&window)?;
    #[cfg(windows)]
    return state
        .remote_assistance_revoke_elevated_device(&app, device_id.as_deref())
        .await;
    #[cfg(not(windows))]
    {
        let _ = (app, state, device_id);
        Err(UNAVAILABLE.into())
    }
}

#[cfg(windows)]
async fn confirm_elevated_device(
    main: WebviewWindow,
    device_id: String,
    device_name: String,
    fingerprint: String,
) -> bool {
    let name = device_name.chars().filter(|c| !c.is_control() && !matches!(*c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')).collect::<String>();
    let prompt = format!(
        "仅在这台 Windows 电脑已登录且解锁时，允许以下设备直接查看屏幕、使用键鼠、读取或覆盖剪贴板文字和图片，以及开启系统声音传输（默认关闭）。连接时将无需再次确认。\n\n每次收发文件均需在本机选择文件或保存位置，单个文件最大 32 MiB。\n\n设备：{name}\n设备 ID：{device_id}\n设备指纹：{fingerprint}\n\n可在远程桌面设置中随时撤销授权，也可按 Ctrl+Shift+F11 结束当前控制。"
    );
    confirm_local_assistance(main, prompt, true).await
}

#[cfg(windows)]
async fn confirm_local_assistance(
    main: WebviewWindow,
    prompt: String,
    require_elevated: bool,
) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsIconic, IsWindowVisible, MessageBoxW, IDYES, MB_DEFBUTTON2,
        MB_ICONWARNING, MB_YESNO,
    };
    let (send, received) = tokio::sync::oneshot::channel();
    let window = main.clone();
    if main
        .run_on_main_thread(move || {
            let Ok(hwnd) = window.hwnd() else {
                let _ = send.send(false);
                return;
            };
            let hwnd = hwnd.0;
            let foreground = unsafe {
                !hwnd.is_null()
                    && IsWindowVisible(hwnd) != 0
                    && IsIconic(hwnd) == 0
                    && hwnd == GetForegroundWindow()
            };
            if !foreground
                || (require_elevated && !crate::remote_assistance_trust::elevated_host_capable())
                || !crate::services::remote_desktop_capture::active_local_desktop()
                || !crate::commands::remote_assistance::remote_assistance_input_is_idle()
            {
                let _ = send.send(false);
                return;
            }
            let title = "授权同账号设备直接控制？\0"
                .encode_utf16()
                .collect::<Vec<_>>();
            let text = prompt.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let accepted = unsafe {
                MessageBoxW(
                    hwnd,
                    text.as_ptr(),
                    title.as_ptr(),
                    MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
                ) == IDYES
            };
            let _ = send.send(accepted);
        })
        .is_err()
    {
        return false;
    }
    received.await.unwrap_or(false)
}
