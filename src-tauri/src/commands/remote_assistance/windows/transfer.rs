use super::super::{
    authorize_remote_media, AssistanceTransferAction as Action,
    AssistanceTransferPayload as Payload, MobileCompanionState, WebviewWindow,
};
use super::{active, foreground, gate, locally_held_input, InputWindow, RemoteMediaGrant};
use arboard::{Clipboard, ImageData};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{
    codecs::bmp::BmpDecoder, codecs::png::PngEncoder, DynamicImage, ImageDecoder, ImageEncoder,
    RgbaImage,
};
use std::{
    fs::{self, OpenOptions},
    io::{Cursor, Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf, Prefix},
    ptr::null_mut,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    time::Instant,
};
use tauri_plugin_dialog::DialogExt;
use windows_sys::Win32::{
    Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT},
    System::{
        DataExchange::{
            CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
            RegisterClipboardFormatW,
        },
        Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        Ole::{CF_DIB, CF_DIBV5},
    },
};

const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: usize = 16 * 1024 * 1024;
const MAX_RGBA: usize = 4 * MAX_PIXELS;
type TransferResult<T> = Result<T, &'static str>;

static CURRENT: Mutex<Weak<Job>> = Mutex::new(Weak::new());
static PICKING: AtomicBool = AtomicBool::new(false);

struct Job {
    media: RemoteMediaGrant,
    id: u32,
    cancelled: AtomicBool,
}

impl Job {
    fn begin(media: RemoteMediaGrant, id: u32) -> TransferResult<Arc<Self>> {
        let mut current = CURRENT.lock().map_err(|_| "unavailable")?;
        if current.upgrade().is_some() {
            return Err("unavailable");
        }
        let job = Arc::new(Self {
            media,
            id,
            cancelled: AtomicBool::new(false),
        });
        *current = Arc::downgrade(&job);
        Ok(job)
    }

    fn cancel(&self, media: &RemoteMediaGrant, id: u32) {
        if self.id == id && self.media.owner == media.owner && self.media.token == media.token {
            self.cancelled.store(true, Ordering::Release);
        }
    }

    fn check(&self) -> TransferResult<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("cancelled");
        }
        Ok(())
    }
}

pub(super) fn picker_active() -> bool {
    PICKING.load(Ordering::Acquire)
}

struct LocalPicker;

impl Drop for LocalPicker {
    fn drop(&mut self) {
        PICKING.store(false, Ordering::Release);
    }
}

fn access<T>(job: &Job, cost: u32, run: impl FnOnce() -> T) -> TransferResult<T> {
    let media = &job.media;
    let mut state = gate();
    job.check()?;
    let grant = active(&mut state, media.owner, &media.token).ok_or("denied")?;
    if !grant.consume(Instant::now(), cost)
        || locally_held_input()
        || !grant
            .screen
            .contains_window(foreground().ok_or("denied")?.hwndActive)
    {
        return Err("denied");
    }
    grant.while_captured(run).ok_or("denied")
}

fn valid_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !name.is_empty()
        && name.encode_utf16().count() <= 255
        && name == name.trim()
        && !name.ends_with('.')
        // Shell file dialogs may expand environment variables in a suggested name.
        && name.matches('%').count() < 2
        && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$")
        && !["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|s| {
                s.chars().count() == 1 && "0123456789¹²³".contains(s)
            })
        })
}

fn basename(path: &Path) -> TransferResult<&str> {
    let name = path.file_name().and_then(|s| s.to_str()).ok_or("invalid")?;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err("invalid");
    };
    if !path.is_absolute()
        || matches!(prefix.kind(), Prefix::DeviceNS(_) | Prefix::Verbatim(_))
        || !valid_name(name)
    {
        return Err("invalid");
    }
    Ok(name)
}

fn check_size(size: u64) -> TransferResult<()> {
    match size {
        0 => Err("empty"),
        n if n > MAX_BYTES as u64 => Err("tooLarge"),
        _ => Ok(()),
    }
}

