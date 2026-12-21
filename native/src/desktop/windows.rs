#![allow(non_snake_case)]

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::{null, null_mut};

use super::capture::CapturedImage;
use super::{DisplayInfo, Rect, WindowInfo, scale_percent_from_dpi, target_id_for_hwnd};

type Bool = i32;
type Dword = u32;
type Handle = *mut c_void;
type Hbitmap = *mut c_void;
type Hdc = *mut c_void;
type Hgdiobj = *mut c_void;
type Hmonitor = *mut c_void;
type Hwnd = *mut c_void;
type Lparam = isize;
type Uint = u32;

const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
const DWMWA_CLOAKED: u32 = 14;
const PW_RENDERFULLCONTENT: u32 = 2;
const DIB_RGB_COLORS: u32 = 0;
const SRCCOPY: u32 = 0x00CC_0020;
const MONITOR_DEFAULTTONEAREST: u32 = 2;
const MDT_EFFECTIVE_DPI: i32 = 0;
const MAX_CAPTURE_PIXELS: u64 = 2_000_000;
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: isize = -4;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct WinRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl From<WinRect> for Rect {
    fn from(rect: WinRect) -> Self {
        Rect::new(
            rect.left,
            rect.top,
            rect.right.saturating_sub(rect.left),
            rect.bottom.saturating_sub(rect.top),
        )
    }
}

#[repr(C)]
struct MonitorInfo {
    cbSize: u32,
    rcMonitor: WinRect,
    rcWork: WinRect,
    dwFlags: u32,
}

#[repr(C)]
struct BitmapInfoHeader {
    biSize: u32,
    biWidth: i32,
    biHeight: i32,
    biPlanes: u16,
    biBitCount: u16,
    biCompression: u32,
    biSizeImage: u32,
    biXPelsPerMeter: i32,
    biYPelsPerMeter: i32,
    biClrUsed: u32,
    biClrImportant: u32,
}

#[repr(C)]
struct BitmapInfo {
    bmiHeader: BitmapInfoHeader,
    bmiColors: [u32; 1],
}

type WndEnumProc = Option<unsafe extern "system" fn(Hwnd, Lparam) -> Bool>;
type MonitorEnumProc =
    Option<unsafe extern "system" fn(Hmonitor, Hdc, *mut WinRect, Lparam) -> Bool>;

#[link(name = "user32")]
unsafe extern "system" {
    fn EnumWindows(callback: WndEnumProc, lparam: Lparam) -> Bool;
    fn IsWindow(hwnd: Hwnd) -> Bool;
    fn IsWindowVisible(hwnd: Hwnd) -> Bool;
    fn IsIconic(hwnd: Hwnd) -> Bool;
    fn GetWindowTextLengthW(hwnd: Hwnd) -> i32;
    fn GetWindowTextW(hwnd: Hwnd, buffer: *mut u16, max_count: i32) -> i32;
    fn GetWindowThreadProcessId(hwnd: Hwnd, process_id: *mut u32) -> u32;
    fn GetWindowRect(hwnd: Hwnd, rect: *mut WinRect) -> Bool;
    fn GetDpiForWindow(hwnd: Hwnd) -> Uint;
    fn PrintWindow(hwnd: Hwnd, hdc: Hdc, flags: Uint) -> Bool;
    fn GetWindowDC(hwnd: Hwnd) -> Hdc;
    fn SetProcessDpiAwarenessContext(value: isize) -> Bool;
    fn SetProcessDPIAware() -> Bool;
    fn ReleaseDC(hwnd: Hwnd, hdc: Hdc) -> i32;
    fn MonitorFromWindow(hwnd: Hwnd, flags: u32) -> Hmonitor;
    fn GetMonitorInfoW(monitor: Hmonitor, info: *mut MonitorInfo) -> Bool;
    fn EnumDisplayMonitors(
        hdc: Hdc,
        clip: *const WinRect,
        callback: MonitorEnumProc,
        lparam: Lparam,
    ) -> Bool;
    fn GetSystemMetrics(index: i32) -> i32;
}

