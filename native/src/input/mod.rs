use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};

use crate::desktop;
use crate::ipc::json::{JsonObject, JsonValue};
use crate::uia::observation::Observation;

#[cfg(windows)]
pub mod windows;

#[cfg(windows)]
pub fn disable_monitor() {
    windows::disable_monitor();
}

#[cfg(not(windows))]
pub fn disable_monitor() {}

#[cfg(windows)]
pub fn take_stop_reason() -> Option<&'static str> {
    windows::take_stop_reason()
}

#[cfg(not(windows))]
pub fn take_stop_reason() -> Option<&'static str> {
    None
}

static EMERGENCY_STOP: AtomicBool = AtomicBool::new(false);

pub fn request_emergency_stop() {
    EMERGENCY_STOP.store(true, Ordering::SeqCst);
}

#[cfg(windows)]
pub fn emergency_stop_requested() -> bool {
    EMERGENCY_STOP.load(Ordering::SeqCst)
}

pub fn take_emergency_stop() -> bool {
    EMERGENCY_STOP.swap(false, Ordering::SeqCst)
}

static INTERRUPT_REQUESTED: AtomicBool = AtomicBool::new(false);

pub fn request_interrupt() {
    INTERRUPT_REQUESTED.store(true, Ordering::SeqCst);
}

pub fn interrupt_requested() -> bool {
    INTERRUPT_REQUESTED.load(Ordering::SeqCst)
}

pub fn take_interrupt() -> bool {
    INTERRUPT_REQUESTED.swap(false, Ordering::SeqCst)
}

const MAX_TEXT_CHARS: usize = 10_000;
const MAX_KEY_COUNT: usize = 16;
const MAX_SCROLL_AMOUNT: i32 = 1_000;
const MAX_WINDOW_SIZE: i32 = 16_384;
const DRAG_STEPS: i32 = 8;
const VK_RETURN: u16 = 0x0D;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputAction {
    MouseMove {
        x: Option<i32>,
        y: Option<i32>,
        element_id: Option<String>,
    },
    Click {
        x: Option<i32>,
        y: Option<i32>,
        element_id: Option<String>,
        button: MouseButton,
        count: u8,
    },
    Drag {
        from_x: i32,
        from_y: i32,
        to_x: i32,
        to_y: i32,
        button: MouseButton,
    },
    Scroll {
        x: Option<i32>,
        y: Option<i32>,
        element_id: Option<String>,
        horizontal: bool,
        amount: i32,
    },
    Text {
        text: String,
    },
    Key {
        keys: Vec<String>,
    },
    WindowFocus,
    WindowMove {
        x: i32,
        y: i32,
    },
    WindowResize {
        width: i32,
        height: i32,
    },
}

pub trait InputSink {
    fn key_event(&mut self, vk: u16, up: bool) -> Result<(), String>;
    fn unicode_char(&mut self, unit: u16, up: bool) -> Result<(), String>;
    fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), String>;
    fn mouse_button(&mut self, button: MouseButton, down: bool) -> Result<(), String>;
    fn mouse_wheel(&mut self, delta_x: i32, delta_y: i32) -> Result<(), String>;
    fn focus_window(&mut self, hwnd: i64) -> Result<(), String>;
    fn move_window(&mut self, hwnd: i64, x: i32, y: i32) -> Result<(), String>;
    fn resize_window(&mut self, hwnd: i64, width: i32, height: i32) -> Result<(), String>;
    fn check_pointer_target(&mut self, x: i32, y: i32, hwnd: i64) -> Result<(), String>;
    fn ensure_foreground(&mut self, hwnd: i64) -> Result<(), String>;
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct InputState {
    pressed_keys: Vec<u16>,
    pressed_buttons: Vec<MouseButton>,
}

impl InputState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn key_down(&mut self, vk: u16) {
        if !self.pressed_keys.contains(&vk) {
            self.pressed_keys.push(vk);
        }
    }

    pub fn key_up(&mut self, vk: u16) {
        self.pressed_keys.retain(|pressed| *pressed != vk);
    }

    pub fn button_down(&mut self, button: MouseButton) {
        if !self.pressed_buttons.contains(&button) {
            self.pressed_buttons.push(button);
        }
    }

    pub fn button_up(&mut self, button: MouseButton) {
        self.pressed_buttons.retain(|pressed| *pressed != button);
    }

    #[cfg(test)]
    pub fn pressed_keys(&self) -> &[u16] {
        &self.pressed_keys
    }

    #[cfg(test)]
    pub fn pressed_buttons(&self) -> &[MouseButton] {
        &self.pressed_buttons
    }

    pub fn release_all<S: InputSink>(&mut self, sink: &mut S) {
        let buttons = std::mem::take(&mut self.pressed_buttons);
        for button in buttons {
            let _ = sink.mouse_button(button, false);
        }
        let keys = std::mem::take(&mut self.pressed_keys);
        for vk in keys.into_iter().rev() {
            let _ = sink.key_event(vk, true);
        }
    }
}

