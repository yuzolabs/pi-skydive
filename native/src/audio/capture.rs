use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureMessage {
    Frame(Vec<i16>),
    Error(String),
    Closed,
}

pub trait AudioCapture: Send {
    fn recv_timeout(&mut self, timeout: Duration) -> Option<CaptureMessage>;
}

pub trait CaptureFactory: Send + Sync {
    fn devices(&self) -> Vec<AudioDeviceInfo>;
    fn open(&self, device_id: Option<&str>) -> Result<Box<dyn AudioCapture>, String>;
}

#[cfg(windows)]
mod windows_capture {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, Receiver};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use super::{AudioCapture, AudioDeviceInfo, CaptureFactory, CaptureMessage};
    use crate::audio::vad::FRAME_SAMPLES;

    type Hwavein = *mut c_void;

    struct SendHandle(Hwavein);

    // SAFETY: the device handle is only used from the capture thread that owns it.
    unsafe impl Send for SendHandle {}

    impl SendHandle {
        fn raw(&self) -> Hwavein {
            self.0
        }
    }
    type Uint = u32;
    type Mmresult = u32;

    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_MAPPER: Uint = 0xFFFF_FFFF;
    const CALLBACK_NULL: usize = 0;
    const WHDR_DONE: Uint = 0x0000_0001;
    const DRVM_MAPPER_PREFERRED_GET: Uint = 0x2015;
    const TARGET_SAMPLE_RATE: u32 = 16_000;
    const TARGET_CHANNELS: u16 = 1;
    const BUFFER_COUNT: usize = 4;
    const POLL_INTERVAL: Duration = Duration::from_millis(5);

    #[repr(C)]
    struct WaveFormatEx {
        w_format_tag: u16,
        n_channels: u16,
        n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32,
        n_block_align: u16,
        w_bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C)]
    struct WaveInCapsW {
        w_mid: u16,
        w_pid: u16,
        v_driver_version: u32,
        sz_pname: [u16; 32],
        w_channels: u16,
        w_reserved1: u16,
        dw_formats: u32,
        w_reserved2: u16,
        w_reserved3: u16,
    }

    #[repr(C)]
    struct WaveHdr {
        lp_data: usize,
        dw_buffer_length: u32,
        dw_bytes_recorded: u32,
        dw_user: usize,
        dw_flags: u32,
        dw_loops: u32,
        lp_next: usize,
        dw_reserved: usize,
    }

    #[link(name = "winmm")]
    unsafe extern "system" {
        fn waveInGetNumDevs() -> Uint;
        fn waveInGetDevCapsW(device_id: Uint, caps: *mut WaveInCapsW, size: Uint) -> Mmresult;
        fn waveInMessage(handle: Hwavein, msg: Uint, param1: usize, param2: usize) -> Mmresult;
        fn waveInOpen(
            handle: *mut Hwavein,
            device_id: Uint,
            format: *const WaveFormatEx,
            callback: usize,
            instance: usize,
            flags: Uint,
        ) -> Mmresult;
        fn waveInPrepareHeader(handle: Hwavein, header: *mut WaveHdr, size: Uint) -> Mmresult;
        fn waveInUnprepareHeader(handle: Hwavein, header: *mut WaveHdr, size: Uint) -> Mmresult;
        fn waveInAddBuffer(handle: Hwavein, header: *mut WaveHdr, size: Uint) -> Mmresult;
        fn waveInStart(handle: Hwavein) -> Mmresult;
        fn waveInStop(handle: Hwavein) -> Mmresult;
        fn waveInReset(handle: Hwavein) -> Mmresult;
        fn waveInClose(handle: Hwavein) -> Mmresult;
    }

    fn header_size() -> Uint {
        size_of::<WaveHdr>() as Uint
    }

    fn caps_name(device_id: Uint) -> Option<String> {
        let mut caps = WaveInCapsW {
            w_mid: 0,
            w_pid: 0,
            v_driver_version: 0,
            sz_pname: [0; 32],
            w_channels: 0,
            w_reserved1: 0,
            dw_formats: 0,
            w_reserved2: 0,
            w_reserved3: 0,
        };
        // SAFETY: `caps` is a valid writable WAVEINCAPSW buffer of the declared size.
        let result = unsafe {
            waveInGetDevCapsW(device_id, &raw mut caps, size_of::<WaveInCapsW>() as Uint)
        };
        if result != 0 {
            return None;
        }
        let end = caps
            .sz_pname
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(caps.sz_pname.len());
        Some(String::from_utf16_lossy(&caps.sz_pname[..end]))
    }

    fn preferred_device(count: Uint) -> Option<Uint> {
        let mut preferred: Uint = 0;
        let mut status: Uint = 0;
        // SAFETY: waveInMessage writes to the two provided UINT pointers for WAVE_MAPPER.
        let result = unsafe {
            waveInMessage(
                WAVE_MAPPER as usize as Hwavein,
                DRVM_MAPPER_PREFERRED_GET,
                (&raw mut preferred) as usize,
                (&raw mut status) as usize,
            )
        };
        if result == 0 && preferred < count {
            Some(preferred)
        } else {
            None
        }
    }

    pub fn enumerate_devices() -> Vec<AudioDeviceInfo> {
        // SAFETY: waveInGetNumDevs takes no pointers and returns the device count.
        let count = unsafe { waveInGetNumDevs() };
        let preferred = preferred_device(count);
        let mut devices = Vec::new();
        let mut default_assigned = false;
        for index in 0..count {
            let Some(name) = caps_name(index) else {
                continue;
            };
            let is_default = if let Some(preferred) = preferred {
                index == preferred
            } else {
                !default_assigned
            };
            if is_default {
                default_assigned = true;
            }
            devices.push(AudioDeviceInfo {
                id: format!("input:{index}"),
                name,
                is_default,
            });
        }
        if !default_assigned && let Some(first) = devices.first_mut() {
            first.is_default = true;
        }
        devices
    }

    struct CaptureBuffer {
        data: Box<[i16; FRAME_SAMPLES]>,
        header: Box<WaveHdr>,
    }

    impl CaptureBuffer {
        fn new() -> Self {
            let data = Box::new([0i16; FRAME_SAMPLES]);
            let header = Box::new(WaveHdr {
                lp_data: data.as_ptr() as usize,
                dw_buffer_length: (FRAME_SAMPLES * size_of::<i16>()) as u32,
                dw_bytes_recorded: 0,
                dw_user: 0,
                dw_flags: 0,
                dw_loops: 0,
                lp_next: 0,
                dw_reserved: 0,
            });
            Self { data, header }
        }
    }

    fn close_device(handle: Hwavein) {
        // SAFETY: `handle` is a device handle opened by waveInOpen.
        unsafe {
            let _ = waveInStop(handle);
            let _ = waveInReset(handle);
        }
    }

    fn unprepare_buffers(handle: Hwavein, buffers: &mut [CaptureBuffer]) {
        for buffer in buffers {
            // SAFETY: the header was prepared with waveInPrepareHeader for this device.
            unsafe {
                let _ = waveInUnprepareHeader(handle, buffer.header.as_mut(), header_size());
            }
        }
    }

    fn rearm_buffer(handle: Hwavein, buffer: &mut CaptureBuffer) -> Mmresult {
        // SAFETY: the header belongs to this device and the data buffer stays alive.
        unsafe {
            let result = waveInUnprepareHeader(handle, buffer.header.as_mut(), header_size());
            if result != 0 {
                return result;
            }
            buffer.header.dw_flags = 0;
            buffer.header.dw_bytes_recorded = 0;
            let prepared = waveInPrepareHeader(handle, buffer.header.as_mut(), header_size());
            if prepared != 0 {
                return prepared;
            }
            waveInAddBuffer(handle, buffer.header.as_mut(), header_size())
        }
    }

    pub struct WindowsCapture {
        receiver: Receiver<CaptureMessage>,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl AudioCapture for WindowsCapture {
        fn recv_timeout(&mut self, timeout: Duration) -> Option<CaptureMessage> {
            self.receiver.recv_timeout(timeout).ok()
        }
    }

    impl Drop for WindowsCapture {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn device_index(device_id: Option<&str>) -> Result<Uint, String> {
        let Some(id) = device_id else {
            return Ok(WAVE_MAPPER);
        };
        if id.is_empty() || id == "default" {
            return Ok(WAVE_MAPPER);
        }
        let index = id.strip_prefix("input:").unwrap_or(id);
        index
            .parse::<Uint>()
            .map_err(|_| format!("unknown audio device: {id}"))
    }

    fn open_device(device_id: Option<&str>) -> Result<WindowsCapture, String> {
        let device = device_index(device_id)?;
        let format = WaveFormatEx {
            w_format_tag: WAVE_FORMAT_PCM,
            n_channels: TARGET_CHANNELS,
            n_samples_per_sec: TARGET_SAMPLE_RATE,
            n_avg_bytes_per_sec: TARGET_SAMPLE_RATE * u32::from(TARGET_CHANNELS) * 2,
            n_block_align: TARGET_CHANNELS * 2,
            w_bits_per_sample: 16,
            cb_size: 0,
        };
        let mut handle: Hwavein = std::ptr::null_mut();
        // SAFETY: `format` is a valid WAVEFORMATEX and `handle` is a writable out pointer.
        let open_result = unsafe {
            waveInOpen(
                &raw mut handle,
                device,
                &raw const format,
                CALLBACK_NULL,
                0,
                0,
            )
        };
        if open_result != 0 {
            return Err(format!("waveInOpen failed with code {open_result}"));
        }

        let mut buffers: Vec<CaptureBuffer> =
            (0..BUFFER_COUNT).map(|_| CaptureBuffer::new()).collect();
        for buffer in &mut buffers {
            // SAFETY: the header is valid and `handle` is an open input device.
            let result = unsafe {
                let prepared = waveInPrepareHeader(handle, buffer.header.as_mut(), header_size());
                if prepared != 0 {
                    prepared
                } else {
                    waveInAddBuffer(handle, buffer.header.as_mut(), header_size())
                }
            };
            if result != 0 {
                unprepare_buffers(handle, &mut buffers);
                // SAFETY: `handle` is an open device handle that is no longer used.
                unsafe {
                    let _ = waveInClose(handle);
                }
                return Err(format!("waveInAddBuffer failed with code {result}"));
            }
        }
        // SAFETY: `handle` is an open input device with prepared buffers.
        let start_result = unsafe { waveInStart(handle) };
        if start_result != 0 {
            unprepare_buffers(handle, &mut buffers);
            // SAFETY: `handle` is an open device handle that is no longer used.
            unsafe {
                let _ = waveInClose(handle);
            }
            return Err(format!("waveInStart failed with code {start_result}"));
        }

        let (sender, receiver) = mpsc::channel::<CaptureMessage>();
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let send_handle = SendHandle(handle);
        let thread = thread::Builder::new()
            .name("skydive-audio-capture".to_string())
            .spawn(move || {
                loop {
                    if thread_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let mut progressed = false;
                    for buffer in &mut buffers {
                        let done = (buffer.header.dw_flags & WHDR_DONE) != 0;
                        if !done {
                            continue;
                        }
                        progressed = true;
                        let bytes = (buffer.header.dw_bytes_recorded as usize)
                            .min(FRAME_SAMPLES * size_of::<i16>());
                        let samples = bytes / size_of::<i16>();
                        let frame = buffer.data[..samples].to_vec();
                        if sender.send(CaptureMessage::Frame(frame)).is_err() {
                            thread_stop.store(true, Ordering::SeqCst);
                            break;
                        }
                        let result = rearm_buffer(send_handle.raw(), buffer);
                        if result != 0 {
                            let _ = sender.send(CaptureMessage::Error(format!(
                                "waveInAddBuffer failed with code {result}"
                            )));
                            thread_stop.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                    if !progressed {
                        thread::sleep(POLL_INTERVAL);
                    }
                }
                close_device(send_handle.raw());
                unprepare_buffers(send_handle.raw(), &mut buffers);
                // SAFETY: the capture loop owns the handle and closes it exactly once here.
                unsafe {
                    let _ = waveInClose(send_handle.raw());
                }
            })
            .map_err(|error| format!("failed to start audio capture thread: {error}"))?;

        Ok(WindowsCapture {
            receiver,
            stop,
            thread: Some(thread),
        })
    }

    #[derive(Default)]
    pub struct WindowsCaptureFactory;

    impl CaptureFactory for WindowsCaptureFactory {
        fn devices(&self) -> Vec<AudioDeviceInfo> {
            enumerate_devices()
        }

        fn open(&self, device_id: Option<&str>) -> Result<Box<dyn AudioCapture>, String> {
            open_device(device_id).map(|capture| Box::new(capture) as Box<dyn AudioCapture>)
        }
    }
}

#[cfg(windows)]
pub fn default_capture_factory() -> Arc<dyn CaptureFactory> {
    Arc::new(windows_capture::WindowsCaptureFactory)
}

#[cfg(not(windows))]
pub fn default_capture_factory() -> Arc<dyn CaptureFactory> {
    Arc::new(UnsupportedCaptureFactory)
}

#[cfg(not(windows))]
struct UnsupportedCaptureFactory;

#[cfg(not(windows))]
impl CaptureFactory for UnsupportedCaptureFactory {
    fn devices(&self) -> Vec<AudioDeviceInfo> {
        Vec::new()
    }

    fn open(&self, _device_id: Option<&str>) -> Result<Box<dyn AudioCapture>, String> {
        Err("audio capture requires Windows".to_string())
    }
}
