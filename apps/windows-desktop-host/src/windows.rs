use crate::{Channel, Config, WORKER_FLAG};
use std::{
    ffi::{c_void, OsStr, OsString},
    fs::{File, OpenOptions},
    io,
    mem::{size_of, MaybeUninit},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::{null, null_mut},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, SyncSender},
        OnceLock,
    },
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        LocalFree, ERROR_ACCESS_DENIED, ERROR_CALL_NOT_IMPLEMENTED, ERROR_FILE_NOT_FOUND,
        ERROR_SUCCESS, HANDLE, LUID,
    },
    Security::{
        Authorization::ConvertSidToStringSidW, GetTokenInformation, TokenElevation, TokenPrimary,
        TokenSessionId, TokenStatistics, TokenType, TokenUIAccess, TokenUser,
        TOKEN_INFORMATION_CLASS, TOKEN_STATISTICS, TOKEN_USER,
    },
    Storage::FileSystem::{
        GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ,
    },
    System::{
        Com::CoTaskMemFree,
        Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock},
        Registry::{
            RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegOpenKeyExW, HKEY, HKEY_LOCAL_MACHINE,
            KEY_CREATE_SUB_KEY, KEY_QUERY_VALUE, REG_CREATED_NEW_KEY, REG_OPTION_VOLATILE,
        },
        RemoteDesktop::{
            WTSActive, WTSClientProtocolType, WTSFreeMemory, WTSGetActiveConsoleSessionId,
            WTSQuerySessionInformationW, WTSQueryUserToken, WTSSessionInfoEx, WTSINFOEXW,
            WTS_CURRENT_SERVER_HANDLE, WTS_INFO_CLASS, WTS_SESSIONSTATE_UNLOCK,
        },
        Services::{
            RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
            SERVICE_ACCEPT_SESSIONCHANGE, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP,
            SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SESSIONCHANGE, SERVICE_CONTROL_SHUTDOWN,
            SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS,
            SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW,
            SERVICE_WIN32_OWN_PROCESS,
        },
        Threading::{
            CreateProcessAsUserW, CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, STARTUPINFOW,
        },
        WindowsProgramming::DRIVE_FIXED,
    },
    UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DONT_VERIFY},
};

static CONFIG: OnceLock<Config> = OnceLock::new();
static SIGNAL: OnceLock<SyncSender<()>> = OnceLock::new();
static STOP: AtomicBool = AtomicBool::new(false);
const MAX_LAUNCH_FAILURES: u32 = 3;

pub(super) fn run(config: Config) -> io::Result<()> {
    let mut name = wide(config.channel.service_name());
    CONFIG
        .set(config)
        .map_err(|_| io::Error::other("service already configured"))?;
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: name.as_mut_ptr(),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    succeeded(unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) })
}

unsafe extern "system" fn service_main(_: u32, _: *mut *mut u16) {
    let Some(config) = CONFIG.get() else {
        return;
    };
    let (wake, events) = sync_channel(1);
    if SIGNAL.set(wake).is_err() {
        return;
    }
    let name = wide(config.channel.service_name());
    let service = RegisterServiceCtrlHandlerExW(name.as_ptr(), Some(service_control), null());
    if service.is_null() {
        return;
    }
    status(service, SERVICE_START_PENDING, ERROR_SUCCESS);
    let Ok(launches) = LogonClaims::open(config.channel) else {
        status(service, SERVICE_STOPPED, ERROR_ACCESS_DENIED);
        return;
    };
    status(service, SERVICE_RUNNING, ERROR_SUCCESS);
    let mut retry = RetryBudget::default();
    while !STOP.load(Ordering::Acquire) {
        start_worker(config, &launches, &mut retry);
        let _ = events.recv_timeout(Duration::from_secs(5));
    }
    status(service, SERVICE_STOP_PENDING, ERROR_SUCCESS);
    status(service, SERVICE_STOPPED, ERROR_SUCCESS);
}