#[cfg(windows)]
static INPUT_STATE: OnceLock<Mutex<InputState>> = OnceLock::new();

#[cfg(windows)]
pub fn input_state() -> &'static Mutex<InputState> {
    INPUT_STATE.get_or_init(|| Mutex::new(InputState::new()))
}

#[cfg(windows)]
pub fn release_pressed() {
    let Ok(mut state) = input_state().lock() else {
        return;
    };
    let mut sink = windows::WindowsInputSink;
    state.release_all(&mut sink);
}

#[cfg(not(windows))]
pub fn release_pressed() {}

pub fn parse_action(params: &JsonObject) -> Result<InputAction, String> {
    let action = string_param(params, "action").ok_or_else(|| "action is required".to_string())?;
    match action {
        "mouse_move" => {
            let (x, y, element_id) = optional_point(params)?;
            if x.is_none() && element_id.is_none() {
                return Err("mouse_move requires x and y or element_id".to_string());
            }
            Ok(InputAction::MouseMove { x, y, element_id })
        }
        "click" | "element_click" => {
            let (x, y, element_id) = optional_point(params)?;
            if action == "element_click" && element_id.is_none() {
                return Err("element_click requires element_id".to_string());
            }
            if x.is_none() && element_id.is_none() {
                return Err("click requires x and y or element_id".to_string());
            }
            let button = match string_param(params, "button") {
                None | Some("left") => MouseButton::Left,
                Some("right") => MouseButton::Right,
                Some("middle") => MouseButton::Middle,
                Some(other) => return Err(format!("unsupported mouse button: {other}")),
            };
            let count = match integer_param(params, "count") {
                None => 1,
                Some(1) => 1,
                Some(2) => 2,
                Some(3) => 3,
                Some(other) => return Err(format!("unsupported click count: {other}")),
            };
            Ok(InputAction::Click {
                x,
                y,
                element_id,
                button,
                count,
            })
        }
        "drag" => {
            let from_x = required_i32(params, "from_x")?;
            let from_y = required_i32(params, "from_y")?;
            let to_x = required_i32(params, "to_x")?;
            let to_y = required_i32(params, "to_y")?;
            let button = match string_param(params, "button") {
                None | Some("left") => MouseButton::Left,
                Some("right") => MouseButton::Right,
                Some("middle") => MouseButton::Middle,
                Some(other) => return Err(format!("unsupported mouse button: {other}")),
            };
            Ok(InputAction::Drag {
                from_x,
                from_y,
                to_x,
                to_y,
                button,
            })
        }
        "scroll" => {
            let (x, y, element_id) = optional_point(params)?;
            let horizontal = match string_param(params, "direction") {
                None | Some("vertical") => false,
                Some("horizontal") => true,
                Some(other) => return Err(format!("unsupported scroll direction: {other}")),
            };
            let amount = required_i32(params, "amount")?;
            if amount == 0 || amount.abs() > MAX_SCROLL_AMOUNT {
                return Err("scroll amount is out of range".to_string());
            }
            Ok(InputAction::Scroll {
                x,
                y,
                element_id,
                horizontal,
                amount,
            })
        }
        "text" => {
            let text = string_param(params, "text")
                .ok_or_else(|| "text is required".to_string())?
                .to_string();
            if text.is_empty() {
                return Err("text must not be empty".to_string());
            }
            if text.chars().count() > MAX_TEXT_CHARS {
                return Err("text is too long".to_string());
            }
            Ok(InputAction::Text { text })
        }
        "key" => {
            let Some(JsonValue::Array(values)) = params.get("keys") else {
                return Err("keys is required".to_string());
            };
            if values.is_empty() || values.len() > MAX_KEY_COUNT {
                return Err("keys must contain between 1 and 16 entries".to_string());
            }
            let mut keys = Vec::with_capacity(values.len());
            for value in values {
                let JsonValue::String(name) = value else {
                    return Err("keys must be strings".to_string());
                };
                if virtual_key(name).is_none() {
                    return Err(format!("unsupported key: {name}"));
                }
                keys.push(name.clone());
            }
            if is_blocked_key_combo(&keys) {
                return Err("key combination is not allowed".to_string());
            }
            Ok(InputAction::Key { keys })
        }
        "window_focus" => Ok(InputAction::WindowFocus),
        "window_move" => Ok(InputAction::WindowMove {
            x: required_i32(params, "x")?,
            y: required_i32(params, "y")?,
        }),
        "window_resize" => {
            let width = required_i32(params, "width")?;
            let height = required_i32(params, "height")?;
            if !(1..=MAX_WINDOW_SIZE).contains(&width) || !(1..=MAX_WINDOW_SIZE).contains(&height) {
                return Err("window size is out of range".to_string());
            }
            Ok(InputAction::WindowResize { width, height })
        }
        other => Err(format!("unsupported desktop action: {other}")),
    }
}

