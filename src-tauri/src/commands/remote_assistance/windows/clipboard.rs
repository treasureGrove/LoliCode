use super::super::AssistanceClipboardAction as Action;
use super::{
    accepts_keys, active, foreground, gate, input_owner, key, locally_held_input, send_batch,
    InputOwner, WebviewWindow,
};
use arboard::{Clipboard, SetExtWindows};
use std::{
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::HWND,
    System::DataExchange::{GetClipboardOwner, GetClipboardSequenceNumber},
    UI::Input::KeyboardAndMouse::{
        INPUT, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_A, VK_C, VK_LCONTROL, VK_V, VK_Y, VK_Z,
    },
    UI::WindowsAndMessaging::GetWindowThreadProcessId,
};

const MAX_BYTES: usize = 12 * 1024;
// Share the input budget. Even if the peer sends nothing else, allow at most 12 transfers/s.
const COST: u32 = 20;
static TRANSFER: Mutex<()> = Mutex::new(());

fn validate_text(text: &str) -> Result<(), &'static str> {
    if text.is_empty() {
        Err("empty")
    } else if text.len() > MAX_BYTES {
        Err("tooLarge")
    } else if text.contains('\0') {
        Err("invalid")
    } else {
        Ok(())
    }
}

// Only these complete shortcuts are accepted. The peer cannot hold Ctrl or choose a key.
fn shortcut(action: Action, text: Option<&str>) -> Result<Option<VIRTUAL_KEY>, &'static str> {
    if let Some(text) = text {
        if !matches!(action, Action::Write | Action::Paste) {
            return Err("invalid");
        }
        validate_text(text)?;
    }
    match action {
        Action::Read => Ok(None),
        Action::Write if text.is_some() => Ok(None),
        Action::Paste => Ok(Some(VK_V)),
        Action::Copy | Action::CopyRead => Ok(Some(VK_C)),
        Action::SelectAll => Ok(Some(VK_A)),
        Action::Undo => Ok(Some(VK_Z)),
        Action::Redo => Ok(Some(VK_Y)),
        _ => Err("invalid"),
    }
}

fn shortcut_batch(vk: VIRTUAL_KEY) -> [INPUT; 4] {
    [
        key(VK_LCONTROL, 0),
        key(vk, 0),
        key(vk, KEYEVENTF_KEYUP),
        key(VK_LCONTROL, KEYEVENTF_KEYUP),
    ]
}

fn guarded<T>(
    owner: InputOwner,
    token: &str,
    vk: Option<VIRTUAL_KEY>,
    cost: u32,
    run: impl FnOnce((HWND, HWND)) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let mut state = gate();
    let grant = active(&mut state, owner, token).ok_or("denied")?;
    let gui = foreground().ok_or("denied")?;
    if !grant.consume(Instant::now(), cost)
        || locally_held_input()
        || !grant.screen.contains_window(gui.hwndActive)
        || (vk.is_some() && !accepts_keys(&grant.screen, &gui))
    {
        return Err("denied");
    }
    grant
        .while_captured(|| run((gui.hwndActive, gui.hwndFocus)))
        .ok_or("denied")?
}

fn window_process(window: HWND) -> u32 {
    let mut pid = 0;
    if !window.is_null() {
        unsafe { GetWindowThreadProcessId(window, &mut pid) };
    }
    pid
}

fn fresh_copy(previous: u32, current: u32, owner: u32, target: [u32; 2]) -> bool {
    current != 0 && previous != current && owner != 0 && target.contains(&owner)
}

fn read_text(
    check: impl Fn() -> Result<(), &'static str>,
    copied: Option<(u32, [u32; 2])>,
    deadline: Instant,
) -> Result<String, &'static str> {
    // Ctrl+C completion is asynchronous. A fixed delay can leak a previous item
    // (or another app's unrelated copy) when the target has no selection.
    if let Some((previous, _)) = copied {
        let until = deadline.min(Instant::now() + Duration::from_millis(750));
        while unsafe { GetClipboardSequenceNumber() } == previous {
            if Instant::now() >= until {
                return Err("empty");
            }
            thread::sleep(Duration::from_millis(16));
            check()?;
        }
    }
    let mut clipboard = Clipboard::new().map_err(|_| "unavailable")?;
    let read = clipboard.get();
    check()?;
    // The Windows backend locks the clipboard in get(). Inspect the owner while
    // that lock is held, before requesting any text from the system.
    let sequence = unsafe { GetClipboardSequenceNumber() };
    if let Some((previous, target)) = copied {
        let owner = window_process(unsafe { GetClipboardOwner() });
        if !fresh_copy(previous, sequence, owner, target) {
            return Err("empty");
        }
    }
    let value = read.text().map_err(|error| match error {
        arboard::Error::ContentNotAvailable => "empty",
        _ => "unavailable",
    })?;
    check()?;
    if copied.is_some() && sequence != unsafe { GetClipboardSequenceNumber() } {
        return Err("empty");
    }
    validate_text(&value)?;
    Ok(value)
}

