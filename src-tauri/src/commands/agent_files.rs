//! Project file previews and user-initiated browser previews.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

const MAX_BYTES: u64 = 10 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_HTML_DEPENDENCY_BYTES: u64 = 4 * 1024 * 1024;

/// Open a selected agent project directory in the system file manager.
#[tauri::command]
pub async fn open_agent_project_directory(app: AppHandle, path: String) -> Result<(), String> {
    let remote = app
        .state::<crate::services::inprocess_agent::InprocessAgentState>()
        .remote_projects(&app.state::<crate::store::AppState>())
        .await;
    if remote.owns(Path::new(&path)) {
        return Err("这是远程工程，请在 SSH / WSL 中管理连接；不会打开本地占位目录".into());
    }
    let directory = tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err("项目文件夹路径必须是绝对路径".to_string());
        }
        let path = path
            .canonicalize()
            .map_err(|_| "项目文件夹不存在或无法访问".to_string())?;
        if !path.is_dir() {
            return Err("所选路径不是文件夹".to_string());
        }
        Ok(path)
    })
    .await
    .map_err(|_| "无法验证项目文件夹".to_string())??;

    app.opener()
        .open_path(directory.to_string_lossy().to_string(), None::<String>)
        .map_err(|_| "无法打开项目文件夹".to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFilePreview {
    kind: &'static str,
    path: String,
    name: String,
    mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_url: Option<String>,
    truncated: bool,
    size_bytes: u64,
    remote: bool,
}

pub(crate) fn resolve(project: &Path, value: &str) -> Result<(PathBuf, PathBuf), String> {
    if value.trim().is_empty() || value.contains(['\0', '\n', '\r']) || value.starts_with('~') {
        return Err("请选择当前项目内的文件或文件夹".into());
    }
    let root = project.canonicalize().map_err(|_| "当前项目无法访问")?;
    if !root.is_dir() {
        return Err("当前项目无法访问".into());
    }
    let candidate = Path::new(value);
    let path = if candidate.is_absolute() {
        candidate.to_owned()
    } else {
        root.join(candidate)
    }
    .canonicalize()
    .map_err(|_| "文件不存在或无法访问；已删除的文件可从差异中查看")?;
    if !path.starts_with(&root) {
        return Err("此文件位于当前会话项目之外".into());
    }
    Ok((root, path))
}

fn local_candidate(project: &Path, value: &str) -> Result<PathBuf, String> {
    if value.trim().is_empty() || value.chars().any(char::is_control) || value.contains("://") {
        return Err("请选择有效的文件或文件夹路径".into());
    }
    if value == "~" || value.starts_with("~/") || (cfg!(windows) && value.starts_with(r"~\")) {
        let home = dirs::home_dir().ok_or("无法定位用户目录")?;
        return Ok(if value == "~" {
            home
        } else {
            home.join(value[2..].trim_start_matches(['/', '\\']))
        });
    }
    let path = Path::new(value);
    Ok(if path.is_absolute() {
        path.to_owned()
    } else {
        project.join(path)
    })
}

pub(crate) fn resolve_local_path(project: &Path, value: &str) -> Result<PathBuf, String> {
    local_candidate(project, value)?
        .canonicalize()
        .map_err(|_| "文件不存在或无法访问；已删除的文件可从差异中查看".into())
}

pub(crate) fn compatible_path(path: &Path) -> String {
    let name = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(tail) = name.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{tail}");
        }
        if let Some(tail) = name.strip_prefix(r"\\?\") {
            return tail.to_owned();
        }
    }
    name.into_owned()
}