unsafe extern "system" fn service_control(
    control: u32,
    _: u32,
    _: *mut c_void,
    _: *mut c_void,
) -> u32 {
    match control {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => STOP.store(true, Ordering::Release),
        SERVICE_CONTROL_SESSIONCHANGE => {}
        SERVICE_CONTROL_INTERROGATE => return ERROR_SUCCESS,
        _ => return ERROR_CALL_NOT_IMPLEMENTED,
    }
    if let Some(events) = SIGNAL.get() {
        let _ = events.try_send(());
    }
    ERROR_SUCCESS
}

fn status(service: SERVICE_STATUS_HANDLE, state: u32, error: u32) {
    let pending = state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING;
    let report = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE
        } else {
            0
        },
        dwWin32ExitCode: error,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: u32::from(pending),
        dwWaitHint: if pending { 5_000 } else { 0 },
    };
    unsafe {
        SetServiceStatus(service, &report);
    }
}

fn start_worker(config: &Config, launches: &LogonClaims, retry: &mut RetryBudget) {
    let session = unsafe { WTSGetActiveConsoleSessionId() };
    if !unlocked_console(session) {
        return;
    }
    let Some(user) = UserToken::for_session(session, &config.owner_sid) else {
        return;
    };
    let claim = logon_claim(user.logon);
    if !retry.permits(&claim, Instant::now()) || !matches!(launches.has_claim(&claim), Ok(false)) {
        return;
    }
    let Some(path) = user.worker_path(config.channel) else {
        return;
    };
    let Ok(_path_handles) = pin_local_path(&path) else {
        return;
    };
    let Some(environment) = Environment::for_user(user.handle()) else {
        return;
    };

    // A console transition may occur while resolving the signed-in profile.
    if STOP.load(Ordering::Acquire)
        || !unlocked_console(session)
        || !UserToken::for_session(session, &config.owner_sid)
            .is_some_and(|current| logon_claim(current.logon) == claim)
    {
        return;
    }
    let Ok(Some(reservation)) = launches.claim(&claim) else {
        return;
    };
    // Claim before launch. A supervisor restart or explicit tray exit cannot
    // start a second worker for this same Windows logon.
    match launch(user.handle(), session, &path, &environment) {
        Ok(true) => reservation.keep(),
        Ok(false) => {}
        Err(_) => retry.failed(claim, Instant::now()),
    }
}

fn unlocked_console(session: u32) -> bool {
    if matches!(session, 0 | u32::MAX) || unsafe { WTSGetActiveConsoleSessionId() } != session {
        return false;
    }
    if wts_info::<u16>(session, WTSClientProtocolType) != Some(0) {
        return false;
    }
    let Some(info) = wts_info::<WTSINFOEXW>(session, WTSSessionInfoEx) else {
        return false;
    };
    if info.Level != 1 {
        return false;
    }
    let level = unsafe { info.Data.WTSInfoExLevel1 };
    level.SessionId == session
        && level.SessionState == WTSActive
        && level.SessionFlags == WTS_SESSIONSTATE_UNLOCK as i32
}

fn wts_info<T: Copy>(session: u32, kind: WTS_INFO_CLASS) -> Option<T> {
    let mut value = null_mut();
    let mut length = 0;
    succeeded(unsafe {
        WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            session,
            kind,
            &mut value,
            &mut length,
        )
    })
    .ok()?;
    if value.is_null() {
        return None;
    }
    let result =
        (length as usize >= size_of::<T>()).then(|| unsafe { value.cast::<T>().read_unaligned() });
    unsafe {
        WTSFreeMemory(value.cast());
    }
    result
}

struct UserToken {
    token: OwnedHandle,
    logon: LUID,
}

impl UserToken {
    fn for_session(session: u32, owner_sid: &str) -> Option<Self> {
        let mut handle = null_mut();
        succeeded(unsafe { WTSQueryUserToken(session, &mut handle) }).ok()?;
        if handle.is_null() {
            return None;
        }
        let token = unsafe { OwnedHandle::from_raw_handle(handle) };
        if token_value::<u32>(handle, TokenElevation)? != 0
            || token_value::<u32>(handle, TokenUIAccess)? != 0
            || token_value::<i32>(handle, TokenType)? != TokenPrimary
            || token_value::<u32>(handle, TokenSessionId)? != session
            || token_sid(handle)? != owner_sid
        {
            return None;
        }
        let logon = token_value::<TOKEN_STATISTICS>(handle, TokenStatistics)?.AuthenticationId;
        Some(Self { token, logon })
    }

