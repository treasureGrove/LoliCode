use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    ffi::c_void,
    io,
    mem::{size_of, MaybeUninit},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE},
    Security::{
        Authorization::{
            ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
            SE_REGISTRY_KEY,
        },
        GetAce, GetLengthSid, GetSecurityDescriptorControl, GetTokenInformation, IsWellKnownSid,
        TokenElevation, TokenElevationType, TokenElevationTypeDefault, TokenStatistics,
        TokenUIAccess, TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid,
        ACCESS_ALLOWED_ACE, ACL, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
        SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, TOKEN_INFORMATION_CLASS, TOKEN_QUERY,
        TOKEN_STATISTICS, TOKEN_USER,
    },
    System::{
        Registry::{RegCreateKeyExW, KEY_ALL_ACCESS, REG_OPTION_NON_VOLATILE},
        RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId},
        Threading::{
            GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
    UI::WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId},
};
use winreg::{enums::*, RegKey};

const STORE: &str = r"SOFTWARE\LoliCodeRemoteDesktopTrust";
const ADMIN_ONLY: &str = "O:BAG:BAD:P(A;;KA;;;SY)(A;;KA;;;BA)";
const INVALID: &str = "remoteAssistanceElevatedAuthorizationUnavailable";
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
pub(crate) const MAX_ELEVATED_PEERS: usize = 8;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ElevatedPeer {
    pub account_id: String,
    pub device_id: String,
    pub fingerprint: String,
    #[serde(default)]
    pub enabled: bool,
}

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

fn process_token(process: HANDLE) -> Option<Handle> {
    let mut token = null_mut();
    (unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } != 0).then(|| Handle(token))
}

fn token_value<T: Copy>(token: &Handle, class: TOKEN_INFORMATION_CLASS) -> Option<T> {
    let size = size_of::<T>() as u32;
    let mut value = MaybeUninit::<T>::uninit();
    let mut length = 0;
    let ok = unsafe {
        GetTokenInformation(token.0, class, value.as_mut_ptr().cast(), size, &mut length)
    };
    (ok != 0 && length == size).then(|| unsafe { value.assume_init() })
}

fn token_sid(token: &Handle) -> Option<Vec<u8>> {
    let mut size = 0;
    unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut size) };
    if !(size_of::<TOKEN_USER>()..=512).contains(&(size as usize)) {
        return None;
    }
    let mut buffer = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    let mut written = 0;
    unsafe {
        if GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            size,
            &mut written,
        ) == 0
        {
            return None;
        }
        let sid = (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        if sid.is_null() || IsWellKnownSid(sid, WinLocalSystemSid) != 0 {
            return None;
        }
        Some(std::slice::from_raw_parts(sid.cast::<u8>(), GetLengthSid(sid) as usize).to_vec())
    }
}

fn enrolled_console_user() -> Option<Vec<u8>> {
    let current = process_token(unsafe { GetCurrentProcess() })?;
    // Use an existing administrator login only. Do not opt a separately
    // elevated app, a UIAccess app, or a system service into desktop control.
    if token_value::<u32>(&current, TokenElevation)? != 1
        || token_value::<i32>(&current, TokenElevationType)? != TokenElevationTypeDefault
        || token_value::<u32>(&current, TokenUIAccess)? != 0
    {
        return None;
    }
    let mut session = 0;
    let mut pid = 0;
    unsafe {
        if ProcessIdToSessionId(GetCurrentProcessId(), &mut session) == 0
            || session == 0
            || session != WTSGetActiveConsoleSessionId()
            || GetWindowThreadProcessId(GetShellWindow(), &mut pid) == 0
        {
            return None;
        }
        let shell = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if shell.is_null() {
            return None;
        }
        let shell_process = Handle(shell);
        let shell = process_token(shell_process.0)?;
        let sid = token_sid(&current)?;
        let current_logon =
            token_value::<TOKEN_STATISTICS>(&current, TokenStatistics)?.AuthenticationId;
        let shell_logon =
            token_value::<TOKEN_STATISTICS>(&shell, TokenStatistics)?.AuthenticationId;
        (token_sid(&shell)? == sid
            && current_logon.LowPart == shell_logon.LowPart
            && current_logon.HighPart == shell_logon.HighPart)
            .then_some(sid)
    }
}

pub(crate) fn elevated_host_capable() -> bool {
    enrolled_console_user().is_some()
}