// Verify the opened handle too, so replacing a symlink between resolution and
// opening cannot cause a preview to return bytes from outside the project.
#[cfg(windows)]
fn opened_path(file: &File) -> Result<PathBuf, String> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let mut buffer = vec![0u16; 512];
    loop {
        let len = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        };
        if len == 0 || len > 32768 {
            return Err("无法验证文件读取范围".into());
        }
        if len < buffer.len() as u32 {
            return Ok(PathBuf::from(std::ffi::OsString::from_wide(
                &buffer[..len as usize],
            )));
        }
        buffer.resize(len as usize + 1, 0);
    }
}
#[cfg(target_os = "linux")]
fn opened_path(file: &File) -> Result<PathBuf, String> {
    use std::os::fd::AsRawFd;
    std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| "无法验证文件读取范围".into())
}
#[cfg(target_os = "macos")]
fn opened_path(file: &File) -> Result<PathBuf, String> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    let mut bytes = [0u8; 4096];
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, bytes.as_mut_ptr()) } == -1 {
        return Err("无法验证文件读取范围".into());
    }
    let len = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
    Ok(PathBuf::from(std::ffi::OsStr::from_bytes(&bytes[..len])))
}

pub(crate) fn read_preview(project: &Path, value: &str) -> Result<AgentFilePreview, String> {
    let (root, path) = resolve(project, value)?;
    let (relative, bytes, size) = read_checked_file(&root, &path, MAX_BYTES)?;
    preview_bytes(
        &relative.to_string_lossy().replace('\\', "/"),
        bytes,
        size,
        false,
    )
}

fn read_local_preview(project: &Path, value: &str) -> Result<AgentFilePreview, String> {
    let path = resolve_local_path(project, value)?;
    let (bytes, size) = read_file_at(&path, MAX_BYTES)?;
    let display = project
        .canonicalize()
        .ok()
        .and_then(|root| path.strip_prefix(root).ok().map(Path::to_owned))
        .unwrap_or(path);
    preview_bytes(
        &compatible_path(&display).replace('\\', "/"),
        bytes,
        size,
        false,
    )
}

pub(crate) fn read_canonical_scoped_file(
    root: &Path,
    value: &str,
) -> Result<(PathBuf, Vec<u8>, u64), String> {
    let (resolved_root, path) = resolve(root, value)?;
    if root != resolved_root {
        return Err("文件读取范围已变化，请重新选择".into());
    }
    read_checked_file(root, &path, MAX_BYTES)
}

fn read_checked_file(
    root: &Path,
    path: &Path,
    max_bytes: u64,
) -> Result<(PathBuf, Vec<u8>, u64), String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "文件读取范围已变化，请重新选择")?
        .to_owned();
    let (bytes, size) = read_file_at(path, max_bytes)?;
    Ok((relative, bytes, size))
}

fn open_canonical_file(path: &Path) -> Result<File, String> {
    if !path.is_file() {
        return Err("请选择普通文件".into());
    }
    let file = File::open(path).map_err(|_| "文件无法读取")?;
    if opened_path(&file)? != path {
        return Err("文件路径在读取时已变化，请重新选择".into());
    }
    Ok(file)
}