fn is_blocked_key_combo(keys: &[String]) -> bool {
    let normalized: Vec<String> = keys
        .iter()
        .map(|key| key.trim().to_ascii_uppercase())
        .collect();
    let has = |name: &str| normalized.iter().any(|key| key == name);
    if has("WIN") || has("SUPER") || has("META") {
        return true;
    }
    if has("ALT") && (has("TAB") || has("ESC") || has("ESCAPE") || has("F4")) {
        return true;
    }
    has("CTRL") && has("SHIFT") && (has("ESC") || has("ESCAPE"))
}

pub fn virtual_key(name: &str) -> Option<u16> {
    let normalized = name.trim().to_ascii_uppercase();
    let special = match normalized.as_str() {
        "CTRL" | "CONTROL" => Some(0x11),
        "SHIFT" => Some(0x10),
        "ALT" => Some(0x12),
        "ENTER" | "RETURN" => Some(VK_RETURN),
        "ESC" | "ESCAPE" => Some(0x1B),
        "TAB" => Some(0x09),
        "SPACE" => Some(0x20),
        "BACKSPACE" | "BACK" => Some(0x08),
        "DELETE" | "DEL" => Some(0x2E),
        "INSERT" | "INS" => Some(0x2D),
        "HOME" => Some(0x24),
        "END" => Some(0x23),
        "PAGEUP" | "PGUP" => Some(0x21),
        "PAGEDOWN" | "PGDN" => Some(0x22),
        "UP" | "ARROWUP" => Some(0x26),
        "DOWN" | "ARROWDOWN" => Some(0x28),
        "LEFT" | "ARROWLEFT" => Some(0x25),
        "RIGHT" | "ARROWRIGHT" => Some(0x27),
        "PRINTSCREEN" => Some(0x2C),
        "PAUSE" => Some(0x13),
        "CAPSLOCK" => Some(0x14),
        "-" => Some(0xBD),
        "=" => Some(0xBB),
        "[" => Some(0xDB),
        "]" => Some(0xDD),
        "\\" => Some(0xDC),
        ";" => Some(0xBA),
        "'" => Some(0xDE),
        "," => Some(0xBC),
        "." => Some(0xBE),
        "/" => Some(0xBF),
        "`" => Some(0xC0),
        _ => None,
    };
    if special.is_some() {
        return special;
    }
    if normalized.len() == 1 {
        let character = normalized.chars().next()?;
        if character.is_ascii_uppercase() || character.is_ascii_digit() {
            return Some(character as u16);
        }
    }
    if let Some(rest) = normalized.strip_prefix('F')
        && let Ok(number) = rest.parse::<u16>()
        && (1..=24).contains(&number)
    {
        return Some(0x70 + number - 1);
    }
    None
}

pub fn execute_action_with<S: InputSink>(
    action: &InputAction,
    observation: Option<&Observation>,
    target_hwnd: i64,
    target_bounds: desktop::Rect,
    state: &mut InputState,
    sink: &mut S,
    should_stop: &dyn Fn() -> bool,
) -> Result<(), String> {
    if should_stop() {
        state.release_all(sink);
        return Err("stopped".to_string());
    }
    let outcome = run_action(
        action,
        observation,
        target_hwnd,
        target_bounds,
        state,
        sink,
        should_stop,
    );
    if outcome.is_err() {
        state.release_all(sink);
    }
    outcome
}

fn check_stop(should_stop: &dyn Fn() -> bool) -> Result<(), String> {
    if should_stop() {
        Err("stopped".to_string())
    } else {
        Ok(())
    }
}