fn decode(data: Option<String>) -> TransferResult<Vec<u8>> {
    let data = data.ok_or("invalid")?;
    if data.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("tooLarge");
    }
    let bytes = STANDARD.decode(data).map_err(|_| "invalid")?;
    check_size(bytes.len() as u64)?;
    Ok(bytes)
}

enum Request {
    Pick,
    Save(String, Vec<u8>),
    Read,
    Write(RgbaImage),
}

fn prepare(action: Action, name: Option<String>, data: Option<String>) -> TransferResult<Request> {
    match (action, name, data) {
        (Action::PickFile, None, None) => Ok(Request::Pick),
        (Action::ReadImage, None, None) => Ok(Request::Read),
        (Action::SaveFile, Some(name), data) if valid_name(&name) => {
            Ok(Request::Save(name, decode(data)?))
        }
        (Action::WriteImage, name, data) if name.as_deref().is_none_or(valid_name) => {
            Ok(Request::Write(decode_png(&decode(data)?)?))
        }
        _ => Err("invalid"),
    }
}

fn choose(window: &WebviewWindow, job: &Job, request: &Request) -> TransferResult<PathBuf> {
    // Set the flag while serialized with SendInput, then release both authorization
    // locks. The stop hotkey and the independent lease heartbeat must stay live.
    let _local = access(job, 0, || {
        PICKING.store(true, Ordering::Release);
        LocalPicker
    })?;
    let mut dialog = window.dialog().file();
    if job.media.owner.window == InputWindow::Main {
        dialog = dialog.set_parent(window);
    }
    let choice = match request {
        Request::Pick => dialog
            .set_title("远程协助 · 选择发送给对方的文件（最多 32 MiB）")
            .blocking_pick_file(),
        Request::Save(name, _) => dialog
            .set_title("远程协助 · 保存对方发来的文件（请选择新文件名）")
            .set_file_name(name)
            .blocking_save_file(),
        _ => return Err("invalid"),
    };
    choice
        .ok_or("cancelled")?
        .into_path()
        .map_err(|_| "invalid")
}

fn payload(name: &str, bytes: &[u8]) -> TransferResult<Payload> {
    check_size(bytes.len() as u64)?;
    Ok(Payload {
        name: name.to_owned(),
        data: STANDARD.encode(bytes),
    })
}

fn read_file(path: &Path) -> TransferResult<Payload> {
    let name = basename(path)?;
    // Open the selected file itself, not a symlink substituted after the dialog.
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "unavailable")?;
    let meta = file.metadata().map_err(|_| "unavailable")?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("invalid");
    }
    check_size(meta.len())?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "unavailable")?;
    payload(name, &bytes)
}

fn save_file(job: &Job, path: &Path, bytes: &[u8]) -> TransferResult<()> {
    basename(path)?;
    if fs::symlink_metadata(path).is_ok() {
        return Err("invalid");
    }
    // Stage beside the user-chosen destination. Never truncate it, even if it
    // appeared between validation and rename. No path is returned to the peer.
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().ok_or("invalid")?)
        .map_err(|_| "unavailable")?;
    temp.write_all(bytes).map_err(|_| "unavailable")?;
    access(job, 0, || ())?;
    temp.persist_noclobber(path).map_err(|_| "unavailable")?;
    Ok(())
}