pub(crate) fn transfer(
    window: &WebviewWindow,
    token: &str,
    action: Action,
    text: Option<&str>,
    deadline: Instant,
) -> Result<Option<String>, &'static str> {
    let vk = shortcut(action, text)?;
    let owner = input_owner(window).map_err(|_| "denied")?;
    let _busy = TRANSFER.try_lock().map_err(|_| "unavailable")?;
    let target = guarded(owner, token, vk, COST, Ok)?;
    let verify = |current| {
        if Instant::now() >= deadline || (vk.is_some() && current != target) {
            return Err("denied");
        }
        Ok(())
    };
    let check = || guarded(owner, token, vk, 0, verify);

    // Windows may wait on another application for delayed rendering. Keep the stop
    // hotkey and capture locks free, then recheck the lease before releasing text
    // or injecting a shortcut into the original foreground application.
    if matches!(action, Action::Read) {
        return read_text(check, None, deadline).map(Some);
    }
    if let Some(value) = text {
        let mut clipboard = Clipboard::new().map_err(|_| "unavailable")?;
        let write = clipboard.set().exclude_from_monitoring();
        // Acquiring the clipboard can itself block. Validate again before replacing it.
        check()?;
        write.text(value).map_err(|_| "unavailable")?;
    }
    if let Some(vk) = vk {
        let copied = guarded(owner, token, Some(vk), 0, |current| {
            verify(current)?;
            let copied = matches!(action, Action::CopyRead).then(|| {
                let processes = [window_process(current.0), window_process(current.1)];
                (unsafe { GetClipboardSequenceNumber() }, processes)
            });
            let batch = shortcut_batch(vk);
            send_batch(&batch, &batch[2..]).map_err(|_| "unavailable")?;
            Ok(copied)
        })?;
        if copied.is_some() {
            return read_text(check, copied, deadline).map(Some);
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_utf8_bytes_and_preserves_multiline_text() {
        assert_eq!(validate_text("  你好\t🙂\r\n中\n "), Ok(()));
        assert_eq!(validate_text(&"🙂".repeat(MAX_BYTES / 4)), Ok(()));
        assert_eq!(
            validate_text(&"中".repeat(MAX_BYTES / 3 + 1)),
            Err("tooLarge")
        );
        assert_eq!(validate_text(""), Err("empty"));
        assert_eq!(validate_text("a\0b"), Err("invalid"));
    }

    #[test]
    fn text_may_only_accompany_write_or_paste() {
        assert_eq!(shortcut(Action::Read, None), Ok(None));
        assert_eq!(shortcut(Action::Write, None), Err("invalid"));
        assert_eq!(shortcut(Action::Write, Some("text")), Ok(None));
        assert_eq!(shortcut(Action::Paste, Some("text")), Ok(Some(VK_V)));
        assert_eq!(shortcut(Action::Paste, Some("")), Err("empty"));
        for action in [
            Action::Read,
            Action::Copy,
            Action::CopyRead,
            Action::SelectAll,
            Action::Undo,
            Action::Redo,
        ] {
            assert_eq!(shortcut(action, Some("text")), Err("invalid"));
        }
        let invalid = serde_json::from_str::<Action>(r#""ctrl+f11""#).unwrap();
        assert_eq!(shortcut(invalid, None), Err("invalid"));
    }

    #[test]
    fn one_tap_copy_never_returns_stale_or_unrelated_text() {
        assert!(fresh_copy(4, 5, 20, [20, 21]));
        assert!(fresh_copy(4, 5, 21, [20, 21]));
        assert!(!fresh_copy(4, 4, 20, [20, 21]));
        assert!(!fresh_copy(4, 0, 20, [20, 21]));
        assert!(!fresh_copy(4, 5, 0, [20, 0]));
        assert!(!fresh_copy(4, 5, 22, [20, 21]));
    }

    #[test]
    fn shortcuts_are_fixed_and_release_both_keys_in_the_same_batch() {
        for (name, vk) in [
            ("copy", VK_C),
            ("copyRead", VK_C),
            ("paste", VK_V),
            ("selectAll", VK_A),
            ("undo", VK_Z),
            ("redo", VK_Y),
        ] {
            let action: Action = serde_json::from_value(serde_json::json!(name)).unwrap();
            assert_eq!(shortcut(action, None), Ok(Some(vk)));
            let keys = shortcut_batch(vk).map(|entry| unsafe {
                let key = entry.Anonymous.ki;
                (key.wVk, key.dwFlags)
            });
            assert_eq!(
                keys,
                [
                    (VK_LCONTROL, 0),
                    (vk, 0),
                    (vk, KEYEVENTF_KEYUP),
                    (VK_LCONTROL, KEYEVENTF_KEYUP),
                ]
            );
        }
    }
}