fn run_action<S: InputSink>(
    action: &InputAction,
    observation: Option<&Observation>,
    target_hwnd: i64,
    target_bounds: desktop::Rect,
    state: &mut InputState,
    sink: &mut S,
    should_stop: &dyn Fn() -> bool,
) -> Result<(), String> {
    match action {
        InputAction::MouseMove { x, y, element_id } => {
            let (point_x, point_y) =
                resolve_point(*x, *y, element_id.as_deref(), observation, target_bounds)?;
            sink.check_pointer_target(point_x, point_y, target_hwnd)?;
            sink.mouse_move(point_x, point_y)
        }
        InputAction::Click {
            x,
            y,
            element_id,
            button,
            count,
        } => {
            let (point_x, point_y) =
                resolve_point(*x, *y, element_id.as_deref(), observation, target_bounds)?;
            sink.check_pointer_target(point_x, point_y, target_hwnd)?;
            sink.mouse_move(point_x, point_y)?;
            for index in 0..*count {
                check_stop(should_stop)?;
                sink.check_pointer_target(point_x, point_y, target_hwnd)?;
                state.button_down(*button);
                sink.mouse_button(*button, true)?;
                check_stop(should_stop)?;
                sink.mouse_button(*button, false)?;
                state.button_up(*button);
                if index + 1 < *count {
                    check_stop(should_stop)?;
                }
            }
            Ok(())
        }
        InputAction::Drag {
            from_x,
            from_y,
            to_x,
            to_y,
            button,
        } => {
            validate_point(*from_x, *from_y, target_bounds)?;
            validate_point(*to_x, *to_y, target_bounds)?;
            sink.check_pointer_target(*from_x, *from_y, target_hwnd)?;
            sink.check_pointer_target(*to_x, *to_y, target_hwnd)?;
            sink.mouse_move(*from_x, *from_y)?;
            check_stop(should_stop)?;
            state.button_down(*button);
            sink.mouse_button(*button, true)?;
            for step in 1..=DRAG_STEPS {
                check_stop(should_stop)?;
                let x = from_x + (to_x - from_x) * step / DRAG_STEPS;
                let y = from_y + (to_y - from_y) * step / DRAG_STEPS;
                sink.check_pointer_target(x, y, target_hwnd)?;
                sink.mouse_move(x, y)?;
            }
            check_stop(should_stop)?;
            sink.mouse_button(*button, false)?;
            state.button_up(*button);
            Ok(())
        }
        InputAction::Scroll {
            x,
            y,
            element_id,
            horizontal,
            amount,
        } => {
            sink.ensure_foreground(target_hwnd)?;
            if x.is_some() || element_id.is_some() {
                let (point_x, point_y) =
                    resolve_point(*x, *y, element_id.as_deref(), observation, target_bounds)?;
                sink.check_pointer_target(point_x, point_y, target_hwnd)?;
                sink.mouse_move(point_x, point_y)?;
            }
            let delta = amount
                .checked_mul(120)
                .ok_or_else(|| "scroll delta is out of range".to_string())?;
            if *horizontal {
                sink.mouse_wheel(delta, 0)
            } else {
                sink.mouse_wheel(0, -delta)
            }
        }
        InputAction::Text { text } => {
            sink.ensure_foreground(target_hwnd)?;
            for character in text.chars() {
                check_stop(should_stop)?;
                if character == '\r' {
                    continue;
                }
                if character == '\n' {
                    sink.key_event(VK_RETURN, false)?;
                    sink.key_event(VK_RETURN, true)?;
                    continue;
                }
                let mut units = [0u16; 2];
                let encoded = character.encode_utf16(&mut units);
                for unit in encoded.iter() {
                    sink.unicode_char(*unit, false)?;
                }
                for unit in encoded.iter().rev() {
                    sink.unicode_char(*unit, true)?;
                }
            }
            Ok(())
        }
        InputAction::Key { keys } => {
            if is_blocked_key_combo(keys) {
                return Err("key combination is not allowed".to_string());
            }
            sink.ensure_foreground(target_hwnd)?;
            let mut pressed = Vec::with_capacity(keys.len());
            for name in keys {
                let vk = virtual_key(name).ok_or_else(|| format!("unsupported key: {name}"))?;
                check_stop(should_stop)?;
                state.key_down(vk);
                sink.key_event(vk, false)?;
                pressed.push(vk);
            }
            for vk in pressed.into_iter().rev() {
                check_stop(should_stop)?;
                sink.key_event(vk, true)?;
                state.key_up(vk);
            }
            Ok(())
        }
        InputAction::WindowFocus => sink.focus_window(target_hwnd),
        InputAction::WindowMove { x, y } => sink.move_window(target_hwnd, *x, *y),
        InputAction::WindowResize { width, height } => {
            sink.resize_window(target_hwnd, *width, *height)
        }
    }
}