fn value_name() -> Result<String, String> {
    let sid = enrolled_console_user().ok_or(INVALID)?;
    let channel = if crate::channel::is_development() {
        "dev"
    } else {
        "stable"
    };
    Ok(format!("{channel}-{:x}", Sha256::digest(&sid)))
}

fn account_login_value_name(account_id: &str) -> Result<String, String> {
    Ok(format!(
        "account-login-{}-{:x}",
        value_name()?,
        Sha256::digest(account_id.as_bytes())
    ))
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

fn trusted_sid(sid: *mut c_void) -> bool {
    !sid.is_null()
        && unsafe {
            IsWellKnownSid(sid, WinLocalSystemSid) != 0
                || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0
        }
}

fn verify_key(key: &RegKey) -> Result<(), String> {
    let mut owner = null_mut();
    let mut acl: *mut ACL = null_mut();
    let mut descriptor = null_mut();
    unsafe {
        let result = GetSecurityInfo(
            key.raw_handle() as HANDLE,
            SE_REGISTRY_KEY,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        );
        let descriptor = LocalAllocation(descriptor);
        let (mut control, mut revision) = (0, 0);
        if result != ERROR_SUCCESS
            || !trusted_sid(owner)
            || acl.is_null()
            || GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision) == 0
            || control & SE_DACL_PROTECTED == 0
            || (*acl).AceCount != 2
        {
            return Err(INVALID.into());
        }
        for index in 0..2 {
            let mut ace = null_mut();
            if GetAce(acl, index, &mut ace) == 0 || ace.is_null() {
                return Err(INVALID.into());
            }
            let ace = &*ace.cast::<ACCESS_ALLOWED_ACE>();
            if ace.Header.AceType != ACCESS_ALLOWED_ACE_TYPE
                || !trusted_sid((&ace.SidStart as *const u32).cast_mut().cast())
            {
                return Err(INVALID.into());
            }
        }
    }
    Ok(())
}

fn open_key(flags: u32) -> Result<Option<RegKey>, String> {
    match RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey_with_flags(STORE, flags | KEY_WOW64_64KEY)
    {
        Ok(key) => {
            verify_key(&key)?;
            Ok(Some(key))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(INVALID.into()),
    }
}

fn create_key() -> Result<RegKey, String> {
    let mut descriptor = null_mut();
    let sddl = wide(ADMIN_ONLY);
    let mut key = null_mut();
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(INVALID.into());
        }
        let descriptor = LocalAllocation(descriptor);
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };
        if RegCreateKeyExW(
            HKEY_LOCAL_MACHINE as _,
            wide(STORE).as_ptr(),
            0,
            null(),
            REG_OPTION_NON_VOLATILE,
            KEY_ALL_ACCESS | KEY_WOW64_64KEY,
            &attributes,
            &mut key,
            null_mut(),
        ) != ERROR_SUCCESS
        {
            return Err(INVALID.into());
        }
    }
    let key = RegKey::predef(key as _);
    verify_key(&key)?;
    Ok(key)
}

fn parse_elevated_peers(record: &str) -> Result<Vec<ElevatedPeer>, String> {
    if record.len() > 4096 {
        return Err(INVALID.into());
    }
    let peers = if let Ok(list) = serde_json::from_str::<Vec<ElevatedPeer>>(record) {
        list
    } else {
        vec![serde_json::from_str::<ElevatedPeer>(record).map_err(|_| INVALID)?]
    };
    if peers.len() > MAX_ELEVATED_PEERS {
        return Err(INVALID.into());
    }
    let mut seen = std::collections::HashSet::with_capacity(peers.len());
    for peer in &peers {
        if !seen.insert((&peer.account_id, &peer.device_id)) {
            return Err(INVALID.into());
        }
    }
    Ok(peers)
}

pub(crate) fn load_elevated_peers() -> Result<Vec<ElevatedPeer>, String> {
    let name = value_name()?;
    let Some(key) = open_key(KEY_READ)? else {
        return Ok(Vec::new());
    };
    let record: String = match key.get_value(name) {
        Ok(record) => record,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(INVALID.into()),
    };
    parse_elevated_peers(&record)
}