pub(crate) async fn run(
    window: WebviewWindow,
    state: &MobileCompanionState,
    token: String,
    job_id: u32,
    action: Action,
    name: Option<String>,
    data: Option<String>,
) -> Result<Option<Payload>, String> {
    if !(1..=999_999_999).contains(&job_id) {
        return Err("invalid".into());
    }
    let media = authorize_remote_media(&window, state, &token).await?;
    if matches!(action, Action::Cancel) {
        if name.is_some() || data.is_some() {
            return Err("invalid".into());
        }
        if let Some(job) = CURRENT.lock().map_err(|_| "unavailable")?.upgrade() {
            job.cancel(&media, job_id);
        }
        return Ok(None);
    }
    let job = Job::begin(media, job_id)?;
    access(&job, 80, || ())?;
    let picker = window.clone();
    let choosing = job.clone();
    let (request, selected) = tokio::task::spawn_blocking(move || {
        let request = prepare(action, name, data)?;
        let path = match request {
            Request::Pick | Request::Save(..) => Some(choose(&picker, &choosing, &request)?),
            _ => None,
        };
        Ok::<_, &'static str>((request, path))
    })
    .await
    .map_err(|_| "unavailable")??;
    // A dialog can remain open past disconnection, revocation or a display change.
    job.check()?;
    authorize_remote_media(&window, state, &token).await?;
    let worker = job.clone();
    let result = tokio::task::spawn_blocking(move || {
        access(&worker, 0, || ())?;
        match (request, selected) {
            (Request::Pick, Some(path)) => read_file(&path).map(Some),
            (Request::Save(_, bytes), Some(path)) => {
                save_file(&worker, &path, &bytes).map(|_| None)
            }
            (Request::Read, None) => read_image().map(Some),
            (Request::Write(image), None) => write_image(&worker, image).map(|_| None),
            _ => Err("invalid"),
        }
    })
    .await
    .map_err(|_| "unavailable")??;
    authorize_remote_media(&window, state, &token).await?;
    job.check()?;
    Ok(result)
}

fn check_dimensions(width: u32, height: u32) -> TransferResult<()> {
    if width == 0 || height == 0 {
        return Err("invalid");
    }
    if width > MAX_SIDE
        || height > MAX_SIDE
        || u64::from(width) * u64::from(height) > MAX_PIXELS as u64
    {
        return Err("tooLarge");
    }
    Ok(())
}

fn decode_png(bytes: &[u8]) -> TransferResult<RgbaImage> {
    check_size(bytes.len() as u64)?;
    let mut cursor = Cursor::new(bytes);
    let mut decoder = png::Decoder::new_with_limits(&mut cursor, png::Limits { bytes: MAX_RGBA });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let info = decoder.read_header_info().map_err(|_| "invalid")?;
    check_dimensions(info.width, info.height)?;
    let mut reader = decoder.read_info().map_err(|_| "invalid")?;
    if reader.info().animation_control.is_some() {
        return Err("invalid");
    }
    let len = reader
        .output_buffer_size()
        .filter(|n| *n <= MAX_RGBA)
        .ok_or("tooLarge")?;
    let mut pixels = vec![0; len];
    let frame = reader.next_frame(&mut pixels).map_err(|_| "invalid")?;
    reader.finish().map_err(|_| "invalid")?;
    drop(reader);
    if cursor.position() != bytes.len() as u64 || frame.bit_depth != png::BitDepth::Eight {
        return Err("invalid");
    }
    let (w, h) = (frame.width, frame.height);
    let image = match frame.color_type {
        png::ColorType::Rgba => return RgbaImage::from_raw(w, h, pixels).ok_or("invalid"),
        png::ColorType::Rgb => {
            DynamicImage::ImageRgb8(image::RgbImage::from_raw(w, h, pixels).ok_or("invalid")?)
        }
        png::ColorType::Grayscale => {
            DynamicImage::ImageLuma8(image::GrayImage::from_raw(w, h, pixels).ok_or("invalid")?)
        }
        png::ColorType::GrayscaleAlpha => DynamicImage::ImageLumaA8(
            image::GrayAlphaImage::from_raw(w, h, pixels).ok_or("invalid")?,
        ),
        _ => return Err("invalid"),
    };
    Ok(image.into_rgba8())
}

fn decode_dib(bytes: &[u8]) -> TransferResult<RgbaImage> {
    let decoder = BmpDecoder::new_without_file_header(Cursor::new(bytes)).map_err(|_| "invalid")?;
    let (width, height) = decoder.dimensions();
    check_dimensions(width, height)?;
    DynamicImage::from_decoder(decoder)
        .map(|image| image.into_rgba8())
        .map_err(|_| "invalid")
}

struct OpenImage;