    fn handle(&self) -> HANDLE {
        self.token.as_raw_handle()
    }

    fn worker_path(&self, channel: Channel) -> Option<PathBuf> {
        let mut value = null_mut();
        let status = unsafe {
            SHGetKnownFolderPath(
                &FOLDERID_LocalAppData,
                KF_FLAG_DONT_VERIFY as u32,
                self.handle(),
                &mut value,
            )
        };
        let result = (status >= 0 && !value.is_null()).then(|| unsafe { copy_wide(value) });
        unsafe {
            CoTaskMemFree(value.cast());
        }
        let mut path = PathBuf::from(result?);
        for part in channel.worker_location() {
            path.push(part);
        }
        Some(path)
    }
}

fn token_value<T: Copy>(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Option<T> {
    let mut value = MaybeUninit::<T>::uninit();
    let mut length = 0;
    let size = size_of::<T>() as u32;
    succeeded(unsafe {
        GetTokenInformation(token, class, value.as_mut_ptr().cast(), size, &mut length)
    })
    .ok()?;
    (length == size).then(|| unsafe { value.assume_init() })
}

fn token_sid(token: HANDLE) -> Option<String> {
    let mut length = 0;
    unsafe {
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut length);
    }
    if !(size_of::<TOKEN_USER>()..=4096).contains(&(length as usize)) {
        return None;
    }
    // TOKEN_USER embeds an aligned pointer into this buffer.
    let mut bytes = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
    succeeded(unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            bytes.as_mut_ptr().cast(),
            length,
            &mut length,
        )
    })
    .ok()?;
    let sid = unsafe { bytes.as_ptr().cast::<TOKEN_USER>().read().User.Sid };
    let mut text = null_mut();
    succeeded(unsafe { ConvertSidToStringSidW(sid, &mut text) }).ok()?;
    if text.is_null() {
        return None;
    }
    let value = unsafe { copy_wide(text) };
    unsafe {
        LocalFree(text.cast());
    }
    value.into_string().ok()
}

unsafe fn copy_wide(value: *const u16) -> OsString {
    let length = (0..).find(|&length| *value.add(length) == 0).unwrap_or(0);
    OsString::from_wide(std::slice::from_raw_parts(value, length))
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

fn succeeded(value: i32) -> io::Result<()> {
    if value != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn logon_claim(logon: LUID) -> String {
    format!("{:08x}{:08x}", logon.HighPart as u32, logon.LowPart)
}

#[derive(Default)]
struct RetryBudget(Option<(String, u32, Instant)>);

impl RetryBudget {
    fn permits(&self, logon: &str, now: Instant) -> bool {
        self.0
            .as_ref()
            .is_none_or(|(previous, failures, retry_at)| {
                previous != logon || (*failures < MAX_LAUNCH_FAILURES && now >= *retry_at)
            })
    }

    fn failed(&mut self, logon: String, now: Instant) {
        let failures = self
            .0
            .as_ref()
            .filter(|(previous, _, _)| previous == &logon)
            .map_or(1, |(_, failures, _)| failures + 1);
        let delay = Duration::from_secs(5 << failures.saturating_sub(1).min(2));
        self.0 = Some((logon, failures, now + delay));
    }
}

struct LogonClaims(HKEY);

impl LogonClaims {
    fn open(channel: Channel) -> io::Result<Self> {
        let path = wide(format!(
            r"SYSTEM\CurrentControlSet\Services\{}\LogonClaims",
            channel.service_name()
        ));
        let mut key = null_mut();
        let error = unsafe {
            RegCreateKeyExW(
                HKEY_LOCAL_MACHINE,
                path.as_ptr(),
                0,
                null(),
                REG_OPTION_VOLATILE,
                KEY_CREATE_SUB_KEY | KEY_QUERY_VALUE,
                null(),
                &mut key,
                null_mut(),
            )
        };
        registry_status(error)?;
        Ok(Self(key))
    }

    fn has_claim(&self, claim: &str) -> io::Result<bool> {
        let name = wide(claim);
        let mut key = null_mut();
        let error = unsafe { RegOpenKeyExW(self.0, name.as_ptr(), 0, KEY_QUERY_VALUE, &mut key) };
        if error == ERROR_FILE_NOT_FOUND {
            return Ok(false);
        }
        registry_status(error)?;
        unsafe {
            RegCloseKey(key);
        }
        Ok(true)
    }

    fn claim(&self, claim: &str) -> io::Result<Option<LogonReservation<'_>>> {
        let name = wide(claim);
        let mut key = null_mut();
        let mut disposition = 0;
        registry_status(unsafe {
            RegCreateKeyExW(
                self.0,
                name.as_ptr(),
                0,
                null(),
                REG_OPTION_VOLATILE,
                KEY_QUERY_VALUE,
                null(),
                &mut key,
                &mut disposition,
            )
        })?;
        unsafe {
            RegCloseKey(key);
        }
        Ok(
            (disposition == REG_CREATED_NEW_KEY).then(|| LogonReservation {
                claims: self,
                name,
                retained: false,
            }),
        )
    }
}

struct LogonReservation<'a> {
    claims: &'a LogonClaims,
    name: Vec<u16>,
    retained: bool,
}