fn resolve_point(
    x: Option<i32>,
    y: Option<i32>,
    element_id: Option<&str>,
    observation: Option<&Observation>,
    target_bounds: desktop::Rect,
) -> Result<(i32, i32), String> {
    if let Some(element_id) = element_id {
        let observation =
            observation.ok_or_else(|| "observation is required for element actions".to_string())?;
        let element = observation
            .find_element_by_id(element_id)
            .or_else(|| observation.find_element(element_id))
            .ok_or_else(|| format!("element {element_id} was not found in the observation"))?;
        let point_x = element.bounds.x + element.bounds.width / 2;
        let point_y = element.bounds.y + element.bounds.height / 2;
        validate_point(point_x, point_y, target_bounds)?;
        return Ok((point_x, point_y));
    }
    match (x, y) {
        (Some(point_x), Some(point_y)) => {
            validate_point(point_x, point_y, target_bounds)?;
            Ok((point_x, point_y))
        }
        _ => Err("a point or element_id is required".to_string()),
    }
}

fn validate_point(x: i32, y: i32, target_bounds: desktop::Rect) -> Result<(), String> {
    if target_bounds.contains(x, y) {
        Ok(())
    } else {
        Err("point is outside the target window".to_string())
    }
}

type OptionalPoint = (Option<i32>, Option<i32>, Option<String>);

fn optional_point(params: &JsonObject) -> Result<OptionalPoint, String> {
    let x = optional_i32(params, "x")?;
    let y = optional_i32(params, "y")?;
    if x.is_some() != y.is_some() {
        return Err("x and y must be provided together".to_string());
    }
    let element_id = string_param(params, "element_id").map(ToString::to_string);
    Ok((x, y, element_id))
}

fn string_param<'a>(params: &'a JsonObject, key: &str) -> Option<&'a str> {
    match params.get(key) {
        Some(JsonValue::String(value)) => Some(value),
        _ => None,
    }
}

fn optional_i32(params: &JsonObject, key: &str) -> Result<Option<i32>, String> {
    match params.get(key) {
        None | Some(JsonValue::Null) => Ok(None),
        Some(JsonValue::Integer(value)) => i32::try_from(*value)
            .map(Some)
            .map_err(|_| format!("{key} is out of range")),
        Some(JsonValue::Float(value)) if value.fract() == 0.0 => {
            let rounded = *value as i64;
            i32::try_from(rounded)
                .map(Some)
                .map_err(|_| format!("{key} is out of range"))
        }
        Some(_) => Err(format!("{key} must be an integer")),
    }
}

fn integer_param(params: &JsonObject, key: &str) -> Option<i64> {
    match params.get(key) {
        Some(JsonValue::Integer(value)) => Some(*value),
        Some(JsonValue::Float(value)) if value.fract() == 0.0 => Some(*value as i64),
        _ => None,
    }
}

fn required_i32(params: &JsonObject, key: &str) -> Result<i32, String> {
    optional_i32(params, key)?.ok_or_else(|| format!("{key} is required"))
}

#[cfg(windows)]
struct MonitorGuard;

#[cfg(windows)]
impl MonitorGuard {
    fn start() -> Self {
        windows::enable_monitor();
        Self
    }
}

#[cfg(windows)]
impl Drop for MonitorGuard {
    fn drop(&mut self) {
        windows::disable_monitor();
    }
}

#[cfg(windows)]
pub fn execute_action(
    action: &InputAction,
    observation: Option<&Observation>,
    target_hwnd: i64,
    target_bounds: desktop::Rect,
) -> Result<(), String> {
    let _monitor = MonitorGuard::start();
    let Ok(mut state) = input_state().lock() else {
        return Err("input state lock is poisoned".to_string());
    };
    let mut sink = windows::WindowsInputSink;
    execute_action_with(
        action,
        observation,
        target_hwnd,
        target_bounds,
        &mut state,
        &mut sink,
        &windows::stop_requested,
    )
}

#[cfg(not(windows))]
struct UnsupportedInputSink;

#[cfg(not(windows))]
impl InputSink for UnsupportedInputSink {
    fn key_event(&mut self, _vk: u16, _up: bool) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn unicode_char(&mut self, _unit: u16, _up: bool) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn mouse_move(&mut self, _x: i32, _y: i32) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn mouse_button(&mut self, _button: MouseButton, _down: bool) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn mouse_wheel(&mut self, _delta_x: i32, _delta_y: i32) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn focus_window(&mut self, _hwnd: i64) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn move_window(&mut self, _hwnd: i64, _x: i32, _y: i32) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn resize_window(&mut self, _hwnd: i64, _width: i32, _height: i32) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn check_pointer_target(&mut self, _x: i32, _y: i32, _hwnd: i64) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }

    fn ensure_foreground(&mut self, _hwnd: i64) -> Result<(), String> {
        Err("desktop input requires Windows".to_string())
    }
}