impl Drop for OpenImage {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

fn clipboard_bytes() -> TransferResult<(bool, Vec<u8>)> {
    // arboard.get_image() decodes before giving the caller dimensions. Bound both
    // the HGLOBAL copy and the decoded pixels before allocating the output.
    if unsafe { OpenClipboard(null_mut()) } == 0 {
        return Err("unavailable");
    }
    let _open = OpenImage;
    let png = unsafe { RegisterClipboardFormatW(windows_sys::w!("PNG")) };
    let format = [png, u32::from(CF_DIBV5), u32::from(CF_DIB)]
        .into_iter()
        .find(|f| *f != 0 && unsafe { IsClipboardFormatAvailable(*f) } != 0)
        .ok_or("empty")?;
    let handle = unsafe { GetClipboardData(format) };
    if handle.is_null() {
        return Err("unavailable");
    }
    let len = unsafe { GlobalSize(handle) };
    let limit = if format == png {
        MAX_BYTES + 16
    } else {
        MAX_RGBA + 4096
    };
    if len > limit {
        return Err("tooLarge");
    }
    if len == 0 {
        return Err("empty");
    }
    // SAFETY: Windows owns this HGLOBAL until CloseClipboard. The pointer stays
    // valid while locked, and the slice never exceeds the reported allocation.
    let data = unsafe {
        let ptr = GlobalLock(handle).cast::<u8>();
        if ptr.is_null() {
            return Err("unavailable");
        }
        let copy = std::slice::from_raw_parts(ptr, len).to_vec();
        GlobalUnlock(handle);
        copy
    };
    Ok((format == png, data))
}

fn read_image() -> TransferResult<Payload> {
    let (is_png, mut data) = clipboard_bytes()?;
    let image = if is_png {
        // GlobalAlloc may have rounded the PNG's allocation up to a word boundary.
        while data.last() == Some(&0) {
            data.pop();
        }
        decode_png(&data)?
    } else {
        decode_dib(&data)?
    };
    drop(data);
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|_| "unavailable")?;
    payload("clipboard.png", &png)
}

