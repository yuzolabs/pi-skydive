#![allow(non_snake_case)]

use std::ffi::c_void;
use std::mem::size_of;
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use super::{InputSink, MouseButton};

type Bool = i32;
type Hwnd = *mut c_void;

const INPUT_MOUSE: u32 = 0;
const INPUT_KEYBOARD: u32 = 1;
const KEYEVENTF_KEYUP: u32 = 0x0002;
const KEYEVENTF_UNICODE: u32 = 0x0004;
const MOUSEEVENTF_MOVE: u32 = 0x0001;
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x0020;
const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;
const MOUSEEVENTF_WHEEL: u32 = 0x0800;
const MOUSEEVENTF_HWHEEL: u32 = 0x1000;
const MOUSEEVENTF_ABSOLUTE: u32 = 0x8000;
const MOUSEEVENTF_VIRTUALDESK: u32 = 0x4000;
const SW_RESTORE: i32 = 9;
const MONITOR_POLL_MS: u64 = 20;
const GA_ROOT: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy)]
struct Point {
    x: i32,
    y: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MouseInput {
    dx: i32,
    dy: i32,
    mouse_data: u32,
    flags: u32,
    time: u32,
    extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KeyboardInput {
    vk: u16,
    scan: u16,
    flags: u32,
    time: u32,
    extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
union InputData {
    mouse: MouseInput,
    keyboard: KeyboardInput,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Input {
    kind: u32,
    data: InputData,
}

#[repr(C)]
struct LastInputInfo {
    cb_size: u32,
    dw_time: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct WinRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[link(name = "user32")]
unsafe extern "system" {
    fn SendInput(count: u32, inputs: *const Input, size: i32) -> u32;
    fn GetLastInputInfo(info: *mut LastInputInfo) -> Bool;
    fn GetSystemMetrics(index: i32) -> i32;
    fn SetForegroundWindow(hwnd: Hwnd) -> Bool;
    fn ShowWindow(hwnd: Hwnd, command: i32) -> Bool;
    fn IsIconic(hwnd: Hwnd) -> Bool;
    fn MoveWindow(hwnd: Hwnd, x: i32, y: i32, width: i32, height: i32, repaint: Bool) -> Bool;
    fn GetWindowRect(hwnd: Hwnd, rect: *mut WinRect) -> Bool;
    fn WindowFromPoint(point: Point) -> Hwnd;
    fn GetAncestor(hwnd: Hwnd, flags: u32) -> Hwnd;
    fn GetForegroundWindow() -> Hwnd;
}

struct MonitorState {
    enabled: bool,
    baseline_tick: u32,
    stop_reason: Option<&'static str>,
    thread_started: bool,
}

static MONITOR: OnceLock<Mutex<MonitorState>> = OnceLock::new();

fn monitor() -> &'static Mutex<MonitorState> {
    MONITOR.get_or_init(|| {
        Mutex::new(MonitorState {
            enabled: false,
            baseline_tick: 0,
            stop_reason: None,
            thread_started: false,
        })
    })
}

fn current_input_tick() -> u32 {
    let mut info = LastInputInfo {
        cb_size: size_of::<LastInputInfo>() as u32,
        dw_time: 0,
    };
    // SAFETY: `info` is a valid writable LastInputInfo with cbSize set.
    let ok = unsafe { GetLastInputInfo(&raw mut info) };
    if ok == 0 { 0 } else { info.dw_time }
}

pub fn enable_monitor() {
    let Ok(mut state) = monitor().lock() else {
        return;
    };
    if state.enabled {
        return;
    }
    state.enabled = true;
    state.baseline_tick = current_input_tick();
    state.stop_reason = None;
    if !state.thread_started {
        state.thread_started = true;
        let _ = thread::Builder::new()
            .name("skydive-input-monitor".to_string())
            .spawn(monitor_loop);
    }
}

pub fn disable_monitor() {
    if let Ok(mut state) = monitor().lock() {
        state.enabled = false;
    }
}

pub fn take_stop_reason() -> Option<&'static str> {
    let Ok(mut state) = monitor().lock() else {
        return None;
    };
    let reason = state.stop_reason.take();
    if reason.is_some() {
        state.enabled = false;
    }
    reason
}

pub fn stop_requested() -> bool {
    if super::emergency_stop_requested() || super::interrupt_requested() {
        return true;
    }
    match monitor().lock() {
        Ok(state) => state.stop_reason.is_some(),
        Err(_) => false,
    }
}

fn monitor_loop() {
    loop {
        thread::sleep(Duration::from_millis(MONITOR_POLL_MS));
        let Ok(mut state) = monitor().lock() else {
            return;
        };
        if !state.enabled || state.stop_reason.is_some() {
            continue;
        }
        let tick = current_input_tick();
        if tick != state.baseline_tick {
            state.stop_reason = Some("physical_takeover");
        }
    }
}

fn send_inputs(inputs: &[Input]) -> Result<(), String> {
    let Ok(mut state) = monitor().lock() else {
        return Err("input monitor lock is poisoned".to_string());
    };
    let sent = {
        // SAFETY: `inputs` points to `inputs.len()` initialized Input structures for the call.
        unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                size_of::<Input>() as i32,
            )
        }
    };
    if state.enabled {
        state.baseline_tick = current_input_tick();
    }
    if sent != inputs.len() as u32 {
        return Err("SendInput was blocked or partially rejected".to_string());
    }
    Ok(())
}

fn absolute_coordinates(x: i32, y: i32) -> (i32, i32) {
    // SAFETY: GetSystemMetrics only reads global desktop metrics for the given indices.
    let (virtual_x, virtual_y, virtual_width, virtual_height) = unsafe {
        (
            GetSystemMetrics(76),
            GetSystemMetrics(77),
            GetSystemMetrics(78),
            GetSystemMetrics(79),
        )
    };
    let width = if virtual_width > 1 {
        virtual_width - 1
    } else {
        1
    };
    let height = if virtual_height > 1 {
        virtual_height - 1
    } else {
        1
    };
    let normalized_x =
        ((i64::from(x - virtual_x) * 65535) / i64::from(width)).clamp(0, 65535) as i32;
    let normalized_y =
        ((i64::from(y - virtual_y) * 65535) / i64::from(height)).clamp(0, 65535) as i32;
    (normalized_x, normalized_y)
}

pub struct WindowsInputSink;

impl InputSink for WindowsInputSink {
    fn key_event(&mut self, vk: u16, up: bool) -> Result<(), String> {
        let input = Input {
            kind: INPUT_KEYBOARD,
            data: InputData {
                keyboard: KeyboardInput {
                    vk,
                    scan: 0,
                    flags: if up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    extra_info: 0,
                },
            },
        };
        send_inputs(&[input])
    }