pub(crate) fn load_account_login(account_id: &str) -> Result<Option<bool>, String> {
    let name = account_login_value_name(account_id)?;
    let Some(key) = open_key(KEY_READ)? else {
        return Ok(None);
    };
    match key.get_value::<u32, _>(name) {
        Ok(0) => Ok(Some(false)),
        Ok(1) => Ok(Some(true)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(INVALID.into()),
    }
}

pub(crate) fn save_account_login(account_id: &str, enabled: bool) -> Result<(), String> {
    let name = account_login_value_name(account_id)?;
    create_key()?
        .set_value(name, &u32::from(enabled))
        .map_err(|_| INVALID.into())
}

pub(crate) fn save_elevated_peer(peer: &ElevatedPeer) -> Result<(), String> {
    let name = value_name()?;
    let mut peers = load_elevated_peers()?;
    if peers.len() >= MAX_ELEVATED_PEERS
        || peers
            .iter()
            .any(|existing| existing.account_id == peer.account_id && existing.device_id == peer.device_id)
    {
        return Err(INVALID.into());
    }
    peers.push(peer.clone());
    let value = serde_json::to_string(&peers).map_err(|_| INVALID)?;
    if value.len() > 4096 {
        return Err(INVALID.into());
    }
    create_key()?
        .set_value(name, &value)
        .map_err(|_| INVALID.into())
}

pub(crate) fn set_elevated_peer_enabled(account_id: &str, enabled: bool) -> Result<(), String> {
    let mut peers = load_elevated_peers()?;
    let mut changed = false;
    for peer in &mut peers {
        if peer.account_id == account_id && peer.enabled != enabled {
            peer.enabled = enabled;
            changed = true;
        }
    }
    if !changed {
        return Ok(());
    }
    let Some(key) = open_key(KEY_READ | KEY_WRITE)? else {
        return Err(INVALID.into());
    };
    let value = serde_json::to_string(&peers).map_err(|_| INVALID)?;
    if value.len() > 4096 {
        return Err(INVALID.into());
    }
    key.set_value(value_name()?, &value)
        .map_err(|_| INVALID.into())
}

pub(crate) fn revoke_elevated_peer(
    account_id: Option<&str>,
    device_id: Option<&str>,
) -> Result<(), String> {
    let name = value_name()?;
    let Some(target_id) = device_id else {
        let Some(key) = open_key(KEY_READ | KEY_WRITE)? else {
            return Ok(());
        };
        return match key.delete_value(name) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(INVALID.into()),
        };
    };
    let mut peers = load_elevated_peers()?;
    let before = peers.len();
    peers.retain(|peer| {
        !(peer.device_id == target_id && account_id.is_none_or(|id| peer.account_id == id))
    });
    if peers.len() == before {
        return Ok(());
    }
    let Some(key) = open_key(KEY_READ | KEY_WRITE)? else {
        return Ok(());
    };
    if peers.is_empty() {
        return match key.delete_value(name) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(INVALID.into()),
        };
    }
    let value = serde_json::to_string(&peers).map_err(|_| INVALID)?;
    if value.len() > 4096 {
        return Err(INVALID.into());
    }
    key.set_value(name, &value)
        .map_err(|_| INVALID.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(account_id: &str, device_id: &str) -> ElevatedPeer {
        ElevatedPeer {
            account_id: account_id.into(),
            device_id: device_id.into(),
            fingerprint: "a".repeat(64),
            enabled: true,
        }
    }

    #[test]
    fn parse_elevated_peers_supports_legacy_single_object_and_multi_peer_arrays() {
        let single = peer("42", "11111111-1111-4111-8111-111111111111");
        let single_json = serde_json::to_string(&single).unwrap();
        assert_eq!(parse_elevated_peers(&single_json).unwrap(), vec![single.clone()]);

        let second = peer("42", "22222222-2222-4222-8222-222222222222");
        let array_json = serde_json::to_string(&vec![single.clone(), second.clone()]).unwrap();
        assert_eq!(parse_elevated_peers(&array_json).unwrap(), vec![single, second]);
    }

    #[test]
    fn parse_elevated_peers_rejects_duplicates_and_overflow() {
        let dup = peer("42", "11111111-1111-4111-8111-111111111111");
        let dup_json = serde_json::to_string(&vec![dup.clone(), dup]).unwrap();
        assert!(parse_elevated_peers(&dup_json).is_err());

        let too_many: Vec<ElevatedPeer> = (0..=MAX_ELEVATED_PEERS)
            .map(|i| peer("42", &format!("{i:08x}-1111-4111-8111-111111111111")))
            .collect();
        let overflow_json = serde_json::to_string(&too_many).unwrap();
        assert!(parse_elevated_peers(&overflow_json).is_err());

        assert!(parse_elevated_peers(&"x".repeat(4097)).is_err());
    }
}
