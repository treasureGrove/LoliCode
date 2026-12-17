//! Session-scoped playback audio. Only an explicit begin command opens a device.
use crate::services::mobile_companion::MobileCompanionState;
use tauri::{ipc::Response, State, WebviewWindow};

const UNAVAILABLE: &str = "remoteDesktopAudioUnavailable";

#[tauri::command]
pub(crate) async fn begin_remote_desktop_audio(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        let grant =
            crate::commands::remote_assistance::authorize_remote_media(&window, &state, &token)
                .await?;
        let worker_grant = grant.clone();
        let stream = playback::start(playback::owner(&window)?, token, move || {
            worker_grant.is_active()
        })
        .await?;
        if !grant.is_active() {
            stream.stop();
            return Err(UNAVAILABLE.into());
        }
        Ok(stream.id.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, token);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub(crate) async fn remote_desktop_audio_chunk(
    window: WebviewWindow,
    state: State<'_, MobileCompanionState>,
    token: String,
    audio_id: String,
) -> Result<Response, String> {
    #[cfg(windows)]
    {
        let stream = playback::find(playback::owner(&window)?, &token, &audio_id)?;
        let grant =
            crate::commands::remote_assistance::authorize_remote_media(&window, &state, &token)
                .await
                .inspect_err(|_| stream.stop())?;
        let bytes = stream.next().await?;
        if !grant.is_active() || stream.stopped() {
            stream.stop();
            return Err(UNAVAILABLE.into());
        }
        Ok(Response::new(bytes))
    }
    #[cfg(not(windows))]
    {
        let _ = (window, state, token, audio_id);
        Err(UNAVAILABLE.into())
    }
}

#[tauri::command]
pub(crate) fn end_remote_desktop_audio(
    window: WebviewWindow,
    token: String,
    audio_id: String,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        // End remains idempotent even after the input grant was revoked.
        if let Ok(stream) = playback::find(playback::owner(&window)?, &token, &audio_id) {
            stream.stop();
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, token, audio_id);
        Err(UNAVAILABLE.into())
    }
}

#[cfg(windows)]
mod playback {
    use super::{WebviewWindow, UNAVAILABLE};
    use std::{
        sync::{Arc, Mutex, Weak},
        time::{Duration, Instant},
    };
    use tokio::sync::{oneshot, Notify};
    use uuid::Uuid;
    use windows::Win32::{
        Media::Audio::{
            eMultimedia, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
            MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK,
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, WAVEFORMATEX, WAVE_FORMAT_PCM,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
        },
    };

    const RATE: u32 = 48_000;
    const FRAME_BYTES: usize = 4; // little-endian signed 16-bit stereo
    const MAX_BYTES: usize = RATE as usize * FRAME_BYTES * 60 / 1_000;
    const IDLE_LIMIT: Duration = Duration::from_secs(3);
    static CURRENT: Mutex<Weak<Stream>> = Mutex::new(Weak::new());