#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmGetWindowAttribute(
        hwnd: Hwnd,
        attribute: u32,
        value: *mut c_void,
        value_size: u32,
    ) -> i32;
}

#[link(name = "gdi32")]
unsafe extern "system" {
    fn CreateCompatibleDC(hdc: Hdc) -> Hdc;
    fn CreateDIBSection(
        hdc: Hdc,
        bitmap_info: *const BitmapInfo,
        usage: u32,
        bits: *mut *mut c_void,
        section: Handle,
        offset: u32,
    ) -> Hbitmap;
    fn SelectObject(hdc: Hdc, object: Hgdiobj) -> Hgdiobj;
    fn DeleteObject(object: Hgdiobj) -> Bool;
    fn DeleteDC(hdc: Hdc) -> Bool;
    fn BitBlt(
        destination: Hdc,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        source: Hdc,
        source_x: i32,
        source_y: i32,
        rop: u32,
    ) -> Bool;
}

#[link(name = "shcore")]
unsafe extern "system" {
    fn GetDpiForMonitor(monitor: Hmonitor, dpi_type: i32, dpi_x: *mut u32, dpi_y: *mut u32) -> i32;
}

struct EnumWindowsContext {
    handles: Vec<Hwnd>,
}

unsafe extern "system" fn enum_windows_proc(hwnd: Hwnd, lparam: Lparam) -> Bool {
    // SAFETY: `lparam` is the pointer to EnumWindowsContext passed by list_window_handles,
    // which stays alive and exclusively borrowed for the duration of EnumWindows.
    let context = unsafe { &mut *(lparam as *mut EnumWindowsContext) };
    context.handles.push(hwnd);
    1
}

fn list_window_handles() -> Vec<Hwnd> {
    let mut context = EnumWindowsContext {
        handles: Vec::new(),
    };
    // SAFETY: EnumWindows invokes the callback synchronously with the pointer we pass,
    // and the callback only pushes into the vector owned by this stack frame.
    unsafe {
        EnumWindows(Some(enum_windows_proc), (&raw mut context) as Lparam);
    }
    context.handles
}

fn window_text(hwnd: Hwnd) -> String {
    // SAFETY: `hwnd` comes from EnumWindows or a caller-validated window handle.
    let length = unsafe { GetWindowTextLengthW(hwnd) };
    if length <= 0 {
        return String::new();
    }
    let mut buffer = vec![0u16; length as usize + 1];
    // SAFETY: `buffer` has room for `length + 1` UTF-16 code units, matching the API contract.
    let copied = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), length + 1) };
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buffer[..copied as usize])
}

fn window_rect(hwnd: Hwnd) -> Option<Rect> {
    let mut rect = WinRect::default();
    // SAFETY: `rect` is a valid writable WinRect for the duration of the call.
    let ok = unsafe { GetWindowRect(hwnd, &raw mut rect) };
    if ok == 0 {
        return None;
    }
    let converted = Rect::from(rect);
    (!converted.is_empty()).then_some(converted)
}

fn dwm_frame_bounds(hwnd: Hwnd) -> Option<Rect> {
    let mut rect = WinRect::default();
    // SAFETY: `rect` is a valid writable WinRect and its size is passed to the API.
    let status = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&raw mut rect).cast::<c_void>(),
            size_of::<WinRect>() as u32,
        )
    };
    if status != 0 {
        return None;
    }
    let converted = Rect::from(rect);
    (!converted.is_empty()).then_some(converted)
}

fn is_cloaked(hwnd: Hwnd) -> bool {
    let mut cloaked: Dword = 0;
    // SAFETY: `cloaked` is a valid writable Dword of the declared size.
    let status = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&raw mut cloaked).cast::<c_void>(),
            size_of::<Dword>() as u32,
        )
    };
    status == 0 && cloaked != 0
}

fn dpi_for_hwnd(hwnd: Hwnd) -> u32 {
    // SAFETY: `hwnd` is a valid window handle from enumeration or validation.
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi == 0 { 96 } else { dpi }
}