#[cfg(not(windows))]
pub fn execute_action(
    action: &InputAction,
    observation: Option<&Observation>,
    target_hwnd: i64,
    target_bounds: desktop::Rect,
) -> Result<(), String> {
    let mut state = InputState::new();
    let mut sink = UnsupportedInputSink;
    execute_action_with(
        action,
        observation,
        target_hwnd,
        target_bounds,
        &mut state,
        &mut sink,
        &|| false,
    )
}

#[cfg(test)]
mod tests {
    use super::{
        InputAction, InputSink, InputState, MouseButton, execute_action_with, parse_action,
        virtual_key,
    };
    use crate::desktop::{Rect, WindowInfo};
    use crate::ipc::json::parse_object;
    use crate::uia::element::UiElement;
    use crate::uia::observation::Observation;

    #[derive(Default)]
    struct RecordingSink {
        events: Vec<String>,
        pointer_target_error: bool,
        foreground_error: bool,
    }

    fn target_bounds() -> Rect {
        Rect::new(0, 0, 800, 600)
    }

    impl InputSink for RecordingSink {
        fn key_event(&mut self, vk: u16, up: bool) -> Result<(), String> {
            self.events
                .push(format!("key:{vk}:{}", if up { "up" } else { "down" }));
            Ok(())
        }

        fn unicode_char(&mut self, unit: u16, up: bool) -> Result<(), String> {
            self.events
                .push(format!("char:{unit}:{}", if up { "up" } else { "down" }));
            Ok(())
        }

        fn mouse_move(&mut self, x: i32, y: i32) -> Result<(), String> {
            self.events.push(format!("move:{x},{y}"));
            Ok(())
        }

        fn mouse_button(&mut self, button: MouseButton, down: bool) -> Result<(), String> {
            self.events.push(format!(
                "button:{button:?}:{}",
                if down { "down" } else { "up" }
            ));
            Ok(())
        }

        fn mouse_wheel(&mut self, delta_x: i32, delta_y: i32) -> Result<(), String> {
            self.events.push(format!("wheel:{delta_x},{delta_y}"));
            Ok(())
        }

        fn focus_window(&mut self, hwnd: i64) -> Result<(), String> {
            self.events.push(format!("focus:{hwnd}"));
            Ok(())
        }

        fn move_window(&mut self, hwnd: i64, x: i32, y: i32) -> Result<(), String> {
            self.events.push(format!("move_window:{hwnd}:{x},{y}"));
            Ok(())
        }

        fn resize_window(&mut self, hwnd: i64, width: i32, height: i32) -> Result<(), String> {
            self.events
                .push(format!("resize_window:{hwnd}:{width}x{height}"));
            Ok(())
        }

        fn check_pointer_target(&mut self, _x: i32, _y: i32, _hwnd: i64) -> Result<(), String> {
            if self.pointer_target_error {
                Err("pointer is over a different window".to_string())
            } else {
                Ok(())
            }
        }

        fn ensure_foreground(&mut self, _hwnd: i64) -> Result<(), String> {
            if self.foreground_error {
                Err("target window is not in the foreground".to_string())
            } else {
                Ok(())
            }
        }
    }

    fn observation() -> Observation {
        Observation {
            observation_id: "obs-1".to_string(),
            target_id: "window:10".to_string(),
            target_version: 1,
            captured_at_ms: 1,
            window: WindowInfo {
                target_id: "window:10".to_string(),
                hwnd: 10,
                pid: 20,
                title: "Test".to_string(),
                bounds: Rect::new(0, 0, 800, 600),
                dpi: 96,
                visible: true,
                minimized: false,
            },
            elements: vec![UiElement {
                element_id: "el-1".to_string(),
                role: "button".to_string(),
                name: "保存".to_string(),
                value: None,
                bounds: Rect::new(100, 100, 80, 40),
                enabled: true,
                actionable: true,
                automation_id: None,
                class_name: None,
            }],
            uia_source: "cua-driver".to_string(),
            uia_error: None,
            image: None,
        }
    }

