use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Mutex, OnceLock, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use crate::desktop::Rect;
use crate::ipc::json::{JsonObject, JsonValue, object_to_json, parse_object, value_to_json};
use crate::uia::element::UiElement;

const REQUEST_TIMEOUT: Duration = Duration::from_millis(2000);
const CUA_DRIVER_VERSION: &str = "0.73.3";

pub struct CuaDriver {
    child: Child,
    stdin: ChildStdin,
    receiver: mpsc::Receiver<JsonObject>,
    next_id: i64,
}

impl CuaDriver {
    pub fn connect() -> Result<Self, String> {
        let path = find_cua_driver().ok_or_else(|| {
            "cua-driver executable was not found; set SKYDIVE_CUA_DRIVER".to_string()
        })?;
        verify_driver_hash(&path)?;
        let mut child = Command::new(&path)
            .args(["mcp", "--direct", "--embedded"])
            .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
            .env("CUA_DRIVER_RS_UPDATE_CHECK", "false")
            .env("DO_NOT_TRACK", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("cannot start cua-driver at {}: {error}", path.display()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "cua-driver stdin is unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "cua-driver stdout is unavailable".to_string())?;
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(object) = parse_object(&line) else {
                    continue;
                };
                if sender.send(object).is_err() {
                    break;
                }
            }
        });
        let mut driver = Self {
            child,
            stdin,
            receiver,
            next_id: 1,
        };
        driver.initialize()?;
        Ok(driver)
    }

    fn initialize(&mut self) -> Result<(), String> {
        let params = JsonValue::Object(JsonObject::from([
            (
                "protocolVersion".to_string(),
                JsonValue::String("2025-06-18".to_string()),
            ),
            (
                "capabilities".to_string(),
                JsonValue::Object(JsonObject::new()),
            ),
            (
                "clientInfo".to_string(),
                JsonValue::Object(JsonObject::from([
                    (
                        "name".to_string(),
                        JsonValue::String("pi-skydive".to_string()),
                    ),
                    (
                        "version".to_string(),
                        JsonValue::String(env!("CARGO_PKG_VERSION").to_string()),
                    ),
                ])),
            ),
        ]));
        let result = self.request("initialize", params)?;
        let version = match &result {
            JsonValue::Object(root) => match root.get("serverInfo") {
                Some(JsonValue::Object(info)) => match info.get("version") {
                    Some(JsonValue::String(value)) => value.clone(),
                    _ => String::new(),
                },
                _ => String::new(),
            },
            _ => String::new(),
        };
        if version != CUA_DRIVER_VERSION {
            return Err(format!(
                "cua-driver version {version:?} is not supported; expected {CUA_DRIVER_VERSION}"
            ));
        }
        let notification = object_to_json(&[
            ("jsonrpc", JsonValue::String("2.0".to_string())),
            (
                "method",
                JsonValue::String("notifications/initialized".to_string()),
            ),
        ]);
        self.write_line(&notification)
    }

    fn write_line(&mut self, line: &str) -> Result<(), String> {
        self.stdin
            .write_all(line.as_bytes())
            .map_err(|error| format!("cannot write to cua-driver: {error}"))?;
        self.stdin
            .write_all(b"\n")
            .map_err(|error| format!("cannot write to cua-driver: {error}"))?;
        self.stdin
            .flush()
            .map_err(|error| format!("cannot flush cua-driver stdin: {error}"))
    }

    fn request(&mut self, method: &str, params: JsonValue) -> Result<JsonValue, String> {
        let id = self.next_id;
        self.next_id += 1;
        let line = object_to_json(&[
            ("jsonrpc", JsonValue::String("2.0".to_string())),
            ("id", JsonValue::Integer(id)),
            ("method", JsonValue::String(method.to_string())),
            ("params", params),
        ]);
        self.write_line(&line)?;
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(format!("cua-driver request {method} timed out"));
            }
            let message = self
                .receiver
                .recv_timeout(remaining)
                .map_err(|error| format!("cua-driver request {method} failed: {error}"))?;
            let Some(message_id) = integer_field(&message, "id") else {
                continue;
            };
            if message_id != id {
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(format!(
                    "cua-driver {method} failed: {}",
                    value_to_json(error)
                ));
            }
            return Ok(message.get("result").cloned().unwrap_or(JsonValue::Null));
        }
    }

    fn call_tool(&mut self, name: &str, arguments: JsonObject) -> Result<JsonObject, String> {
        let params = JsonObject::from([
            ("name".to_string(), JsonValue::String(name.to_string())),
            ("arguments".to_string(), JsonValue::Object(arguments)),
        ]);
        let result = self.request("tools/call", JsonValue::Object(params))?;
        let JsonValue::Object(result_object) = result else {
            return Err(format!("cua-driver {name} returned a non-object result"));
        };
        if bool_field(&result_object, "isError").unwrap_or(false) {
            return Err(format!("cua-driver {name} returned an error"));
        }
        match result_object.get("structuredContent") {
            Some(JsonValue::Object(content)) => Ok(content.clone()),
            _ => Ok(JsonObject::new()),
        }
    }

    pub fn window_elements(
        &mut self,
        pid: u32,
        hwnd: i64,
        max_elements: i64,
    ) -> Result<Vec<UiElement>, String> {
        let mut arguments = JsonObject::new();
        arguments.insert("pid".to_string(), JsonValue::Integer(i64::from(pid)));
        arguments.insert("window_id".to_string(), JsonValue::Integer(hwnd));
        arguments.insert(
            "tree_format".to_string(),
            JsonValue::String("elements".to_string()),
        );
        arguments.insert("include_screenshot".to_string(), JsonValue::Bool(false));
        arguments.insert("max_elements".to_string(), JsonValue::Integer(max_elements));
        arguments.insert("timeout_ms".to_string(), JsonValue::Integer(1500));
        arguments.insert("full_output".to_string(), JsonValue::Bool(true));
        let content = self.call_tool("get_window_state", arguments)?;
        let Some(JsonValue::Array(elements)) = content.get("elements") else {
            return Ok(Vec::new());
        };
        let mut output = Vec::new();
        for (index, element) in elements.iter().enumerate() {
            let JsonValue::Object(entry) = element else {
                continue;
            };
            if bool_field(entry, "offscreen").unwrap_or(false) {
                continue;
            }
            let Some(frame) = entry.get("frame").and_then(rect_from_json) else {
                continue;
            };
            if frame.is_empty() {
                continue;
            }
            let element_id = string_field(entry, "element_token")
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("el-{index}"));
            let role = string_field(entry, "role")
                .unwrap_or_default()
                .to_lowercase();
            let name = string_field(entry, "label")
                .or_else(|| string_field(entry, "name"))
                .unwrap_or_default()
                .to_string();
            let value = string_field(entry, "value").map(ToString::to_string);
            let enabled = bool_field(entry, "enabled").unwrap_or(true);
            let actionable = bool_field(entry, "actionable").unwrap_or(false);
            let automation_id = string_field(entry, "automation_id").map(ToString::to_string);
            let class_name = string_field(entry, "class_name").map(ToString::to_string);
            output.push(UiElement {
                element_id,
                role,
                name,
                value,
                bounds: frame,
                enabled,
                actionable,
                automation_id,
                class_name,
            });
        }
        Ok(output)
    }
}