fn read_file_at(path: &Path, max_bytes: u64) -> Result<(Vec<u8>, u64), String> {
    let mut file = open_canonical_file(path)?;
    let metadata = file.metadata().map_err(|_| "无法读取文件信息")?;
    if !metadata.is_file() {
        return Err("请选择文件；文件夹可以在文件管理器中打开".into());
    }
    if metadata.len() > max_bytes {
        return Err(format!(
            "预览最大支持 {} MB，请打开文件或所在文件夹查看",
            max_bytes / (1024 * 1024)
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    (&mut file)
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "文件读取失败")?;
    if bytes.len() as u64 > max_bytes {
        return Err("文件超过预览大小限制".into());
    }
    Ok((bytes, metadata.len()))
}

pub(crate) fn preview_bytes(
    path_string: &str,
    mut bytes: Vec<u8>,
    size: u64,
    remote: bool,
) -> Result<AgentFilePreview, String> {
    let path = Path::new(path_string);
    let mut result = AgentFilePreview {
        kind: "text",
        path: path_string.to_owned(),
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        mime_type: "text/plain".into(),
        content: None,
        data_url: None,
        truncated: false,
        size_bytes: size,
        remote,
    };
    if let Some(mime) = super::agent_images::image_media_type(&bytes) {
        result.kind = "image";
        result.mime_type = mime.into();
        let encoded = STANDARD.encode(&bytes);
        result.data_url = Some(if remote {
            crate::services::remote_agent_tools::image_data_url(&encoded)?
        } else {
            format!("data:{mime};base64,{encoded}")
        });
        return Ok(result);
    }
    let html = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"));
    if html && bytes.len() > MAX_TEXT_BYTES {
        return Err("HTML 超过 2 MB，请在浏览器中打开完整文件".into());
    }
    result.truncated = bytes.len() > MAX_TEXT_BYTES;
    bytes.truncate(MAX_TEXT_BYTES);
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text,
        Err(error) if result.truncated && error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()])
                .map_err(|_| "不支持预览此文件编码")?
        }
        Err(_) => return Err("此文件为二进制或非 UTF-8 编码，请打开文件或所在文件夹查看".into()),
    };
    if text.contains('\0') {
        return Err("不支持文本预览此二进制文件".into());
    }
    result.kind = if html { "html" } else { "text" };
    result.mime_type = if html { "text/html" } else { "text/plain" }.into();
    result.content = Some(text.into());
    Ok(result)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn preview_agent_file(
    app: AppHandle,
    session_id: String,
    path: String,
) -> Result<AgentFilePreview, String> {
    let project = super::agent_dispatch::session_file_root(&app, &session_id).await?;
    let remote = app
        .state::<crate::services::inprocess_agent::InprocessAgentState>()
        .remote_projects(&app.state::<crate::store::AppState>())
        .await;
    if remote.owns(Path::new(&project)) {
        let (path, bytes) = remote.preview_bytes(Path::new(&project), &path).await?;
        let size = bytes.len() as u64;
        return preview_bytes(&path, bytes, size, true);
    }
    tokio::task::spawn_blocking(move || read_local_preview(Path::new(&project), &path))
        .await
        .map_err(|_| "文件预览未完成，请重试".to_string())?
}

fn read_html_dependency(project: &Path, base_file: &str, path: &str) -> Result<String, String> {
    let invalid_path = "HTML 依赖须为预览范围内的相对 JS 或 CSS 路径";
    let relative = Path::new(path);
    let extension = |path: &Path| path.extension().map(|ext| ext.to_ascii_lowercase());
    let requested_ext = extension(relative);
    if path.starts_with('/')
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || !requested_ext
            .as_deref()
            .is_some_and(|ext| ext == "js" || ext == "css")
    {
        return Err(invalid_path.into());
    }
    let base = resolve_local_path(project, base_file)?;
    if !base.is_file()
        || !extension(&base)
            .as_deref()
            .is_some_and(|ext| ext == "html" || ext == "htm")
    {
        return Err("请选择要运行的 HTML 文件".into());
    }
    let parent = base.parent().ok_or(invalid_path)?;
    let root = project
        .canonicalize()
        .ok()
        .filter(|root| base.starts_with(root))
        .unwrap_or_else(|| parent.to_owned());
    let target = parent
        .join(relative)
        .canonicalize()
        .map_err(|_| format!("无法读取 HTML 依赖：{path}"))?;
    if !target.starts_with(&root) || extension(&target) != requested_ext {
        return Err(invalid_path.into());
    }
    let (_, bytes, _) = read_checked_file(&root, &target, MAX_HTML_DEPENDENCY_BYTES)?;
    String::from_utf8(bytes)
        .map(|text| text.trim_start_matches('\u{feff}').to_owned())
        .map_err(|_| format!("HTML 依赖不是 UTF-8 文件：{path}"))
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn read_agent_html_dependency(
    app: AppHandle,
    session_id: String,
    base_file: String,
    path: String,
) -> Result<String, String> {
    let root = super::agent_dispatch::session_file_root(&app, &session_id).await?;
    let remote = app
        .state::<crate::services::inprocess_agent::InprocessAgentState>()
        .remote_projects(&app.state::<crate::store::AppState>())
        .await;
    if remote.owns(Path::new(&root)) {
        return Err("远程文件使用静态 HTML 预览".into());
    }
    tokio::task::spawn_blocking(move || read_html_dependency(Path::new(&root), &base_file, &path))
        .await
        .map_err(|_| "HTML 依赖读取未完成，请重试".to_owned())?
}

pub(crate) fn html_preview_frame_response(
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<&'static [u8]> {
    use tauri::http::{header, Method, Response, StatusCode};

    if request.method() != Method::GET || request.uri().path() != "/document" {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(&[][..])
            .expect("valid empty response");
    }
    // A document created directly from the renderer's blob: URL would inherit
    // its CSP. Only this separate, opaque frame can execute the document scripts.
    Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            concat!(
                "sandbox allow-scripts; default-src 'none'; ",
                "script-src 'unsafe-inline' 'wasm-unsafe-eval' blob: https:; ",
                "style-src 'unsafe-inline' blob: https:; img-src data: blob: https:; ",
                "font-src data: blob: https:; media-src data: blob: https:; ",
                "worker-src blob:; connect-src https:; form-action 'none'"
            ),
        )
        .body(&include_bytes!("agent_html_preview.html")[..])
        .expect("valid HTML preview frame response")
}