    pub(super) fn owner(window: &WebviewWindow) -> Result<usize, &'static str> {
        window
            .hwnd()
            .map(|handle| handle.0 as usize)
            .map_err(|_| UNAVAILABLE)
    }

    struct Queue {
        bytes: Vec<u8>,
        last_read: Instant,
        stopped: bool,
    }

    pub(super) struct Stream {
        pub(super) id: Uuid,
        owner: usize,
        token: String,
        queue: Mutex<Queue>,
        ready: Notify,
        reading: tokio::sync::Mutex<()>,
    }

    impl Stream {
        fn new(owner: usize, token: String) -> Self {
            Self {
                id: Uuid::new_v4(),
                owner,
                token,
                queue: Mutex::new(Queue {
                    bytes: Vec::new(),
                    last_read: Instant::now(),
                    stopped: false,
                }),
                ready: Notify::new(),
                reading: tokio::sync::Mutex::new(()),
            }
        }

        fn matches(&self, owner: usize, token: &str, id: Uuid) -> bool {
            self.id == id && self.owner == owner && self.token == token
        }

        fn queue(&self) -> std::sync::MutexGuard<'_, Queue> {
            self.queue.lock().unwrap_or_else(|e| e.into_inner())
        }

        pub(super) fn stopped(&self) -> bool {
            let queue = self.queue();
            queue.stopped || queue.last_read.elapsed() >= IDLE_LIMIT
        }

        pub(super) fn stop(&self) {
            let mut queue = self.queue();
            queue.stopped = true;
            queue.bytes.clear();
            drop(queue);
            self.ready.notify_waiters();
        }

        fn push(&self, bytes: &[u8]) {
            let mut queue = self.queue();
            if queue.stopped {
                return;
            }
            append_latest(&mut queue.bytes, bytes);
            drop(queue);
            self.ready.notify_one();
        }

        pub(super) async fn next(&self) -> Result<Vec<u8>, &'static str> {
            let _reader = self.reading.try_lock().map_err(|_| UNAVAILABLE)?;
            loop {
                let ready = self.ready.notified();
                {
                    let mut queue = self.queue();
                    if queue.stopped || queue.last_read.elapsed() >= IDLE_LIMIT {
                        return Err(UNAVAILABLE);
                    }
                    queue.last_read = Instant::now();
                    if !queue.bytes.is_empty() {
                        return Ok(std::mem::take(&mut queue.bytes));
                    }
                }
                // Render endpoints may send no packets while silent. Keep the
                // native grant and the webview consumer checked during silence.
                if tokio::time::timeout(Duration::from_millis(250), ready)
                    .await
                    .is_err()
                {
                    return Ok(Vec::new());
                }
            }
        }
    }

    fn append_latest(queue: &mut Vec<u8>, bytes: &[u8]) {
        let tail = &bytes[bytes.len().saturating_sub(MAX_BYTES)..];
        let discard = (queue.len() + tail.len()).saturating_sub(MAX_BYTES);
        queue.drain(..discard);
        queue.extend_from_slice(tail);
    }

    pub(super) fn find(
        owner: usize,
        token: &str,
        audio_id: &str,
    ) -> Result<Arc<Stream>, &'static str> {
        let id = Uuid::parse_str(audio_id).map_err(|_| UNAVAILABLE)?;
        CURRENT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upgrade()
            .filter(|stream| stream.matches(owner, token, id))
            .ok_or(UNAVAILABLE)
    }

    pub(super) async fn start(
        owner: usize,
        token: String,
        active: impl Fn() -> bool + Send + 'static,
    ) -> Result<Arc<Stream>, &'static str> {
        if !active() {
            return Err(UNAVAILABLE);
        }
        let stream = Arc::new(Stream::new(owner, token));
        {
            let mut current = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(previous) = current.upgrade() {
                previous.stop();
            }
            *current = Arc::downgrade(&stream);
        }
        let (started, ready) = oneshot::channel();
        let worker = stream.clone();
        std::thread::Builder::new()
            .name("remote-desktop-audio".into())
            .spawn(move || {
                let _ = capture(&worker, active, started);
                worker.stop();
            })
            .map_err(|_| UNAVAILABLE)?;
        if !matches!(tokio::time::timeout(IDLE_LIMIT, ready).await, Ok(Ok(()))) || stream.stopped()
        {
            stream.stop();
            return Err(UNAVAILABLE);
        }
        Ok(stream)
    }

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    struct Running(IAudioClient);
    impl Drop for Running {
        fn drop(&mut self) {
            let _ = unsafe { self.0.Stop() };
        }
    }

    fn capture(
        stream: &Stream,
        active: impl Fn() -> bool,
        started: oneshot::Sender<()>,
    ) -> windows::core::Result<()> {
        // The COM interfaces never leave this worker. Release all interfaces
        // before uninitializing the apartment, including on error or cancellation.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
        let _apartment = Apartment;
        if stream.stopped() || !active() {
            return Ok(());
        }
        let devices: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
        // Only a shared loopback on a render endpoint is allowed. Never
        // substitute a recording endpoint when the playback device is missing.
        let device = unsafe { devices.GetDefaultAudioEndpoint(eRender, eMultimedia)? };
        let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None)? };
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_PCM as u16,
            nChannels: 2,
            nSamplesPerSec: RATE,
            nAvgBytesPerSec: RATE * FRAME_BYTES as u32,
            nBlockAlign: FRAME_BYTES as u16,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_LOOPBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                    | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                600_000, // 60 ms in 100 ns units
                0,
                &format,
                None,
            )?;
        }
        let reader: IAudioCaptureClient = unsafe { client.GetService()? };
        let capacity = unsafe { client.GetBufferSize()? };
        if stream.stopped() || !active() {
            return Ok(());
        }
        unsafe { client.Start()? };
        let _running = Running(client);
        if started.send(()).is_err() {
            return Ok(());
        }
        let mut pending = Vec::with_capacity(MAX_BYTES);
        let mut checked = Instant::now();
        while !stream.stopped() {
            if checked.elapsed() >= Duration::from_millis(100) {
                if !active() {
                    break;
                }
                checked = Instant::now();
            }
            // Bound drain work even if the endpoint continuously produces packets.
            for _ in 0..32 {
                if unsafe { reader.GetNextPacketSize()? } == 0 {
                    break;
                }
                let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0, 0);
                unsafe { reader.GetBuffer(&mut data, &mut frames, &mut flags, None, None)? };
                if frames == 0 {
                    break;
                }
                let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
                let valid = frames <= capacity && frames <= RATE && (silent || !data.is_null());
                if valid {
                    let size = frames as usize * FRAME_BYTES;
                    if silent {
                        append_latest(&mut pending, &[0; MAX_BYTES][..size.min(MAX_BYTES)]);
                    } else {
                        // GetBuffer owns this PCM until the matching ReleaseBuffer.
                        let bytes = unsafe { std::slice::from_raw_parts(data, size) };
                        append_latest(&mut pending, bytes);
                    }
                }
                unsafe { reader.ReleaseBuffer(frames)? };
                if !valid {
                    return Ok(());
                }
            }
            if !pending.is_empty() {
                stream.push(&pending);
                pending.clear();
            }
            std::thread::sleep(Duration::from_millis(12));
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn bounded_queue_keeps_the_newest_whole_stereo_frames() {
            let mut bytes = vec![1; MAX_BYTES - FRAME_BYTES];
            append_latest(&mut bytes, &[2; 2 * FRAME_BYTES]);
            assert_eq!(bytes.len(), MAX_BYTES);
            assert_eq!(&bytes[MAX_BYTES - 2 * FRAME_BYTES..], &[2; 2 * FRAME_BYTES]);
            let mut burst = vec![3; MAX_BYTES + FRAME_BYTES];
            burst[..FRAME_BYTES].fill(4);
            append_latest(&mut bytes, &burst);
            assert_eq!(bytes, vec![3; MAX_BYTES]);
        }

        #[tokio::test]
        async fn audio_is_bound_to_one_grant_window_and_generation() {
            let stream = Stream::new(1, "token".into());
            assert!(stream.matches(1, "token", stream.id));
            assert!(!stream.matches(2, "token", stream.id));
            assert!(!stream.matches(1, "other", stream.id));
            assert!(!stream.matches(1, "token", Uuid::new_v4()));
            stream.push(&[1; FRAME_BYTES]);
            assert_eq!(stream.next().await.unwrap(), vec![1; FRAME_BYTES]);
            stream.push(&[2; FRAME_BYTES]);
            stream.stop();
            stream.push(&[3; FRAME_BYTES]);
            assert!(stream.next().await.is_err());
            assert!(stream.queue().bytes.is_empty());
        }

        #[tokio::test]
        async fn audio_rejects_overlapping_reads_and_abandoned_consumers() {
            let stream = Stream::new(1, "token".into());
            let reading = stream.reading.try_lock().unwrap();
            assert!(stream.next().await.is_err());
            drop(reading);
            stream.queue().last_read = Instant::now() - IDLE_LIMIT;
            assert!(stream.stopped());
            assert!(stream.next().await.is_err());
        }
    }
}