fn describe_window(hwnd: Hwnd) -> Option<WindowInfo> {
    // SAFETY: `hwnd` is checked by IsWindow before any other call uses it.
    if unsafe { IsWindow(hwnd) } == 0 {
        return None;
    }
    let mut process_id: u32 = 0;
    // SAFETY: `process_id` is a valid writable u32 for the duration of the call.
    unsafe {
        GetWindowThreadProcessId(hwnd, &raw mut process_id);
    }
    let bounds = dwm_frame_bounds(hwnd).or_else(|| window_rect(hwnd))?;
    // SAFETY: `hwnd` is a valid window handle.
    let visible = unsafe { IsWindowVisible(hwnd) } != 0;
    // SAFETY: `hwnd` is a valid window handle.
    let minimized = unsafe { IsIconic(hwnd) } != 0;
    let handle_value = hwnd as usize as i64;
    Some(WindowInfo {
        target_id: target_id_for_hwnd(handle_value),
        hwnd: handle_value,
        pid: process_id,
        title: window_text(hwnd),
        bounds,
        dpi: dpi_for_hwnd(hwnd),
        visible,
        minimized,
    })
}

pub fn list_windows() -> Result<Vec<WindowInfo>, String> {
    let mut windows = Vec::new();
    for hwnd in list_window_handles() {
        // SAFETY: `hwnd` comes from EnumWindows and is a valid top-level window handle.
        if unsafe { IsWindowVisible(hwnd) } == 0 || is_cloaked(hwnd) {
            continue;
        }
        let Some(info) = describe_window(hwnd) else {
            continue;
        };
        if info.title.trim().is_empty() {
            continue;
        }
        windows.push(info);
    }
    Ok(windows)
}

pub fn get_window(hwnd: i64) -> Result<WindowInfo, String> {
    let handle = hwnd as usize as Hwnd;
    describe_window(handle).ok_or_else(|| format!("window {hwnd} is not available"))
}

pub fn is_window(hwnd: i64) -> bool {
    let handle = hwnd as usize as Hwnd;
    // SAFETY: `handle` is a window handle supplied by the caller; IsWindow accepts any value.
    unsafe { IsWindow(handle) != 0 }
}

pub fn init_process_dpi_awareness() {
    // SAFETY: called once at process start before any window or display query.
    let applied =
        unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    if applied == 0 {
        // SAFETY: fallback for Windows versions without per-monitor V2 awareness.
        unsafe {
            SetProcessDPIAware();
        }
    }
}

pub fn window_bounds(hwnd: i64) -> Option<Rect> {
    let handle = hwnd as usize as Hwnd;
    // SAFETY: `handle` is validated before use; IsWindow tolerates stale handles.
    if unsafe { IsWindow(handle) } == 0 {
        return None;
    }
    // SAFETY: `handle` is a valid window handle.
    let visible = unsafe { IsWindowVisible(handle) } != 0;
    // SAFETY: `handle` is a valid window handle.
    let minimized = unsafe { IsIconic(handle) } != 0;
    if !visible || minimized || is_cloaked(handle) {
        return None;
    }
    dwm_frame_bounds(handle).or_else(|| window_rect(handle))
}