fn write_image(job: &Job, image: RgbaImage) -> TransferResult<()> {
    let mut clipboard = Clipboard::new().map_err(|_| "unavailable")?;
    let write = clipboard.set();
    access(job, 0, || ())?;
    write
        .image(ImageData {
            width: image.width() as usize,
            height: image.height() as usize,
            bytes: image.into_raw().into(),
        })
        .map_err(|_| "unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_cannot_change_directories_or_hide_extensions() {
        for name in [
            "",
            ".",
            "..",
            "../other.txt",
            r"C:\folder\a.txt",
            r"\\share\b",
            "safe.txt:ads",
            "%TEMP%.zip",
            "x. ",
            "CON",
            "nul.txt",
            "COM1.exe",
            "LPT¹.zip",
            "PRN .zip",
            "x\u{202e}gnp.exe",
            "a\nb",
            "*.txt",
            "fake.txt.",
        ] {
            assert!(!valid_name(name), "{name}");
        }
        for name in ["会议笔记 1.txt", "📎.zip", ".gitignore", "compute.csv"] {
            assert!(valid_name(name));
        }
        assert!(!valid_name(&"a".repeat(256)));
        assert_eq!(
            basename(Path::new(r"C:\private\work\example.json")),
            Ok("example.json")
        );
        assert!(basename(Path::new("relative.txt")).is_err());
        assert!(basename(Path::new(r"\\.\pipe\example")).is_err());
        assert!(basename(Path::new(r"\\?\GLOBALROOT\Device\example")).is_err());
    }

    #[test]
    fn wire_contract_exposes_only_name_and_base64() {
        let send = payload("示例.bin", &[0, 1, 255, 0]).unwrap();
        assert_eq!(
            serde_json::to_value(send).unwrap(),
            serde_json::json!({"name":"示例.bin","data":"AAH/AA=="})
        );
        let action = |s| serde_json::from_value::<Action>(serde_json::json!(s)).unwrap();
        assert!(matches!(
            prepare(action("pickFile"), None, None),
            Ok(Request::Pick)
        ));
        assert!(matches!(
            prepare(action("readImage"), None, None),
            Ok(Request::Read)
        ));
        assert!(
            matches!(prepare(action("saveFile"), Some("file.txt".into()), Some("YQ==".into())), Ok(Request::Save(_, data)) if data == b"a")
        );
        assert!(prepare(action("pickFile"), Some("suggestion.txt".into()), None).is_err());
        assert!(prepare(
            action("saveFile"),
            Some("../etc".into()),
            Some("YQ==".into())
        )
        .is_err());
        assert!(prepare(action("readImage"), None, Some("YQ==".into())).is_err());
        assert!(prepare(action("other"), None, None).is_err());
        assert_eq!(decode(Some("".into())), Err("empty"));
        assert_eq!(decode(Some("invalid:".into())), Err("invalid"));
        assert_eq!(check_size(MAX_BYTES as u64), Ok(()));
        assert_eq!(check_size(MAX_BYTES as u64 + 1), Err("tooLarge"));
    }

    #[test]
    fn native_dib_decodes_as_bounded_rgba_before_export() {
        let mut dib = [0u8; 44];
        dib[0] = 40;
        dib[4] = 1;
        dib[8] = 1;
        dib[12] = 1;
        dib[14] = 24;
        dib[40..43].copy_from_slice(&[3, 2, 1]);
        assert_eq!(decode_dib(&dib).unwrap().as_raw(), &[1, 2, 3, 255]);
        dib[4..8].copy_from_slice(&8193_i32.to_le_bytes());
        assert_eq!(decode_dib(&dib), Err("tooLarge"));
    }

    #[test]
    fn png_requires_a_complete_static_bounded_image() {
        let mut png = vec![];
        let rgba = [1, 2, 3, 255, 4, 5, 6, 128];
        PngEncoder::new(&mut png)
            .write_image(&rgba, 2, 1, image::ExtendedColorType::Rgba8)
            .unwrap();
        assert_eq!(decode_png(&png).unwrap().as_raw(), &rgba);
        let write = serde_json::from_str::<Action>(r#""writeImage""#).unwrap();
        assert!(matches!(
            prepare(write, None, Some(STANDARD.encode(&png))),
            Ok(Request::Write(_))
        ));
        assert!(decode_png(b"not an image").is_err());
        assert!(decode_png(&png[..png.len() - 12]).is_err());
        png.push(1);
        assert!(decode_png(&png).is_err());
        assert_eq!(check_dimensions(0, 1), Err("invalid"));
        assert_eq!(check_dimensions(4096, 4096), Ok(()));
        assert_eq!(check_dimensions(8193, 1), Err("tooLarge"));
        assert_eq!(check_dimensions(4096, 4097), Err("tooLarge"));
        assert_eq!(check_dimensions(u32::MAX, u32::MAX), Err("tooLarge"));
    }

    #[test]
    fn cancellation_is_scoped_to_the_current_job_window_and_lease() {
        let grant = RemoteMediaGrant {
            owner: super::super::InputOwner {
                window: InputWindow::Main,
                hwnd: 44,
            },
            token: "token".into(),
        };
        let job = Job {
            media: grant.clone(),
            id: 12,
            cancelled: AtomicBool::new(false),
        };
        let mut other = grant.clone();
        other.owner.hwnd = 45;
        job.cancel(&other, 12);
        other = grant.clone();
        other.token = "new".into();
        job.cancel(&other, 12);
        job.cancel(&grant, 11);
        assert_eq!(job.check(), Ok(()));
        job.cancel(&grant, 12);
        assert_eq!(job.check(), Err("cancelled"));
        assert_eq!(access(&job, 0, || ()), Err("cancelled"));
    }

    #[test]
    fn invalid_grant_fails_before_file_or_image_access() {
        let grant = RemoteMediaGrant {
            owner: super::super::InputOwner {
                window: InputWindow::Main,
                hwnd: 0,
            },
            token: "invalid".into(),
        };
        assert!(!grant.is_active());
        let job = Job {
            media: grant,
            id: 1,
            cancelled: AtomicBool::new(false),
        };
        assert_eq!(
            access(&job, 80, || panic!("unauthorized access")),
            Err::<(), _>("denied")
        );
    }
}
