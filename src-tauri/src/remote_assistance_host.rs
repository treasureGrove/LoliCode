use tauri::{ipc::Invoke, Runtime};

pub(crate) const REMOTE_ASSISTANCE_HOST_WINDOW: &str = "remote-assistance-host";

#[cfg(windows)]
pub(crate) const SERVICE_STARTUP_ARG: &str = "--remote-desktop-host-startup";

#[cfg(windows)]
pub(crate) struct DeviceProfileLock {
    _file: std::fs::File,
}

#[cfg(windows)]
impl DeviceProfileLock {
    pub(crate) fn acquire(directory: &std::path::Path) -> std::io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;

        std::fs::create_dir_all(directory)?;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .open(directory.join("windows-profile.lock"))?;
        Ok(Self { _file: file })
    }
}

fn worker_command(command: &str) -> bool {
    matches!(
        command,
        "remote_assistance_account_incoming"
            | "remote_assistance_account_unattended"
            | "remote_assistance_account_accept_unattended"
            | "remote_assistance_account_reject_unattended"
            | "remote_assistance_account_finish"
            | "begin_remote_desktop_capture"
            | "remote_desktop_capture_frame"
            | "end_remote_desktop_capture"
            | "begin_remote_desktop_audio"
            | "remote_desktop_audio_chunk"
            | "end_remote_desktop_audio"
            | "begin_remote_assistance_input"
            | "remote_assistance_input_status"
            | "send_remote_assistance_input"
            | "remote_assistance_clipboard"
            | "remote_assistance_transfer"
            | "end_remote_assistance_input"
    )
}

pub(crate) fn restrict_ipc<R: Runtime>(
    handler: impl Fn(Invoke<R>) -> bool,
) -> impl Fn(Invoke<R>) -> bool {
    move |invoke| {
        if invoke.message.webview_ref().label() == REMOTE_ASSISTANCE_HOST_WINDOW
            && !worker_command(invoke.message.command())
        {
            invoke
                .resolver
                .reject("remoteAssistanceHostCommandUnavailable");
            true
        } else {
            handler(invoke)
        }
    }
}

#[cfg(windows)]
pub(crate) fn start(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

    if !crate::commands::remote_assistance::has_standard_input_privileges()
        && !crate::remote_assistance_trust::elevated_host_capable()
    {
        return Ok(());
    }

    let route = "index.html?remoteAssistanceHost=1";
    let mut origin = Url::parse("http://tauri.localhost/").map_err(tauri::Error::InvalidUrl)?;
    if tauri::is_dev() {
        if let Some(dev_url) = &app.config().build.dev_url {
            origin = dev_url.clone();
        }
    }
    let expected = origin.join(route).map_err(tauri::Error::InvalidUrl)?;

    WebviewWindowBuilder::new(
        app,
        REMOTE_ASSISTANCE_HOST_WINDOW,
        WebviewUrl::App(route.into()),
    )
    .title("LoliCode Remote Desktop Host")
    .visible(false)
    .focused(false)
    .skip_taskbar(true)
    .use_https_scheme(false)
    .on_navigation(move |url| url == &expected)
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .build()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::worker_command;

    #[test]
    fn worker_only_accesses_desktop_session_ipc() {
        assert!(worker_command(
            "remote_assistance_account_accept_unattended"
        ));
        assert!(worker_command(
            "remote_assistance_account_reject_unattended"
        ));
        assert!(worker_command("remote_desktop_capture_frame"));
        assert!(worker_command("send_remote_assistance_input"));
        assert!(worker_command("remote_assistance_clipboard"));
        assert!(worker_command("remote_assistance_transfer"));
        assert!(worker_command("begin_remote_desktop_audio"));
        assert!(worker_command("remote_desktop_audio_chunk"));
        assert!(worker_command("end_remote_desktop_audio"));
        assert!(!worker_command("open_file_dialog"));
        assert!(!worker_command("save_file_dialog"));
        assert!(!worker_command("copy_text_to_clipboard"));
        assert!(!worker_command("remote_assistance_account_set_unattended"));
        assert!(!worker_command("remote_assistance_account_authorize_elevated_device"));
        assert!(!worker_command("remote_assistance_account_revoke_elevated_device"));
        assert!(!worker_command("remote_assistance_account_decide"));
        assert!(!worker_command("set_auto_launch"));
        assert!(!worker_command("get_settings"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_profile_lock_excludes_another_owner_until_drop() {
        let directory = tempfile::tempdir().unwrap();
        let first = super::DeviceProfileLock::acquire(directory.path()).unwrap();
        assert!(super::DeviceProfileLock::acquire(directory.path()).is_err());
        drop(first);
        assert!(super::DeviceProfileLock::acquire(directory.path()).is_ok());
    }
}