impl Drop for CuaDriver {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

static DRIVER: OnceLock<Mutex<Option<CuaDriver>>> = OnceLock::new();

pub fn with_driver<T>(
    operation: impl FnOnce(&mut CuaDriver) -> Result<T, String>,
) -> Result<T, String> {
    let cell = DRIVER.get_or_init(|| Mutex::new(None));
    let mut guard = cell
        .lock()
        .map_err(|_| "cua-driver state lock is poisoned".to_string())?;
    if guard.is_none() {
        *guard = Some(CuaDriver::connect()?);
    }
    let outcome = {
        let driver = guard
            .as_mut()
            .ok_or_else(|| "cua-driver is not connected".to_string())?;
        operation(driver)
    };
    if outcome.is_err() {
        guard.take();
    }
    outcome
}

pub fn shutdown_driver() {
    if let Some(cell) = DRIVER.get()
        && let Ok(mut guard) = cell.lock()
    {
        guard.take();
    }
}

pub fn find_cua_driver() -> Option<PathBuf> {
    for key in ["SKYDIVE_CUA_DRIVER", "CUA_DRIVER_PATH"] {
        if let Some(value) = env::var_os(key) {
            let path = PathBuf::from(value);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    if let Ok(executable) = env::current_exe()
        && let Some(directory) = executable.parent()
    {
        for relative in [
            "cua-driver.exe",
            "runtime/cua-driver.exe",
            "native-runtime/win32-x64/runtime/cua-driver.exe",
        ] {
            let candidate = directory.join(relative);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let path_value = env::var_os("PATH")?;
    for directory in env::split_paths(&path_value) {
        for name in ["cua-driver.exe", "cua-driver"] {
            let candidate = directory.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn verify_driver_hash(path: &std::path::Path) -> Result<(), String> {
    let expected = env::var("SKYDIVE_CUA_DRIVER_SHA256")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "cua-driver SHA-256 is not pinned; set SKYDIVE_CUA_DRIVER_SHA256".to_string()
        })?;
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("SKYDIVE_CUA_DRIVER_SHA256 must be 64 hex characters".to_string());
    }
    let bytes = std::fs::read(path)
        .map_err(|error| format!("cannot read cua-driver at {}: {error}", path.display()))?;
    let actual = crate::uia::sha256::sha256_hex(&bytes);
    if actual != expected {
        return Err(format!(
            "cua-driver hash mismatch: expected {expected}, got {actual}"
        ));
    }
    Ok(())
}

fn string_field<'a>(object: &'a JsonObject, key: &str) -> Option<&'a str> {
    match object.get(key) {
        Some(JsonValue::String(value)) => Some(value),
        _ => None,
    }
}

fn integer_field(object: &JsonObject, key: &str) -> Option<i64> {
    match object.get(key) {
        Some(JsonValue::Integer(value)) => Some(*value),
        Some(JsonValue::Float(value)) if value.fract() == 0.0 => Some(*value as i64),
        _ => None,
    }
}

fn bool_field(object: &JsonObject, key: &str) -> Option<bool> {
    match object.get(key) {
        Some(JsonValue::Bool(value)) => Some(*value),
        _ => None,
    }
}

fn rect_from_json(value: &JsonValue) -> Option<Rect> {
    let JsonValue::Object(object) = value else {
        return None;
    };
    let x = integer_field(object, "x")?;
    let y = integer_field(object, "y")?;
    let width = integer_field(object, "width").or_else(|| integer_field(object, "w"))?;
    let height = integer_field(object, "height").or_else(|| integer_field(object, "h"))?;
    Some(Rect::new(x as i32, y as i32, width as i32, height as i32))
}

#[cfg(test)]
mod tests {
    use super::{find_cua_driver, rect_from_json};
    use crate::desktop::Rect;
    use crate::ipc::json::parse_object;

    #[test]
    fn reads_both_bounds_and_frame_shapes() {
        let bounds = parse_object(r#"{"bounds":{"x":1,"y":2,"width":30,"height":40}}"#)
            .expect("json")
            .remove("bounds")
            .expect("bounds");
        assert_eq!(rect_from_json(&bounds), Some(Rect::new(1, 2, 30, 40)));
        let frame = parse_object(r#"{"frame":{"x":5,"y":6,"w":7,"h":8}}"#)
            .expect("json")
            .remove("frame")
            .expect("frame");
        assert_eq!(rect_from_json(&frame), Some(Rect::new(5, 6, 7, 8)));
    }

    #[test]
    fn finds_an_override_driver_path() {
        let path = find_cua_driver();
        if let Ok(configured) = std::env::var("SKYDIVE_CUA_DRIVER")
            && !configured.is_empty()
        {
            assert_eq!(path.as_deref(), Some(std::path::Path::new(&configured)));
        }
    }
}