impl LogonReservation<'_> {
    fn keep(mut self) {
        self.retained = true;
    }
}

impl Drop for LogonReservation<'_> {
    fn drop(&mut self) {
        if !self.retained {
            unsafe {
                RegDeleteKeyW(self.claims.0, self.name.as_ptr());
            }
        }
    }
}

impl Drop for LogonClaims {
    fn drop(&mut self) {
        unsafe {
            RegCloseKey(self.0);
        }
    }
}

fn registry_status(error: u32) -> io::Result<()> {
    if error == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(error as i32))
    }
}

struct Environment(*mut c_void);

impl Environment {
    fn for_user(token: HANDLE) -> Option<Self> {
        let mut value = null_mut();
        succeeded(unsafe { CreateEnvironmentBlock(&mut value, token, 0) }).ok()?;
        (!value.is_null()).then_some(Self(value))
    }
}

impl Drop for Environment {
    fn drop(&mut self) {
        unsafe {
            DestroyEnvironmentBlock(self.0);
        }
    }
}

fn path_components(path: &Path) -> Option<(PathBuf, Vec<&OsStr>)> {
    let mut components = path.components();
    let Component::Prefix(prefix) = components.next()? else {
        return None;
    };
    if !matches!(prefix.kind(), Prefix::Disk(_)) || components.next()? != Component::RootDir {
        return None;
    }
    let mut root = PathBuf::from(prefix.as_os_str());
    root.push(r"\");
    let parts = components
        .map(|part| match part {
            Component::Normal(part) if normal_path_part(part) => Some(part),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    (!parts.is_empty()).then_some((root, parts))
}

fn normal_path_part(part: &OsStr) -> bool {
    let value = part.encode_wide().collect::<Vec<_>>();
    !value.is_empty()
        && !matches!(value.last(), Some(32 | 46))
        && value
            .iter()
            .all(|&unit| unit >= 32 && !matches!(unit, 34 | 42 | 58 | 60 | 62 | 63 | 124))
}

fn pin_local_path(path: &Path) -> io::Result<Vec<File>> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "desktop program must be a regular local installed file",
        )
    };
    let (mut cursor, parts) = path_components(path).ok_or_else(invalid)?;
    if unsafe { GetDriveTypeW(wide(&cursor).as_ptr()) } != DRIVE_FIXED {
        return Err(invalid());
    }
    let mut handles = Vec::with_capacity(parts.len());
    for (index, part) in parts.iter().enumerate() {
        cursor.push(part);
        let image = index + 1 == parts.len();
        let access = if image {
            FILE_GENERIC_READ
        } else {
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES
        };
        let file = OpenOptions::new()
            .access_mode(access)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(&cursor)?;
        let info = file.metadata()?;
        let expected_kind = if image { info.is_file() } else { info.is_dir() };
        if !expected_kind || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid());
        }
        // Keep each non-reparse ancestor and the image open while creating the
        // process. These handles cannot be inherited or shared for replacement.
        handles.push(file);
    }
    Ok(handles)
}