    #[test]
    fn parses_supported_actions_and_rejects_invalid_input() {
        let click = parse_action(
            &parse_object(r#"{"action":"click","element_id":"el-1","button":"right","count":2}"#)
                .expect("json"),
        )
        .expect("click");
        assert_eq!(
            click,
            InputAction::Click {
                x: None,
                y: None,
                element_id: Some("el-1".to_string()),
                button: MouseButton::Right,
                count: 2,
            }
        );
        let drag = parse_action(
            &parse_object(r#"{"action":"drag","from_x":1,"from_y":2,"to_x":3,"to_y":4}"#)
                .expect("json"),
        )
        .expect("drag");
        assert_eq!(
            drag,
            InputAction::Drag {
                from_x: 1,
                from_y: 2,
                to_x: 3,
                to_y: 4,
                button: MouseButton::Left,
            }
        );
        let scroll = parse_action(
            &parse_object(r#"{"action":"scroll","direction":"horizontal","amount":-2}"#)
                .expect("json"),
        )
        .expect("scroll");
        assert_eq!(
            scroll,
            InputAction::Scroll {
                x: None,
                y: None,
                element_id: None,
                horizontal: true,
                amount: -2,
            }
        );
        let text =
            parse_action(&parse_object(r#"{"action":"text","text":"こんにちは"}"#).expect("json"))
                .expect("text");
        assert_eq!(
            text,
            InputAction::Text {
                text: "こんにちは".to_string()
            }
        );
        let key =
            parse_action(&parse_object(r#"{"action":"key","keys":["CTRL","S"]}"#).expect("json"))
                .expect("key");
        assert_eq!(
            key,
            InputAction::Key {
                keys: vec!["CTRL".to_string(), "S".to_string()],
            }
        );
        assert!(parse_action(&parse_object(r#"{"action":"click"}"#).expect("json")).is_err());
        assert!(parse_action(&parse_object(r#"{"action":"click","x":1}"#).expect("json")).is_err());
        assert!(
            parse_action(&parse_object(r#"{"action":"key","keys":["NOPE"]}"#).expect("json"))
                .is_err()
        );
        assert!(
            parse_action(&parse_object(r#"{"action":"scroll","amount":0}"#).expect("json"))
                .is_err()
        );
        assert!(
            parse_action(&parse_object(r#"{"action":"text","text":""}"#).expect("json")).is_err()
        );
    }

    #[test]
    fn maps_key_names_to_virtual_keys() {
        assert_eq!(virtual_key("ctrl"), Some(0x11));
        assert_eq!(virtual_key("Enter"), Some(0x0D));
        assert_eq!(virtual_key("a"), Some(0x41));
        assert_eq!(virtual_key("7"), Some(0x37));
        assert_eq!(virtual_key("F12"), Some(0x7B));
        assert_eq!(virtual_key("pageup"), Some(0x21));
        assert_eq!(virtual_key("unknown-key"), None);
        assert_eq!(virtual_key("F25"), None);
        assert_eq!(virtual_key("WIN"), None);
    }

    #[test]
    fn rejects_os_global_key_combinations() {
        assert!(
            parse_action(&parse_object(r#"{"action":"key","keys":["WIN","R"]}"#).expect("json"))
                .is_err()
        );
        assert!(
            parse_action(&parse_object(r#"{"action":"key","keys":["ALT","TAB"]}"#).expect("json"))
                .is_err()
        );
        assert!(
            parse_action(
                &parse_object(r#"{"action":"key","keys":["CTRL","SHIFT","ESC"]}"#).expect("json")
            )
            .is_err()
        );
    }

    #[test]
    fn clicks_the_center_of_an_observed_element() {
        let action = parse_action(
            &parse_object(r#"{"action":"click","element_id":"el-1","count":2}"#).expect("json"),
        )
        .expect("click");
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        let observation = observation();
        execute_action_with(
            &action,
            Some(&observation),
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        )
        .expect("execute");
        assert_eq!(
            sink.events,
            vec![
                "move:140,120",
                "button:Left:down",
                "button:Left:up",
                "button:Left:down",
                "button:Left:up",
            ]
        );
        assert!(state.pressed_buttons().is_empty());
    }

    #[test]
    fn types_unicode_text_including_japanese() {
        let action = InputAction::Text {
            text: "あA\n".to_string(),
        };
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        execute_action_with(
            &action,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        )
        .expect("text");
        assert_eq!(
            sink.events,
            vec![
                "char:12354:down",
                "char:12354:up",
                "char:65:down",
                "char:65:up",
                "key:13:down",
                "key:13:up",
            ]
        );
    }

    #[test]
    fn releases_pressed_keys_when_stop_fires_mid_combo() {
        let action = InputAction::Key {
            keys: vec!["CTRL".to_string(), "S".to_string()],
        };
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        let checks = std::cell::Cell::new(0usize);
        let result = execute_action_with(
            &action,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| {
                let seen = checks.get();
                checks.set(seen + 1);
                seen >= 2
            },
        );
        assert_eq!(result, Err("stopped".to_string()));
        assert_eq!(sink.events, vec!["key:17:down", "key:17:up"]);
        assert!(state.pressed_keys().is_empty());
    }

    #[test]
    fn drag_interpolates_moves_and_releases_the_button() {
        let action = InputAction::Drag {
            from_x: 0,
            from_y: 0,
            to_x: 80,
            to_y: 40,
            button: MouseButton::Left,
        };
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        execute_action_with(
            &action,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        )
        .expect("drag");
        assert_eq!(sink.events.first().map(String::as_str), Some("move:0,0"));
        assert_eq!(
            sink.events.last().map(String::as_str),
            Some("button:Left:up")
        );
        assert!(sink.events.contains(&"move:80,40".to_string()));
        assert!(state.pressed_buttons().is_empty());
    }

    #[test]
    fn scroll_converts_notches_to_wheel_deltas() {
        let vertical = InputAction::Scroll {
            x: Some(10),
            y: Some(20),
            element_id: None,
            horizontal: false,
            amount: 2,
        };
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        execute_action_with(
            &vertical,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        )
        .expect("scroll");
        assert_eq!(sink.events, vec!["move:10,20", "wheel:0,-240"]);

        let horizontal = InputAction::Scroll {
            x: None,
            y: None,
            element_id: None,
            horizontal: true,
            amount: 1,
        };
        let mut sink = RecordingSink::default();
        execute_action_with(
            &horizontal,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        )
        .expect("scroll");
        assert_eq!(sink.events, vec!["wheel:120,0"]);
    }

    #[test]
    fn window_actions_target_the_current_window() {
        let action = parse_action(
            &parse_object(r#"{"action":"window_resize","width":640,"height":480}"#).expect("json"),
        )
        .expect("resize");
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        execute_action_with(
            &action,
            None,
            42,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        )
        .expect("resize");
        assert_eq!(sink.events, vec!["resize_window:42:640x480"]);
    }

    #[test]
    fn rejects_pointer_actions_outside_the_target_window() {
        let action = InputAction::Click {
            x: Some(900),
            y: Some(700),
            element_id: None,
            button: MouseButton::Left,
            count: 1,
        };
        let mut state = InputState::new();
        let mut sink = RecordingSink::default();
        let result = execute_action_with(
            &action,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        );
        assert_eq!(
            result,
            Err("point is outside the target window".to_string())
        );
        assert!(sink.events.is_empty());
    }

    #[test]
    fn rejects_pointer_actions_over_another_window() {
        let action = InputAction::Click {
            x: Some(10),
            y: Some(20),
            element_id: None,
            button: MouseButton::Left,
            count: 1,
        };
        let mut state = InputState::new();
        let mut sink = RecordingSink {
            pointer_target_error: true,
            ..RecordingSink::default()
        };
        let result = execute_action_with(
            &action,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        );
        assert_eq!(
            result,
            Err("pointer is over a different window".to_string())
        );
        assert!(sink.events.is_empty());
    }

    #[test]
    fn requires_target_foreground_for_text_and_keys() {
        let mut state = InputState::new();
        let mut sink = RecordingSink {
            foreground_error: true,
            ..RecordingSink::default()
        };
        let text = InputAction::Text {
            text: "x".to_string(),
        };
        let result = execute_action_with(
            &text,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        );
        assert_eq!(
            result,
            Err("target window is not in the foreground".to_string())
        );
        assert!(sink.events.is_empty());
        let keys = InputAction::Key {
            keys: vec!["CTRL".to_string(), "S".to_string()],
        };
        let result = execute_action_with(
            &keys,
            None,
            10,
            target_bounds(),
            &mut state,
            &mut sink,
            &|| false,
        );
        assert_eq!(
            result,
            Err("target window is not in the foreground".to_string())
        );
        assert!(sink.events.is_empty());
    }

    #[test]
    fn release_all_releases_buttons_and_keys_in_reverse_order() {
        let mut state = InputState::new();
        state.button_down(MouseButton::Left);
        state.key_down(0x11);
        state.key_down(0x41);
        let mut sink = RecordingSink::default();
        state.release_all(&mut sink);
        assert_eq!(
            sink.events,
            vec!["button:Left:up", "key:65:up", "key:17:up"]
        );
        assert!(state.pressed_keys().is_empty());
        assert!(state.pressed_buttons().is_empty());
    }
}
