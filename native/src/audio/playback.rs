use std::sync::Arc;
use std::sync::atomic::AtomicBool;

pub trait AudioPlayer: Send + Sync {
    fn play(&self, pcm: &[i16], cancel: &Arc<AtomicBool>) -> Result<(), String>;
}

#[cfg(windows)]
mod windows_player {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;
    use std::time::Duration;

    use super::AudioPlayer;

    type Hwaveout = *mut c_void;
    type Uint = u32;
    type Mmresult = u32;

    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_MAPPER: Uint = 0xFFFF_FFFF;
    const CALLBACK_NULL: usize = 0;
    const WHDR_DONE: Uint = 0x0000_0001;
    const SAMPLE_RATE: u32 = 16_000;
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
        fn waveOutOpen(
            handle: *mut Hwaveout,
            device_id: Uint,
            format: *const WaveFormatEx,
            callback: usize,
            instance: usize,
            flags: Uint,
        ) -> Mmresult;
        fn waveOutPrepareHeader(handle: Hwaveout, header: *mut WaveHdr, size: Uint) -> Mmresult;
        fn waveOutUnprepareHeader(handle: Hwaveout, header: *mut WaveHdr, size: Uint) -> Mmresult;
        fn waveOutWrite(handle: Hwaveout, header: *mut WaveHdr, size: Uint) -> Mmresult;
        fn waveOutReset(handle: Hwaveout) -> Mmresult;
        fn waveOutClose(handle: Hwaveout) -> Mmresult;
    }

    fn header_size() -> Uint {
        size_of::<WaveHdr>() as Uint
    }

    pub struct WindowsPlayer;

    impl AudioPlayer for WindowsPlayer {
        fn play(&self, pcm: &[i16], cancel: &Arc<AtomicBool>) -> Result<(), String> {
            if pcm.is_empty() {
                return Ok(());
            }
            let format = WaveFormatEx {
                w_format_tag: WAVE_FORMAT_PCM,
                n_channels: 1,
                n_samples_per_sec: SAMPLE_RATE,
                n_avg_bytes_per_sec: SAMPLE_RATE * 2,
                n_block_align: 2,
                w_bits_per_sample: 16,
                cb_size: 0,
            };
            let mut handle: Hwaveout = std::ptr::null_mut();
            // SAFETY: `format` is a valid WAVEFORMATEX and `handle` is a writable out pointer.
            let open_result = unsafe {
                waveOutOpen(
                    &raw mut handle,
                    WAVE_MAPPER,
                    &raw const format,
                    CALLBACK_NULL,
                    0,
                    0,
                )
            };
            if open_result != 0 {
                return Err(format!("waveOutOpen failed with code {open_result}"));
            }
            let mut header = Box::new(WaveHdr {
                lp_data: pcm.as_ptr() as usize,
                dw_buffer_length: std::mem::size_of_val(pcm) as u32,
                dw_bytes_recorded: 0,
                dw_user: 0,
                dw_flags: 0,
                dw_loops: 0,
                lp_next: 0,
                dw_reserved: 0,
            });
            // SAFETY: `header` is valid and `handle` is an open output device.
            let prepare_result =
                unsafe { waveOutPrepareHeader(handle, header.as_mut(), header_size()) };
            if prepare_result != 0 {
                // SAFETY: `handle` is an open device handle.
                unsafe {
                    let _ = waveOutClose(handle);
                }
                return Err(format!(
                    "waveOutPrepareHeader failed with code {prepare_result}"
                ));
            }
            // SAFETY: the header was prepared for this device and the PCM slice stays alive.
            let write_result = unsafe { waveOutWrite(handle, header.as_mut(), header_size()) };
            if write_result != 0 {
                // SAFETY: the header was prepared and the device is open.
                unsafe {
                    let _ = waveOutUnprepareHeader(handle, header.as_mut(), header_size());
                    let _ = waveOutClose(handle);
                }
                return Err(format!("waveOutWrite failed with code {write_result}"));
            }
            loop {
                if cancel.load(Ordering::SeqCst) {
                    // SAFETY: `handle` is an open output device playing this header.
                    unsafe {
                        let _ = waveOutReset(handle);
                    }
                    break;
                }
                if (header.dw_flags & WHDR_DONE) != 0 {
                    break;
                }
                thread::sleep(POLL_INTERVAL);
            }
            // SAFETY: the header was prepared and is no longer queued after reset/done.
            unsafe {
                let _ = waveOutUnprepareHeader(handle, header.as_mut(), header_size());
                let _ = waveOutClose(handle);
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
pub fn default_audio_player() -> Arc<dyn AudioPlayer> {
    Arc::new(windows_player::WindowsPlayer)
}

#[cfg(not(windows))]
pub fn default_audio_player() -> Arc<dyn AudioPlayer> {
    Arc::new(UnsupportedPlayer)
}

#[cfg(not(windows))]
struct UnsupportedPlayer;

#[cfg(not(windows))]
impl AudioPlayer for UnsupportedPlayer {
    fn play(&self, _pcm: &[i16], _cancel: &Arc<AtomicBool>) -> Result<(), String> {
        Err("audio playback requires Windows".to_string())
    }
}