fn launch(token: HANDLE, session: u32, path: &Path, environment: &Environment) -> io::Result<bool> {
    if STOP.load(Ordering::Acquire) || !unlocked_console(session) {
        return Ok(false);
    }
    let application = wide(path);
    let mut command = OsString::from("\"");
    command.push(path);
    command.push("\" ");
    command.push(WORKER_FLAG);
    let mut command = wide(command);
    let working_directory = wide(
        path.parent()
            .ok_or_else(|| io::Error::other("missing program directory"))?,
    );
    let mut desktop = wide(r"winsta0\default");
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        lpDesktop: desktop.as_mut_ptr(),
        ..STARTUPINFOW::default()
    };
    let mut process = PROCESS_INFORMATION::default();
    succeeded(unsafe {
        CreateProcessAsUserW(
            token,
            application.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_UNICODE_ENVIRONMENT,
            environment.0,
            working_directory.as_ptr(),
            &startup,
            &mut process,
        )
    })?;
    unsafe {
        drop(OwnedHandle::from_raw_handle(process.hThread));
        drop(OwnedHandle::from_raw_handle(process.hProcess));
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_an_absolute_drive_path_and_plain_components() {
        let (root, parts) = path_components(Path::new(
            r"C:\Users\Owner\AppData\Local\Programs\LoliCode Dev\LoliCode Dev.exe",
        ))
        .unwrap();
        assert_eq!(root, Path::new(r"C:\"));
        assert_eq!(parts.last().unwrap(), &OsStr::new("LoliCode Dev.exe"));
        for path in [
            r"C:relative.exe",
            r"user.exe",
            r"\\server\share\app.exe",
            r"\\?\C:\app.exe",
            r"C:\dir\..\app.exe",
            r"C:\app.exe:stream",
            r"C:\app.exe ",
            r"C:\dir\.hidden\app.exe.",
        ] {
            assert!(path_components(Path::new(path)).is_none(), "{path}");
        }
    }

    #[test]
    fn logs_distinguish_windows_authentication_ids() {
        assert_eq!(
            logon_claim(LUID {
                HighPart: -1,
                LowPart: 1
            }),
            "ffffffff00000001"
        );
        assert_ne!(
            logon_claim(LUID {
                HighPart: 0,
                LowPart: 1
            }),
            logon_claim(LUID {
                HighPart: 1,
                LowPart: 0
            })
        );
    }

    #[test]
    fn failed_launches_back_off_and_stop_retrying_for_that_logon() {
        let now = Instant::now();
        let mut budget = RetryBudget::default();
        let logon = "logon-a";
        assert!(budget.permits(logon, now));
        budget.failed(logon.into(), now);
        assert!(!budget.permits(logon, now + Duration::from_secs(4)));
        let retry = now + Duration::from_secs(5);
        assert!(budget.permits(logon, retry));
        budget.failed(logon.into(), retry);
        assert!(!budget.permits(logon, retry + Duration::from_secs(9)));
        let retry = retry + Duration::from_secs(10);
        assert!(budget.permits(logon, retry));
        budget.failed(logon.into(), retry);
        assert!(!budget.permits(logon, retry + Duration::from_secs(60)));
        assert!(budget.permits("logon-b", retry));
    }

    #[test]
    fn open_image_is_pinned_against_writes() {
        let test_root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("test-pin-{}", std::process::id()));
        std::fs::create_dir_all(&test_root).unwrap();
        let image = test_root.join("LoliCode.exe");
        std::fs::write(&image, b"test image").unwrap();
        let pins = pin_local_path(&image).unwrap();
        assert!(OpenOptions::new().write(true).open(&image).is_err());
        drop(pins);
        std::fs::remove_file(image).unwrap();
        std::fs::remove_dir(test_root).unwrap();
    }
}