const MAX_DIRECTORY_ENTRIES: usize = 2_000;

#[derive(Serialize)]
pub(crate) struct WorkspaceFileEntry {
    name: String,
    path: String,
    kind: &'static str,
}

#[derive(Serialize)]
pub(crate) struct WorkspaceDirectory {
    entries: Vec<WorkspaceFileEntry>,
    truncated: bool,
}

fn directory_entry(base: &str, name: &str, kind: &'static str) -> Option<WorkspaceFileEntry> {
    if name.is_empty() || matches!(name, "." | "..") || name.contains(['/', '\\', '\0', '\r', '\n'])
    {
        return None;
    }
    Some(WorkspaceFileEntry {
        path: if base == "." {
            name.into()
        } else {
            format!("{base}/{name}")
        },
        name: name.into(),
        kind,
    })
}

fn read_workspace_directory(root: &Path, path: &str) -> Result<WorkspaceDirectory, String> {
    let (root, target) = resolve(root, path)?;
    let base = target
        .strip_prefix(root)
        .map_err(|_| "目录位于当前工作区之外")?;
    let base = if base.as_os_str().is_empty() {
        ".".into()
    } else {
        base.to_string_lossy().replace('\\', "/")
    };
    let mut entries = Vec::new();
    let mut listed = std::fs::read_dir(&target).map_err(|_| "无法读取工作区目录")?;
    for item in listed.by_ref().take(MAX_DIRECTORY_ENTRIES) {
        let item = item.map_err(|_| "无法读取工作区目录项")?;
        let kind = match item.file_type() {
            Ok(value) if value.is_dir() => "directory",
            Ok(value) if value.is_file() => "file",
            _ => "other",
        };
        if let Some(entry) = item
            .file_name()
            .to_str()
            .and_then(|name| directory_entry(&base, name, kind))
        {
            entries.push(entry);
        }
    }
    Ok(WorkspaceDirectory {
        entries,
        truncated: listed.next().is_some(),
    })
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn list_agent_workspace_directory(
    app: AppHandle,
    session_id: String,
    path: String,
) -> Result<WorkspaceDirectory, String> {
    let root = super::agent_dispatch::session_file_root(&app, &session_id).await?;
    let remote = app
        .state::<crate::services::inprocess_agent::InprocessAgentState>()
        .remote_projects(&app.state::<crate::store::AppState>())
        .await;
    if remote.owns(Path::new(&root)) {
        let (base, listing) = remote.workspace_directory(Path::new(&root), &path).await?;
        let values = listing["entries"].as_array().ok_or("远程目录响应无效")?;
        let entries = values
            .iter()
            .take(MAX_DIRECTORY_ENTRIES)
            .filter_map(|entry| {
                let kind = match entry["kind"].as_str() {
                    Some("directory") => "directory",
                    Some("file") => "file",
                    _ => "other",
                };
                directory_entry(&base, entry["path"].as_str()?, kind)
            })
            .collect();
        return Ok(WorkspaceDirectory {
            entries,
            truncated: values.len() > MAX_DIRECTORY_ENTRIES || listing["truncated"] == true,
        });
    }
    tokio::task::spawn_blocking(move || read_workspace_directory(Path::new(&root), &path))
        .await
        .map_err(|_| "未能读取工作区目录".to_owned())?
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn open_agent_browser_preview(
    app: AppHandle,
    session_id: String,
    url: String,
) -> Result<lolicode_agent::AgentPreviewRequest, String> {
    #[cfg(windows)]
    {
        let (project, _) =
            super::agent_dispatch::session_execution_scope(&app, &session_id).await?;
        app.state::<crate::services::inprocess_agent::InprocessAgentState>()
            .harness_preview
            .open_link(session_id, project, &url)
            .await
    }
    #[cfg(not(windows))]
    {
        let _ = (app, session_id, url);
        Err("当前平台请使用系统浏览器打开网页".into())
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn preview_agent_browser_frame(
    app: AppHandle,
    session_id: String,
    browser_id: String,
) -> Result<String, String> {
    let agent = app.state::<crate::services::inprocess_agent::InprocessAgentState>();
    if let Some(scope) = agent
        .harness_preview
        .frame_scope(&session_id, &browser_id)
        .await?
    {
        super::agent_dispatch::check_project(&app, &scope.project)?;
        if scope.native {
            return Err("已交付的网页在右栏实时打开".into());
        }
        let frame = agent
            .browser
            .preview_frame(&scope.working_directory, &browser_id)
            .await;
        if frame.is_err() {
            agent.harness_preview.forget(&browser_id).await;
        }
        return frame;
    }
    let (project, root): (String, String) = agent
        .call(
            "getSessionExecutionRoot",
            serde_json::json!({"sessionId": session_id, "browserId": browser_id}),
            false,
        )
        .await?;
    super::agent_dispatch::check_project(&app, &project)?;
    agent
        .browser
        .preview_frame(Path::new(&root), &browser_id)
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn sync_agent_browser_preview_webview(
    app: AppHandle,
    session_id: String,
    browser_id: String,
    bounds: Option<crate::services::PreviewBounds>,
    reload: bool,
    presentation: crate::services::PreviewPresentation,
) -> Result<(), String> {
    if presentation.slot > 1 || presentation.revision == 0 {
        return Err("网页预览位置无效".into());
    }
    #[cfg(windows)]
    {
        let agent = app.state::<crate::services::inprocess_agent::InprocessAgentState>();
        let scope = agent
            .harness_preview
            .frame_scope(&session_id, &browser_id)
            .await?
            .filter(|scope| scope.native)
            .ok_or("此会话的页面预览已关闭")?;
        if bounds.is_some() {
            super::agent_dispatch::check_project(&app, &scope.project)?;
        }
        agent
            .harness_preview
            .sync_webview(
                &app,
                &agent.browser,
                &session_id,
                &browser_id,
                bounds,
                reload,
                presentation,
            )
            .await
    }
    #[cfg(not(windows))]
    {
        // Keep decoding the shared command payload even without a native guest.
        if let Some(bounds) = bounds {
            let _ = (bounds.x, bounds.y, bounds.width, bounds.height);
        }
        let _ = (app, session_id, browser_id, reload, presentation);
        Err("当前平台不支持实时页面预览".into())
    }
}

#[tauri::command(rename_all = "camelCase")]
pub(crate) async fn navigate_agent_browser_preview(
    app: AppHandle,
    session_id: String,
    browser_id: String,
    action: crate::services::PreviewNavigation,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let agent = app.state::<crate::services::inprocess_agent::InprocessAgentState>();
        let scope = agent
            .harness_preview
            .frame_scope(&session_id, &browser_id)
            .await?
            .filter(|scope| scope.native)
            .ok_or("此会话的页面预览已关闭")?;
        super::agent_dispatch::check_project(&app, &scope.project)?;
        agent
            .harness_preview
            .navigate(&app, &session_id, &browser_id, action)
            .await
    }
    #[cfg(not(windows))]
    {
        // The wire format is shared; only Windows can execute the navigation.
        match action {
            crate::services::PreviewNavigation::History(history) => {
                let _ = history;
            }
            crate::services::PreviewNavigation::Address { url } => {
                let _ = url;
            }
        }
        let _ = (app, session_id, browser_id);
        Err("当前平台不支持实时页面预览".into())
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn close_agent_browser_preview(
    app: AppHandle,
    session_id: String,
    browser_id: String,
) -> Result<(), String> {
    let agent = app.state::<crate::services::inprocess_agent::InprocessAgentState>();
    agent
        .harness_preview
        .close(&agent.browser, &session_id, &browser_id)
        .await
}

fn text_editor(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("notepad.exe")
            .arg(compatible_path(path))
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|_| "无法打开文本编辑器，请打开所在文件夹选择编辑器")?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg("-t")
            .arg(path)
            .spawn()
            .map_err(|_| "无法打开文本编辑器")?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        for program in ["gnome-text-editor", "gedit", "kate", "mousepad", "xed"] {
            if std::process::Command::new(program)
                .arg(path)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("未找到文本编辑器，请打开所在文件夹选择编辑器".into())
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn open_agent_path(
    app: AppHandle,
    session_id: String,
    path: String,
    action: String,
) -> Result<(), String> {
    if !matches!(action.as_str(), "file" | "directory") {
        return Err("无法识别文件操作".into());
    }
    let project = super::agent_dispatch::session_file_root(&app, &session_id).await?;
    let remote = app
        .state::<crate::services::inprocess_agent::InprocessAgentState>()
        .remote_projects(&app.state::<crate::store::AppState>())
        .await;
    if remote.owns(Path::new(&project)) {
        return Err(
            "这是远程文件，可在右侧预览或通过主 Agent 编辑；不能用本机文件管理器打开远端路径"
                .into(),
        );
    }
    let reveal_directory = action == "directory";
    let target = tokio::task::spawn_blocking(move || {
        resolve_action(Path::new(&project), &path, reveal_directory)
    })
    .await
    .map_err(|_| "无法解析文件路径")??;
    if reveal_directory || target.is_dir() {
        let directory = if target.is_dir() {
            target.as_path()
        } else {
            target.parent().ok_or("找不到文件夹")?
        };
        return app
            .opener()
            .open_path(directory.to_string_lossy().into_owned(), None::<String>)
            .map_err(|_| "无法打开文件夹".into());
    }
    let external_viewer = tokio::task::spawn_blocking({
        let target = target.clone();
        move || safe_viewer(&target)
    })
    .await
    .map_err(|_| "无法验证文件类型")??;
    if external_viewer {
        app.opener()
            .open_path(target.to_string_lossy().into_owned(), None::<String>)
            .map_err(|_| "无法打开文件".into())
    } else {
        // Source scripts go to a text editor; never run a shell/file association.
        text_editor(&target)
    }
}

fn resolve_action(project: &Path, value: &str, reveal_directory: bool) -> Result<PathBuf, String> {
    let candidate = local_candidate(project, value)?;
    candidate
        .canonicalize()
        .or_else(|error| {
            // Deleted files can still be revealed via their existing parent.
            let Some(parent) = candidate.parent().filter(|_| reveal_directory) else {
                return Err(error);
            };
            let parent = parent.canonicalize()?;
            if parent.is_dir() {
                Ok(parent)
            } else {
                Err(error)
            }
        })
        .map_err(|_| "文件或文件夹不存在或无法访问".into())
}

fn safe_viewer(path: &Path) -> Result<bool, String> {
    let mut file = open_canonical_file(path)?;
    if !file.metadata().map_err(|_| "无法读取文件信息")?.is_file() {
        return Err("请选择普通文件".into());
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(4096)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取文件类型")?;
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let image_ext = matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif" | "svg"
    );
    if image_ext && super::agent_images::image_media_type(&bytes).is_some() {
        return Ok(true);
    }
    if (ext == "pdf" && bytes.starts_with(b"%PDF-"))
        || (matches!(ext.as_str(), "docx" | "xlsx" | "pptx") && bytes.starts_with(b"PK\x03\x04"))
    {
        return Ok(true);
    }
    // Never let an executable or renamed source script reach its OS association.
    if matches!(
        ext.as_str(),
        "exe" | "com" | "msi" | "dll" | "lnk" | "desktop" | "app" | "scr"
    ) || bytes.contains(&0)
    {
        return Err("此文件不能作为文档打开，请打开所在文件夹查看".into());
    }
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text,
        Err(error) if error.error_len().is_none() => {
            std::str::from_utf8(&bytes[..error.valid_up_to()]).map_err(|_| "文件编码不受支持")?
        }
        Err(_) => return Err("文件编码不受支持，请打开所在文件夹查看".into()),
    };
    Ok(matches!(ext.as_str(), "html" | "htm") && !text.contains('\0'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interactive_html_dependencies_are_complete_utf8_and_project_scoped() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(project.join("page")).unwrap();
        std::fs::write(project.join("page/index.html"), "<canvas></canvas>").unwrap();
        std::fs::write(project.join("Q 版.js"), "\u{feff}let title = '海螺';").unwrap();
        std::fs::write(dir.path().join("private.js"), "outside project").unwrap();
        std::fs::write(project.join("bad.js"), [0xff]).unwrap();
        File::create(project.join("large.css"))
            .unwrap()
            .set_len(MAX_HTML_DEPENDENCY_BYTES + 1)
            .unwrap();
        assert_eq!(
            read_html_dependency(&project, "page/index.html", "../Q 版.js").unwrap(),
            "let title = '海螺';"
        );
        for path in [
            "../../private.js",
            "../bad.js",
            "../large.css",
            "C:script.js",
            "/Q 版.js",
        ] {
            assert!(
                read_html_dependency(&project, "page/index.html", path).is_err(),
                "{path}"
            );
        }
    }

    #[test]
    fn remote_previews_require_decodable_rasters_and_preserve_text_without_numbering() {
        let bad_png = b"\x89PNG\r\n\x1a\ntruncated".to_vec();
        assert!(preview_bytes("bad.png", bad_png, 17, true).is_err());
        let html = "<h1>远程预览</h1>\r\n<script>not executed here</script>";
        let preview = preview_bytes(
            "index.html",
            html.as_bytes().to_vec(),
            html.len() as u64,
            true,
        )
        .unwrap();
        assert!(preview.remote);
        assert_eq!(preview.kind, "html");
        assert_eq!(preview.content.as_deref(), Some(html));
        let mut image = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut image, 1, 1);
            encoder.set_color(png::ColorType::Rgba);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[255, 128, 0, 255]).unwrap();
            writer.finish().unwrap();
        }
        let length = image.len() as u64;
        assert!(preview_bytes("image.png", image, length, true)
            .unwrap()
            .data_url
            .unwrap()
            .starts_with("data:image/png;base64,"));
    }
    #[test]
    fn real_project_html_images_and_source_are_typed_without_asset_access() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("demo.html"),
            "<canvas></canvas><script>window.demo=1</script>",
        )
        .unwrap();
        std::fs::write(dir.path().join("demo.png"), b"\x89PNG\r\n\x1a\nfixture").unwrap();
        std::fs::write(dir.path().join("demo.rs"), "fn main() {}\n").unwrap();
        let html = read_preview(dir.path(), "demo.html").unwrap();
        assert_eq!(html.kind, "html");
        assert_eq!(html.path, "demo.html");
        assert!(html.content.unwrap().contains("<script>"));
        assert!(read_preview(dir.path(), "demo.png")
            .unwrap()
            .data_url
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert_eq!(read_preview(dir.path(), "demo.rs").unwrap().kind, "text");
    }
    #[test]
    fn project_boundaries_and_binary_or_oversized_files_are_enforced() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(dir.path().join("private.txt"), "outside").unwrap();
        std::fs::write(project.join("binary"), b"binary\0content").unwrap();
        let file = File::create(project.join("large.html")).unwrap();
        file.set_len(MAX_BYTES + 1).unwrap();
        assert!(read_preview(&project, "../private.txt").is_err());
        assert!(read_preview(&project, "binary").is_err());
        assert!(read_preview(&project, "large.html").is_err());
        assert!(resolve(&project, "https://example.test/private").is_err());
        assert!(resolve(&project, "").is_err());
        assert_eq!(
            resolve_action(&project, "deleted.txt", true).unwrap(),
            project.canonicalize().unwrap()
        );
        assert!(read_workspace_directory(&project, "..").is_err());
    }

    #[test]
    fn local_preview_and_open_resolve_files_outside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let outside = dir.path().join("outside");
        std::fs::create_dir(&project).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let file = outside.join("说明.txt");
        std::fs::write(&file, "外部文档").unwrap();
        for value in [file.to_str().unwrap(), "../outside/说明.txt"] {
            let preview = read_local_preview(&project, value).unwrap();
            assert_eq!(preview.content.as_deref(), Some("外部文档"));
            assert_eq!(preview.name, "说明.txt");
            assert!(Path::new(&preview.path).is_absolute());
            assert_eq!(
                resolve_action(&project, value, false).unwrap(),
                file.canonicalize().unwrap()
            );
        }
        assert_eq!(
            resolve_action(&project, "../outside/deleted.txt", true).unwrap(),
            outside.canonicalize().unwrap()
        );
        assert!(resolve_action(&project, "https://example.test/", true).is_err());
        assert!(read_preview(&project, "../outside/说明.txt").is_err());
        assert!(read_workspace_directory(&project, outside.to_str().unwrap()).is_err());

        let html = outside.join("index.html");
        std::fs::write(&html, "<canvas></canvas>").unwrap();
        std::fs::write(outside.join("style.css"), "body {}").unwrap();
        std::fs::write(dir.path().join("other.css"), "body {}").unwrap();
        let preview = read_local_preview(&project, html.to_str().unwrap()).unwrap();
        assert_eq!(
            read_html_dependency(&project, &preview.path, "style.css").unwrap(),
            "body {}"
        );
        assert!(read_html_dependency(&project, &preview.path, "../other.css").is_err());
    }
    #[test]
    fn long_text_truncates_only_at_valid_utf8_boundaries_and_html_is_not_truncated() {
        let dir = tempfile::tempdir().unwrap();
        let text = "中".repeat(MAX_TEXT_BYTES / 3 + 100);
        std::fs::write(dir.path().join("long.txt"), &text).unwrap();
        let preview = read_preview(dir.path(), "long.txt").unwrap();
        assert!(preview.truncated);
        assert!(text.starts_with(preview.content.as_ref().unwrap()));
        std::fs::write(dir.path().join("long.html"), &text).unwrap();
        assert!(read_preview(dir.path(), "long.html").is_err());
        let root = dir.path().canonicalize().unwrap();
        assert!(safe_viewer(&root.join("long.html")).unwrap());
        std::fs::write(
            dir.path().join("source.js"),
            "console.log('do not execute')",
        )
        .unwrap();
        assert!(!safe_viewer(&root.join("source.js")).unwrap());
        std::fs::write(
            dir.path().join("disguised.exe"),
            b"\x89PNG\r\n\x1a\nfixture",
        )
        .unwrap();
        assert!(safe_viewer(&root.join("disguised.exe")).is_err());
        std::fs::write(root.join("report.pdf"), b"%PDF-1.7").unwrap();
        assert!(safe_viewer(&root.join("report.pdf")).unwrap());
    }
    #[test]
    fn project_junction_or_symlink_cannot_preview_external_content() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("private.txt"), "secret").unwrap();
        #[cfg(windows)]
        {
            let result = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(project.join("escape"))
                .arg(&outside)
                .output()
                .unwrap();
            assert!(result.status.success());
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, project.join("escape")).unwrap();
        assert!(read_preview(&project, "escape/private.txt").is_err());
        assert_eq!(
            read_local_preview(&project, "escape/private.txt")
                .unwrap()
                .content
                .as_deref(),
            Some("secret")
        );
    }
}
