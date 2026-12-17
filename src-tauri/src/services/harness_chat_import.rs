//! Publish the official DeepSeek export importer's isolated native journals.
use super::{
    agent_host::canonical_project, harness_migration::HarnessMigration,
    harness_paths::HarnessPaths, harness_sessions::SessionStore,
    inprocess_agent::InprocessAgentState,
};
use lolicode_agent::{AgentModelRef, AgentSession};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::{NamedTempFile, TempDir};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};
use uuid::Uuid;

// Match the pinned official route's upload and conversation limits.
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SESSIONS: usize = 1000;
const MAX_HELPER_OUTPUT: u64 = 512 * 1024 + 1024;
const MAX_RECEIPT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TITLE_BYTES: usize = 80;
const DEADLINE: Duration = Duration::from_secs(15 * 60);
const RESULT_PREFIX: &str = "LOLICODE_DSH_IMPORT_RESULT ";
const ARCHIVE: &str = "archive.zip";
const PREPARED: &str = "prepared";
const RECEIPT_MARKER: &str = ".lolicode-import";
const INVALID: &str = "DeepSeek 导入记录或数据路径无效，已有会话已保留";
const FAILED: &str = "无法导入 DeepSeek 聊天 ZIP，请确认文件格式并重试";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportSummary {
    pub sessions: Vec<AgentSession>,
    pub skipped_count: usize,
    pub reused: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelperSummary {
    sessions: Vec<HelperSession>,
    skipped_count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelperSession {
    id: String,
    title: String,
    created_at: u64,
    updated_at: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportReceipt {
    format: u32,
    archive_sha256: String,
    project: PathBuf,
    stage: String,
    sessions: Vec<AgentSession>,
    skipped_count: usize,
}

struct ImportRequest {
    profile: PathBuf,
    project: PathBuf,
    imports: PathBuf,
    desktop: PathBuf,
    stage: TempDir,
    archive_sha256: String,
    key: String,
}

pub(super) async fn import_archive(
    carrier: &InprocessAgentState,
    app: &tauri::AppHandle,
    paths: HarnessPaths,
    profile: PathBuf,
    project: PathBuf,
    archive: PathBuf,
    model: Option<AgentModelRef>,
) -> Result<ImportSummary, String> {
    let request =
        tokio::task::spawn_blocking(move || ImportRequest::open(profile, project, archive))
            .await
            .map_err(|_| FAILED)??;
    let (request, upcoming) = if request.receipt()?.is_none() {
        let proposed = run_helper(&paths, request.stage.path(), &request.project).await?;
        tokio::task::spawn_blocking(move || {
            let plan = prepare_receipt(
                request.stage.path(),
                &request.key,
                request.project.clone(),
                request.archive_sha256.clone(),
                model,
                proposed,
            )?;
            Ok::<_, String>((request, Some(plan)))
        })
        .await
        .map_err(|_| FAILED)??
    } else {
        (request, None)
    };
    let _admission = carrier.lock_harness_admission().await;
    crate::commands::agent_dispatch::check_project(app, request.project.to_str().ok_or(INVALID)?)?;
    let mut store = carrier.imported_session_store().await?;
    // Each durable publication and its metadata registration share the same
    // admission lock. A detached blocking task could outlive that guard if the
    // IPC future were dropped during commit.
    tokio::task::block_in_place(|| request.publish(upcoming, &mut store))
}

impl ImportRequest {
    fn open(profile: PathBuf, project: PathBuf, archive: PathBuf) -> Result<Self, String> {
        let profile = canonical(&profile)?;
        let project = canonical(&project)?;
        let agent = ensure_child(&profile, "agent")?;
        let imports = ensure_child(&agent, "harness-chat-imports")?;
        let desktop = ensure_child(&agent, "harness-desktop")?;
        let stage = tempfile::Builder::new()
            .prefix(".stage-")
            .tempdir_in(&imports)
            .map_err(|_| "无法准备 DeepSeek 导入暂存目录")?;
        let archive_sha256 = copy_archive(&archive, &stage.path().join(ARCHIVE))?;
        let project_key = super::agent_preferences::path_key(project.to_str().ok_or(INVALID)?);
        let key = format!(
            "{:x}",
            Sha256::digest(format!(
                "deepseek-chat-zip-v1\0{project_key}\0{archive_sha256}"
            ))
        );
        Ok(Self {
            profile,
            project,
            imports,
            desktop,
            stage,
            archive_sha256,
            key,
        })
    }

    fn receipt(&self) -> Result<Option<ImportReceipt>, String> {
        let path = self.imports.join(format!("{}.json", self.key));
        let bytes = match read_file(&path, MAX_RECEIPT_BYTES)? {
            Some(bytes) => bytes,
            None => return Ok(None),
        };
        let plan: ImportReceipt = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        if plan.format != 1
            || plan.archive_sha256 != self.archive_sha256
            || plan.project != self.project
            || !valid_stage_name(&plan.stage)
            || plan.sessions.len() > MAX_SESSIONS
        {
            return Err(INVALID.into());
        }
        let mut ids = HashSet::new();
        for session in &plan.sessions {
            let id = session.id.strip_prefix("lc:").ok_or(INVALID)?;
            verify_id(id)?;
            if !ids.insert(id)
                || Path::new(&session.project_path) != self.project
                || session.coordination.is_some()
                || session.permission_mode != "ask"
            {
                return Err(INVALID.into());
            }
        }
        Ok(Some(plan))
    }

    fn publish(
        self,
        upcoming: Option<ImportReceipt>,
        store: &mut SessionStore,
    ) -> Result<ImportSummary, String> {
        let prior = self.receipt()?;
        let reused = prior.is_some();
        let index = ensure_child(&self.profile.join("agent"), "harness-sessions")?;
        let migration = HarnessMigration::new(&self.profile)?;
        let ImportRequest {
            profile,
            imports,
            desktop,
            stage,
            key,
            ..
        } = self;
        let plan = if let Some(prior) = prior {
            prior
        } else {
            let plan = upcoming.ok_or(INVALID)?;
            let receipt_path = imports.join(format!("{key}.json"));
            publish_json(&receipt_path, &plan)?;
            // Once the receipt exists, later failures must leave the staged
            // roots available. A fresh retry can read exactly the same plan.
            let _ = stage.keep();
            sync_directory(&imports)?;
            plan
        };
        let mut registered = Vec::with_capacity(plan.sessions.len());
        for session in &plan.sessions {
            let id = session.id.strip_prefix("lc:").ok_or(INVALID)?;
            let final_root = desktop.join(id);
            if metadata(&final_root)?.is_none() {
                // An index owned by a different session must not acquire an
                // imported root just because the native journal is absent.
                if metadata(&index.join(format!("{id}.json")))?.is_some()
                    || migration.receipt(&session.id)?.is_some()
                    || migration.find_legacy(&session.id)?.is_some()
                {
                    return Err(INVALID.into());
                }
                let planned_stage = verified_directory(&imports.join(&plan.stage))?;
                let prepared = verified_directory(&planned_stage.join(PREPARED))?;
                let source = verified_directory(&prepared.join(id))?;
                verify_marker(&source, &key)?;
                publish_directory(&source, &final_root)?;
                sync_directory(&desktop)?;
                sync_directory(&prepared)?;
            }
            let final_root = verified_directory(&final_root)?;
            verify_marker(&final_root, &key)?;
            SessionStore::publish_imported_entry(&profile, session, &key)?;
            registered.extend(store.register_imported_entries(std::slice::from_ref(session))?);
        }
        // All staged roots have been moved. Remove only directories known to
        // be empty; final roots and the retry receipt remain authoritative.
        let staged = imports.join(&plan.stage);
        if let Ok(staged) = verified_directory(&staged) {
            if let Ok(prepared) = verified_directory(&staged.join(PREPARED)) {
                let _ = fs::remove_dir(prepared);
            }
            let _ = fs::remove_dir(staged);
        }
        Ok(ImportSummary {
            sessions: registered,
            skipped_count: plan.skipped_count,
            reused,
        })
    }
}

fn prepare_receipt(
    stage: &Path,
    key: &str,
    project: PathBuf,
    archive_sha256: String,
    model: Option<AgentModelRef>,
    helper: HelperSummary,
) -> Result<ImportReceipt, String> {
    if helper.sessions.len() > MAX_SESSIONS {
        return Err(INVALID.into());
    }
    let stage_name = stage
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(INVALID)?;
    if !valid_stage_name(stage_name) {
        return Err(INVALID.into());
    }
    fs::remove_file(stage.join(ARCHIVE)).map_err(|_| INVALID)?;
    let source = stage.join("source");
    if metadata(&source)?.is_some() {
        let verified = verified_directory(&source)?;
        fs::remove_dir_all(verified).map_err(|_| "无法清理 DeepSeek 导入的私有来源目录")?;
    }
    let prepared = verified_directory(&stage.join(PREPARED))?;
    let mut sessions = Vec::with_capacity(helper.sessions.len());
    let mut ids = HashSet::new();
    for item in helper.sessions {
        let id = verify_id(&item.id)?;
        if !ids.insert(item.id.clone())
            || item.title.trim().is_empty()
            || item.title.len() > MAX_TITLE_BYTES
            || item.title.chars().any(char::is_control)
            || item.updated_at < item.created_at
        {
            return Err(INVALID.into());
        }
        let root = verified_directory(&prepared.join(&item.id))?;
        verify_artifacts(&root, &item.id)?;
        let session = SessionStore::imported_session(
            id,
            &project,
            item.title,
            item.created_at,
            item.updated_at,
            model.clone(),
        );
        let snapshot = json!({
            "session": &session, "status": "idle", "messages": [], "permissions": [],
            "questions": [], "diffs": [], "streamConnected": false, "streamGap": false,
        });
        publish_json(
            &root.join("desktop.json"),
            &json!({
                "snapshot": snapshot, "rootCreated": true, "receipts": {},
            }),
        )?;
        publish_bytes(&root.join(RECEIPT_MARKER), key.as_bytes())?;
        sync_directory(&root)?;
        sessions.push(session);
    }
    if fs::read_dir(&prepared).map_err(|_| INVALID)?.count() != sessions.len() {
        return Err(INVALID.into());
    }
    sync_directory(&prepared)?;
    sync_directory(stage)?;
    Ok(ImportReceipt {
        format: 1,
        archive_sha256,
        project,
        stage: stage_name.into(),
        sessions,
        skipped_count: helper.skipped_count,
    })
}

fn verify_artifacts(root: &Path, id: &str) -> Result<(), String> {
    let home = verified_directory(&root.join("home"))?;
    let sessions = verified_directory(&home.join("sessions"))?;
    let projects = children(&sessions)?;
    let [project] = projects.as_slice() else {
        return Err(INVALID.into());
    };
    let project = verified_directory(project)?;
    let owned = verified_directory(&project.join(id))?;
    let journal = owned.join("session.v4.jsonl.zstd");
    if children(&root)? != [home.clone()]
        || children(&project)? != [owned.clone()]
        || children(&owned)? != [journal.clone()]
    {
        return Err(INVALID.into());
    }
    let journal_file = checked_file(&journal, true)?;
    if journal_file.metadata().map_err(|_| INVALID)?.len() == 0 {
        return Err(INVALID.into());
    }
    journal_file.sync_all().map_err(|_| INVALID)?;
    sync_directory(&owned)?;
    sync_directory(&project)?;
    sync_directory(&sessions)?;

    let attachments = home.join("attachments");
    for child in children(&home)? {
        if child != sessions && child != attachments {
            return Err(INVALID.into());
        }
    }
    if metadata(&attachments)?.is_some() {
        let attachments = verified_directory(&attachments)?;
        let layout = verified_directory(&attachments.join("v1"))?;
        let objects = verified_directory(&layout.join("objects"))?;
        if children(&attachments)? != [layout.clone()] || children(&layout)? != [objects.clone()] {
            return Err(INVALID.into());
        }
        for bucket in children(&objects)? {
            let bucket = verified_directory(&bucket)?;
            let prefix = bucket
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or(INVALID)?;
            if !hex_string(prefix, 2) {
                return Err(INVALID.into());
            }
            for object in children(&bucket)? {
                let hash = object
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or(INVALID)?;
                if !hex_string(hash, 64) || !hash.starts_with(prefix) {
                    return Err(INVALID.into());
                }
                let mut file = checked_file(&object, true)?;
                let mut digest = Sha256::new();
                io::copy(&mut file, &mut digest).map_err(|_| INVALID)?;
                if format!("{:x}", digest.finalize()) != hash {
                    return Err(INVALID.into());
                }
                file.sync_all().map_err(|_| INVALID)?;
            }
            sync_directory(&bucket)?;
        }
        sync_directory(&objects)?;
        sync_directory(&layout)?;
        sync_directory(&attachments)?;
    }
    sync_directory(&home)
}

async fn run_helper(
    paths: &HarnessPaths,
    stage: &Path,
    project: &Path,
) -> Result<HelperSummary, String> {
    let archive = stage.join(ARCHIVE);
    let input = serde_json::to_vec(&json!({
        "archivePath": archive.to_str().ok_or(INVALID)?,
        "stageDirectory": stage.to_str().ok_or(INVALID)?,
        "projectPath": project.to_str().ok_or(INVALID)?,
    }))
    .map_err(|_| INVALID)?;
    let mut command = Command::new(&paths.node);
    command
        .arg(paths.package.join("host-deepseek-chat-import.mjs"))
        .current_dir(&paths.package)
        .env_clear()
        .env("DSH_TELEMETRY_DISABLED", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        command.creation_flags(0x08000000);
        if let Some(root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", root);
        }
    }
    let mut child = command.spawn().map_err(|_| FAILED)?;
    let reply = tokio::time::timeout(DEADLINE, async {
        child
            .stdin
            .take()
            .ok_or(FAILED)?
            .write_all(&input)
            .await
            .map_err(|_| FAILED)?;
        let mut stdout = child.stdout.take().ok_or(FAILED)?.take(MAX_HELPER_OUTPUT + 1);
        let mut stderr = child.stderr.take().ok_or(FAILED)?.take(4096);
        let mut bytes = Vec::new();
        let mut err_bytes = Vec::new();
        let (out_res, err_res) = tokio::join!(
            stdout.read_to_end(&mut bytes),
            stderr.read_to_end(&mut err_bytes),
        );
        out_res.map_err(|_| FAILED)?;
        let _ = err_res;
        if bytes.len() as u64 > MAX_HELPER_OUTPUT
            || !child.wait().await.map_err(|_| FAILED)?.success()
        {
            let err_text = std::str::from_utf8(&err_bytes).unwrap_or_default();
            return Err(map_helper_error(err_text));
        }
        let output = std::str::from_utf8(&bytes).map_err(|_| FAILED)?;
        let receipt = output
            .lines()
            .find_map(|line| line.strip_prefix(RESULT_PREFIX))
            .ok_or(FAILED)?;
        serde_json::from_str(receipt).map_err(|_| FAILED)
    })
    .await;
    if !matches!(reply, Ok(Ok(_))) {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    reply
        .map_err(|_| "DeepSeek 聊天 ZIP 导入超时，已有会话已保留")?
        .map_err(str::to_owned)
}

fn map_helper_error(stderr: &str) -> &'static str {
    if stderr.contains("LOLICODE_DSH_IMPORT_DISK_SPACE") {
        "磁盘空间不足，无法导入 DeepSeek 聊天 ZIP"
    } else if stderr.contains("LOLICODE_DSH_IMPORT_TOO_LARGE") {
        "DeepSeek 聊天 ZIP 超过大小限制，无法导入"
    } else if stderr.contains("LOLICODE_DSH_IMPORT_UNSUPPORTED_VERSION") {
        "不支持的 DeepSeek 导出版本，请重新从 DeepSeek 导出聊天记录"
    } else if stderr.contains("LOLICODE_DSH_IMPORT_NO_CONVERSATIONS") {
        "该 DeepSeek 聊天 ZIP 中没有可导入的会话"
    } else if stderr.contains("LOLICODE_DSH_IMPORT_MISSING_MANIFEST")
        || stderr.contains("LOLICODE_DSH_IMPORT_MISSING_INDEX")
        || stderr.contains("LOLICODE_DSH_IMPORT_UNREADABLE_ARCHIVE")
    {
        "DeepSeek 聊天 ZIP 格式无效或已损坏，请确认导出文件完整"
    } else if stderr.contains("LOLICODE_DSH_IMPORT_WORKSPACE_NOT_FOUND") {
        "目标项目工作区不存在，请重新选择工作区"
    } else {
        FAILED
    }
}

fn copy_archive(source: &Path, target: &Path) -> Result<String, String> {
    let source = checked_file(source, false)?;
    let len = source.metadata().map_err(|_| FAILED)?.len();
    if len == 0 || len > MAX_ARCHIVE_BYTES {
        return Err("请选择不超过 512 MiB 的非空 DeepSeek 聊天 ZIP".into());
    }
    let mut reader = source.take(MAX_ARCHIVE_BYTES + 1);
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(|_| FAILED)?;
    let mut digest = Sha256::new();
    let mut bytes = [0_u8; 64 * 1024];
    let mut written = 0;
    loop {
        let read = reader.read(&mut bytes).map_err(|_| FAILED)?;
        if read == 0 {
            break;
        }
        written += read as u64;
        if written > MAX_ARCHIVE_BYTES {
            return Err("DeepSeek 聊天 ZIP 超过 512 MiB".into());
        }
        digest.update(&bytes[..read]);
        output.write_all(&bytes[..read]).map_err(|_| FAILED)?;
    }
    if written != len {
        return Err("DeepSeek 聊天 ZIP 在读取时已变更，请重新选择".into());
    }
    output.sync_all().map_err(|_| FAILED)?;
    Ok(format!("{:x}", digest.finalize()))
}

fn verify_id(id: &str) -> Result<Uuid, String> {
    Uuid::parse_str(id)
        .ok()
        .filter(|parsed| parsed.to_string() == id)
        .ok_or_else(|| INVALID.into())
}

fn valid_stage_name(value: &str) -> bool {
    value.strip_prefix(".stage-").is_some_and(|suffix| {
        (6..=32).contains(&suffix.len()) && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

fn hex_string(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    canonical_project(path.to_str().ok_or(INVALID)?).map_err(|_| INVALID.into())
}

fn ensure_child(parent: &Path, name: &str) -> Result<PathBuf, String> {
    let path = parent.join(name);
    match fs::create_dir(&path) {
        Ok(()) => sync_directory(parent)?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(INVALID.into()),
    }
    verified_directory(&path)
}

fn metadata(path: &Path) -> Result<Option<Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(entry) => Ok(Some(entry)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(INVALID.into()),
    }
}

fn is_redirected(entry: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        entry.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    entry.file_type().is_symlink()
}

fn verified_directory(path: &Path) -> Result<PathBuf, String> {
    let entry = metadata(path)?.ok_or(INVALID)?;
    if !entry.is_dir() || is_redirected(&entry) || canonical(path)? != path {
        return Err(INVALID.into());
    }
    Ok(path.to_owned())
}

fn children(directory: &Path) -> Result<Vec<PathBuf>, String> {
    fs::read_dir(directory)
        .map_err(|_| INVALID)?
        .map(|entry| entry.map(|item| item.path()).map_err(|_| INVALID.into()))
        .collect()
}

fn checked_file(path: &Path, write: bool) -> Result<File, String> {
    let entry = metadata(path)?.ok_or(INVALID)?;
    if !entry.is_file() || is_redirected(&entry) {
        return Err(INVALID.into());
    }
    let mut options = OpenOptions::new();
    options.read(true).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| INVALID)?;
    let entry = file.metadata().map_err(|_| INVALID)?;
    if !entry.is_file() || is_redirected(&entry) {
        return Err(INVALID.into());
    }
    Ok(file)
}

fn read_file(path: &Path, maximum: u64) -> Result<Option<Vec<u8>>, String> {
    if metadata(path)?.is_none() {
        return Ok(None);
    }
    let file = checked_file(path, false)?;
    if file.metadata().map_err(|_| INVALID)?.len() > maximum {
        return Err(INVALID.into());
    }
    let mut bytes = Vec::new();
    file.take(maximum + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID)?;
    if bytes.len() as u64 > maximum {
        return Err(INVALID.into());
    }
    Ok(Some(bytes))
}

fn verify_marker(root: &Path, key: &str) -> Result<(), String> {
    if read_file(&root.join(RECEIPT_MARKER), 64)?.as_deref() != Some(key.as_bytes()) {
        return Err(INVALID.into());
    }
    Ok(())
}

fn publish_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    publish_bytes(path, &serde_json::to_vec(value).map_err(|_| INVALID)?)
}

fn publish_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut temporary =
        NamedTempFile::new_in(path.parent().ok_or(INVALID)?).map_err(|_| INVALID)?;
    temporary
        .write_all(bytes)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|_| INVALID)?;
    temporary.persist_noclobber(path).map_err(|_| INVALID)?;
    Ok(())
}

fn sync_directory(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(|_| INVALID)?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(windows)]
fn publish_directory(source: &Path, destination: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    // Use verbatim native paths for the FFI call so a deep profile need not
    // depend on the process manifest's long-path setting.
    let source = source.canonicalize().map_err(|_| INVALID)?;
    let destination = destination
        .parent()
        .ok_or(INVALID)?
        .canonicalize()
        .map_err(|_| INVALID)?
        .join(destination.file_name().ok_or(INVALID)?);
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let moved = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        Err(INVALID.into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_receipt_resumes_after_move_without_replacing_a_committed_row() {
        let fixture = tempfile::tempdir().unwrap();
        let profile = fixture.path().join("profile");
        let project = fixture.path().join("project");
        let archive = fixture.path().join("fixture.zip");
        fs::create_dir(&profile).unwrap();
        fs::create_dir(&project).unwrap();
        fs::write(&archive, b"synthetic archive identity").unwrap();
        let request =
            ImportRequest::open(profile.clone(), project.clone(), archive.clone()).unwrap();
        let id = Uuid::new_v4().to_string();
        let source = request.stage.path().join(PREPARED).join(&id);
        let journal_relative = Path::new("home/sessions/project-slug")
            .join(&id)
            .join("session.v4.jsonl.zstd");
        fs::create_dir_all(source.join(&journal_relative).parent().unwrap()).unwrap();
        fs::write(
            source.join(&journal_relative),
            b"synthetic prepared journal",
        )
        .unwrap();
        let plan = prepare_receipt(
            request.stage.path(),
            &request.key,
            request.project.clone(),
            request.archive_sha256.clone(),
            None,
            HelperSummary {
                sessions: vec![HelperSession {
                    id: id.clone(),
                    title: "Imported title".into(),
                    created_at: 4,
                    updated_at: 5,
                }],
                skipped_count: 2,
            },
        )
        .unwrap();
        publish_json(
            &request.imports.join(format!("{}.json", request.key)),
            &plan,
        )
        .unwrap();
        let staged = request.stage.keep();
        let final_root = request.desktop.join(&id);
        publish_directory(&source, &final_root).unwrap();

        // The first operation lost its reply between moving the validated root
        // and adding the desktop index. The next request recovers that same ID.
        let index = request
            .profile
            .join("agent/harness-sessions")
            .join(format!("{id}.json"));
        assert!(!index.exists());
        let mut store = SessionStore::load(&request.profile).unwrap();
        let registered = ImportRequest::open(profile.clone(), project.clone(), archive.clone())
            .unwrap()
            .publish(None, &mut store)
            .unwrap();
        assert_eq!(registered.sessions[0].id, format!("lc:{id}"));
        assert!(store.get(&format!("lc:{id}")).is_ok());
        assert_eq!(registered.skipped_count, 2);
        assert!(registered.reused && !staged.exists());

        let mut index_row: serde_json::Value =
            serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
        index_row["session"]["title"] = json!("Renamed after import");
        index_row["deleted"] = json!(true);
        let modified = serde_json::to_vec(&index_row).unwrap();
        fs::write(&index, &modified).unwrap();
        fs::write(
            final_root.join(&journal_relative),
            b"journal changed through an ordinary turn",
        )
        .unwrap();
        let reused = ImportRequest::open(profile, project, archive)
            .unwrap()
            .publish(None, &mut store)
            .unwrap();
        assert!(reused.sessions.is_empty());
        assert!(store.get(&format!("lc:{id}")).is_err());
        assert_eq!(fs::read(index).unwrap(), modified);
        assert_eq!(
            fs::read(final_root.join(journal_relative)).unwrap(),
            b"journal changed through an ordinary turn"
        );
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn publish_directory(source: &Path, destination: &Path) -> Result<(), String> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let source = CString::new(source.as_os_str().as_bytes()).map_err(|_| INVALID)?;
    let destination = CString::new(destination.as_os_str().as_bytes()).map_err(|_| INVALID)?;
    #[cfg(target_os = "linux")]
    let moved = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            destination.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(target_os = "macos")]
    let moved =
        unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL) };
    if moved == 0 {
        Ok(())
    } else {
        Err(INVALID.into())
    }
}