pub fn monitor_bounds_for_window(hwnd: i64) -> Option<Rect> {
    let handle = hwnd as usize as Hwnd;
    // SAFETY: MonitorFromWindow accepts any handle and returns a monitor or null.
    let monitor = unsafe { MonitorFromWindow(handle, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_null() {
        return None;
    }
    let mut info = MonitorInfo {
        cbSize: size_of::<MonitorInfo>() as u32,
        rcMonitor: WinRect::default(),
        rcWork: WinRect::default(),
        dwFlags: 0,
    };
    // SAFETY: `info` is initialized with its own size and is writable for the call.
    if unsafe { GetMonitorInfoW(monitor, &raw mut info) } == 0 {
        return None;
    }
    let converted = Rect::from(info.rcMonitor);
    (!converted.is_empty()).then_some(converted)
}

pub fn capture_window(hwnd: i64) -> Result<CapturedImage, String> {
    let handle = hwnd as usize as Hwnd;
    // SAFETY: `handle` is checked before capture.
    if unsafe { IsWindow(handle) } == 0 {
        return Err(format!("window {hwnd} is not available"));
    }
    let bounds =
        window_rect(handle).ok_or_else(|| format!("window {hwnd} has no usable bounds"))?;
    let width = bounds.width;
    let height = bounds.height;
    if width <= 0 || height <= 0 {
        return Err(format!("window {hwnd} has an empty capture area"));
    }
    if width as u64 * height as u64 > MAX_CAPTURE_PIXELS {
        return Err(format!("window {hwnd} is too large to capture"));
    }

    // SAFETY: `handle` is a valid window handle, and GetWindowDC returns a DC or null.
    let window_dc = unsafe { GetWindowDC(handle) };
    if window_dc.is_null() {
        return Err(format!("cannot acquire a device context for window {hwnd}"));
    }

    let bitmap_info = BitmapInfo {
        bmiHeader: BitmapInfoHeader {
            biSize: size_of::<BitmapInfoHeader>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        },
        bmiColors: [0],
    };

    // SAFETY: `window_dc` is a valid device context from GetWindowDC.
    let memory_dc = unsafe { CreateCompatibleDC(window_dc) };
    if memory_dc.is_null() {
        // SAFETY: `window_dc` was obtained from GetWindowDC for the same handle.
        unsafe { ReleaseDC(handle, window_dc) };
        return Err("cannot create a compatible device context".to_string());
    }

    let mut bits: *mut c_void = null_mut();
    // SAFETY: `memory_dc` is valid and `bitmap_info`/`bits` outlive the call.
    let bitmap = unsafe {
        CreateDIBSection(
            memory_dc,
            &raw const bitmap_info,
            DIB_RGB_COLORS,
            &raw mut bits,
            null_mut(),
            0,
        )
    };
    if bitmap.is_null() || bits.is_null() {
        // SAFETY: cleanup of the two handles we created above.
        unsafe {
            DeleteDC(memory_dc);
            ReleaseDC(handle, window_dc);
        }
        return Err("cannot create a DIB section for capture".to_string());
    }

    // SAFETY: both handles are valid and the returned old object is restored below.
    let previous = unsafe { SelectObject(memory_dc, bitmap) };
    // SAFETY: both DCs are valid; PrintWindow writes into `memory_dc` without changing focus.
    let mut printed = unsafe { PrintWindow(handle, memory_dc, PW_RENDERFULLCONTENT) };
    if printed == 0 {
        // SAFETY: fallback path uses valid DCs and dimensions.
        printed = unsafe { BitBlt(memory_dc, 0, 0, width, height, window_dc, 0, 0, SRCCOPY) };
    }
    if printed == 0 {
        // SAFETY: restore selection and release every handle created in this function.
        unsafe {
            SelectObject(memory_dc, previous);
            DeleteObject(bitmap);
            DeleteDC(memory_dc);
            ReleaseDC(handle, window_dc);
        }
        return Err(format!("window {hwnd} could not be captured"));
    }

    let byte_len = width as usize * height as usize * 4;
    let mut pixels = vec![0u8; byte_len];
    // SAFETY: `bits` points to a DIB section of `width * height * 4` bytes that we own.
    unsafe {
        std::ptr::copy_nonoverlapping(bits.cast::<u8>(), pixels.as_mut_ptr(), byte_len);
    }

    // SAFETY: restore the previous GDI object and release every handle created above.
    unsafe {
        SelectObject(memory_dc, previous);
        DeleteObject(bitmap);
        DeleteDC(memory_dc);
        ReleaseDC(handle, window_dc);
    }

    CapturedImage::new(width as u32, height as u32, pixels)
}

struct EnumMonitorsContext {
    handles: Vec<Hmonitor>,
}

unsafe extern "system" fn enum_monitors_proc(
    monitor: Hmonitor,
    _hdc: Hdc,
    _clip: *mut WinRect,
    lparam: Lparam,
) -> Bool {
    // SAFETY: `lparam` is the pointer to EnumMonitorsContext passed by list_displays,
    // which stays alive and exclusively borrowed for the duration of EnumDisplayMonitors.
    let context = unsafe { &mut *(lparam as *mut EnumMonitorsContext) };
    context.handles.push(monitor);
    1
}

pub fn list_displays() -> Result<Vec<DisplayInfo>, String> {
    let mut context = EnumMonitorsContext {
        handles: Vec::new(),
    };
    // SAFETY: EnumDisplayMonitors invokes the callback synchronously with the pointer we pass.
    unsafe {
        EnumDisplayMonitors(
            null_mut(),
            null(),
            Some(enum_monitors_proc),
            (&raw mut context) as Lparam,
        );
    }
    let mut displays = Vec::with_capacity(context.handles.len());
    for (index, monitor) in context.handles.into_iter().enumerate() {
        let mut info = MonitorInfo {
            cbSize: size_of::<MonitorInfo>() as u32,
            rcMonitor: WinRect::default(),
            rcWork: WinRect::default(),
            dwFlags: 0,
        };
        // SAFETY: `info` is initialized with its own size and is writable for the call.
        if unsafe { GetMonitorInfoW(monitor, &raw mut info) } == 0 {
            continue;
        }
        let mut dpi_x: u32 = 0;
        let mut dpi_y: u32 = 0;
        // SAFETY: `monitor` comes from EnumDisplayMonitors and both out pointers are valid.
        let status =
            unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &raw mut dpi_x, &raw mut dpi_y) };
        let dpi = if status == 0 && dpi_x != 0 { dpi_x } else { 96 };
        displays.push(DisplayInfo {
            id: format!("display:{index}"),
            bounds: Rect::from(info.rcMonitor),
            work_area: Rect::from(info.rcWork),
            dpi,
            scale_percent: scale_percent_from_dpi(dpi),
        });
    }
    Ok(displays)
}