    fn unicode_char(&mut self, unit: u16, up: bool) -> Result<(), String> {
        let input = Input {
            kind: INPUT_KEYBOARD,
            data: InputData {
                keyboard: KeyboardInput {
                    vk: 0,
                    scan: unit,
                    flags: KEYEVENTF_UNICODE | if up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    extra_info: 0,
                },
            },
        };
        send_inputs(&[input])
    }

    fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), String> {
        let (normalized_x, normalized_y) = absolute_coordinates(x, y);
        let input = Input {
            kind: INPUT_MOUSE,
            data: InputData {
                mouse: MouseInput {
                    dx: normalized_x,
                    dy: normalized_y,
                    mouse_data: 0,
                    flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    extra_info: 0,
                },
            },
        };
        send_inputs(&[input])
    }

    fn mouse_button(&mut self, button: MouseButton, down: bool) -> Result<(), String> {
        let flag = match (button, down) {
            (MouseButton::Left, true) => MOUSEEVENTF_LEFTDOWN,
            (MouseButton::Left, false) => MOUSEEVENTF_LEFTUP,
            (MouseButton::Right, true) => MOUSEEVENTF_RIGHTDOWN,
            (MouseButton::Right, false) => MOUSEEVENTF_RIGHTUP,
            (MouseButton::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
            (MouseButton::Middle, false) => MOUSEEVENTF_MIDDLEUP,
        };
        let input = Input {
            kind: INPUT_MOUSE,
            data: InputData {
                mouse: MouseInput {
                    dx: 0,
                    dy: 0,
                    mouse_data: 0,
                    flags: flag,
                    time: 0,
                    extra_info: 0,
                },
            },
        };
        send_inputs(&[input])
    }

    fn mouse_wheel(&mut self, delta_x: i32, delta_y: i32) -> Result<(), String> {
        let mut inputs = Vec::new();
        if delta_y != 0 {
            inputs.push(Input {
                kind: INPUT_MOUSE,
                data: InputData {
                    mouse: MouseInput {
                        dx: 0,
                        dy: 0,
                        mouse_data: delta_y as u32,
                        flags: MOUSEEVENTF_WHEEL,
                        time: 0,
                        extra_info: 0,
                    },
                },
            });
        }
        if delta_x != 0 {
            inputs.push(Input {
                kind: INPUT_MOUSE,
                data: InputData {
                    mouse: MouseInput {
                        dx: 0,
                        dy: 0,
                        mouse_data: delta_x as u32,
                        flags: MOUSEEVENTF_HWHEEL,
                        time: 0,
                        extra_info: 0,
                    },
                },
            });
        }
        if inputs.is_empty() {
            return Ok(());
        }
        send_inputs(&inputs)
    }

    fn focus_window(&mut self, hwnd: i64) -> Result<(), String> {
        let handle = hwnd as usize as Hwnd;
        // SAFETY: `handle` is a window handle supplied by the caller; user32 validates it.
        let focused = unsafe {
            if IsIconic(handle) != 0 {
                ShowWindow(handle, SW_RESTORE);
            }
            SetForegroundWindow(handle) != 0
        };
        if !focused {
            return Err(format!("window {hwnd} could not be focused"));
        }
        Ok(())
    }

    fn move_window(&mut self, hwnd: i64, x: i32, y: i32) -> Result<(), String> {
        let handle = hwnd as usize as Hwnd;
        let mut rect = WinRect::default();
        // SAFETY: `rect` is a valid writable WinRect and `handle` comes from the caller.
        let moved = unsafe {
            if GetWindowRect(handle, &raw mut rect) == 0 {
                return Err(format!("window {hwnd} is not available"));
            }
            let width = rect.right.saturating_sub(rect.left);
            let height = rect.bottom.saturating_sub(rect.top);
            MoveWindow(handle, x, y, width, height, 1) != 0
        };
        if !moved {
            return Err(format!("window {hwnd} could not be moved"));
        }
        Ok(())
    }

    fn resize_window(&mut self, hwnd: i64, width: i32, height: i32) -> Result<(), String> {
        let handle = hwnd as usize as Hwnd;
        let mut rect = WinRect::default();
        // SAFETY: `rect` is a valid writable WinRect and `handle` comes from the caller.
        let resized = unsafe {
            if GetWindowRect(handle, &raw mut rect) == 0 {
                return Err(format!("window {hwnd} is not available"));
            }
            MoveWindow(handle, rect.left, rect.top, width, height, 1) != 0
        };
        if !resized {
            return Err(format!("window {hwnd} could not be resized"));
        }
        Ok(())
    }

    fn check_pointer_target(&mut self, x: i32, y: i32, hwnd: i64) -> Result<(), String> {
        let point = Point { x, y };
        // SAFETY: WindowFromPoint accepts a POINT value and returns the window at that point or null.
        let under = unsafe { WindowFromPoint(point) };
        if under.is_null() {
            return Err("no window is under the pointer".to_string());
        }
        // SAFETY: GetAncestor accepts any HWND and returns the root ancestor or null.
        let root = unsafe { GetAncestor(under, GA_ROOT) };
        let root_value = if root.is_null() {
            under as usize as i64
        } else {
            root as usize as i64
        };
        if root_value != hwnd {
            return Err("pointer is over a different window".to_string());
        }
        Ok(())
    }

    fn ensure_foreground(&mut self, hwnd: i64) -> Result<(), String> {
        // SAFETY: GetForegroundWindow returns the foreground window or null.
        let foreground = unsafe { GetForegroundWindow() };
        if foreground as usize as i64 == hwnd {
            return Ok(());
        }
        self.focus_window(hwnd)?;
        // SAFETY: GetForegroundWindow returns the foreground window or null.
        let foreground = unsafe { GetForegroundWindow() };
        if foreground as usize as i64 != hwnd {
            return Err("target window is not in the foreground".to_string());
        }
        Ok(())
    }
}