pub fn work_area_for_window(hwnd: i64) -> Rect {
    let handle = hwnd as usize as Hwnd;
    // SAFETY: MonitorFromWindow accepts any handle and returns a monitor handle or null.
    let monitor = unsafe { MonitorFromWindow(handle, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_null() {
        return virtual_screen_bounds();
    }
    let mut info = MonitorInfo {
        cbSize: size_of::<MonitorInfo>() as u32,
        rcMonitor: WinRect::default(),
        rcWork: WinRect::default(),
        dwFlags: 0,
    };
    // SAFETY: `info` is initialized with its own size and is writable for the call.
    if unsafe { GetMonitorInfoW(monitor, &raw mut info) } == 0 {
        return virtual_screen_bounds();
    }
    Rect::from(info.rcWork)
}

pub fn virtual_screen_bounds() -> Rect {
    // SAFETY: GetSystemMetrics only reads global desktop metrics for the given indices.
    let (x, y, width, height) = unsafe {
        (
            GetSystemMetrics(76),
            GetSystemMetrics(77),
            GetSystemMetrics(78),
            GetSystemMetrics(79),
        )
    };
    if width <= 0 || height <= 0 {
        return Rect::new(0, 0, 1920, 1080);
    }
    Rect::new(x, y, width, height)
}

#[cfg(test)]
mod tests {
    use super::{list_windows, virtual_screen_bounds};

    #[test]
    fn enumerates_windows_without_failing() {
        let windows = list_windows().expect("window enumeration");
        for window in &windows {
            assert!(window.hwnd != 0);
            assert!(window.target_id.starts_with("window:"));
            assert!(window.dpi >= 48);
            assert!(!window.bounds.is_empty());
        }
    }

    #[test]
    fn virtual_screen_has_a_usable_area() {
        let bounds = virtual_screen_bounds();
        assert!(!bounds.is_empty());
        assert!(bounds.width > 0 && bounds.height > 0);
    }
}
