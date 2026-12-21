use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};

use json::{JsonObject, JsonValue, object_to_json, parse_object};

use crate::desktop;
use crate::hud::HudService;
use crate::hud::geometry::HudSpec;
use crate::uia::cua;
use crate::uia::observation::{self, ObservationStore};

pub mod json;

pub const PROTOCOL_VERSION: i64 = 1;
pub const NATIVE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outgoing {
    pub line: String,
    pub exit_after: bool,
}

#[derive(Debug, Clone, Default)]
struct TargetHistory {
    max_version: Option<i64>,
    current_observation: Option<String>,
    superseded_observations: HashSet<String>,
}

pub struct NativeSession {
    session_id: Option<String>,
    interrupt_generation: i64,
    last_permission_generation: i64,
    current_target_id: Option<String>,
    targets: HashMap<String, TargetHistory>,
    seen_commands: HashSet<String>,
    stopped: bool,
    observations: ObservationStore,
    hud: HudService,
}

impl Default for NativeSession {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeSession {
    pub fn new() -> Self {
        Self {
            session_id: None,
            interrupt_generation: 0,
            last_permission_generation: 0,
            current_target_id: None,
            targets: HashMap::new(),
            seen_commands: HashSet::new(),
            stopped: false,
            observations: ObservationStore::new(),
            hud: HudService::new(),
        }
    }

    pub fn handle_line(&mut self, line: &str) -> Vec<Outgoing> {
        let object = match parse_object(line) {
            Ok(object) => object,
            Err(error) => {
                return vec![self.protocol_error("invalid_json", &error.to_string())];
            }
        };
        match string_field(&object, "type") {
            Some("hello") => self.handle_hello(&object),
            Some("command") => self.handle_command(&object),
            Some(other) => vec![self.protocol_error(
                "invalid_message",
                &format!("unsupported message type: {other}"),
            )],
            None => vec![self.protocol_error("invalid_message", "message type is missing")],
        }
    }

    fn handle_hello(&mut self, object: &JsonObject) -> Vec<Outgoing> {
        let Some(protocol_version) = integer_field(object, "protocol_version") else {
            return vec![self.protocol_error("invalid_message", "protocol_version is required")];
        };
        let Some(session_id) = string_field(object, "session_id") else {
            return vec![self.protocol_error("invalid_message", "session_id is required")];
        };
        self.session_id = Some(session_id.to_string());
        vec![Outgoing {
            line: object_to_json(&[
                ("type", JsonValue::String("hello_ack".to_string())),
                ("protocol_version", JsonValue::Integer(PROTOCOL_VERSION)),
                (
                    "extension_protocol_version",
                    JsonValue::Integer(protocol_version),
                ),
                (
                    "native_version",
                    JsonValue::String(NATIVE_VERSION.to_string()),
                ),
            ]),
            exit_after: false,
        }]
    }

    fn handle_command(&mut self, object: &JsonObject) -> Vec<Outgoing> {
        let command_id = string_field(object, "command_id")
            .unwrap_or_default()
            .to_string();
        if command_id.is_empty() {
            return vec![self.protocol_error("invalid_message", "command_id is required")];
        }
        if self.session_id.is_none() {
            return vec![self.error_response(&command_id, "handshake_failed", "hello is required")];
        }
        if self.seen_commands.contains(&command_id) {
            return vec![self.error_response(
                &command_id,
                "duplicate_command",
                "command_id was already used",
            )];
        }

        let Some(session_id) = string_field(object, "session_id") else {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "session_id is required",
            )];
        };
        if Some(session_id) != self.session_id.as_deref() {
            return vec![self.error_response(
                &command_id,
                "session_mismatch",
                "session_id does not match",
            )];
        }
        if self.stopped {
            return vec![self.error_response(&command_id, "stopped", "session is stopped")];
        }
        let Some(interrupt_generation) = integer_field(object, "interrupt_generation") else {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "interrupt_generation is required",
            )];
        };
        if interrupt_generation < self.interrupt_generation {
            return vec![self.error_response(
                &command_id,
                "stale_generation",
                "interrupt_generation is older than the current generation",
            )];
        }
        let Some(target_id) = string_field(object, "target_id") else {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "target_id is required",
            )];
        };
        if target_id.is_empty() {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "target_id must not be empty",
            )];
        }
        let Some(target_version) = integer_field(object, "target_version") else {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "target_version is required",
            )];
        };
        if target_version < 0 {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "target_version must not be negative",
            )];
        }
        let Some(observation_id) = string_field(object, "observation_id") else {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "observation_id is required",
            )];
        };
        if observation_id.is_empty() {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "observation_id must not be empty",
            )];
        }
        let Some(permission_generation) = integer_field(object, "permission_generation") else {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                "permission_generation is required",
            )];
        };
        if permission_generation < self.last_permission_generation {
            return vec![self.error_response(
                &command_id,
                "stale_permission_generation",
                "permission_generation is older than the current approval generation",
            )];
        }
        let Some(kind) = string_field(object, "kind") else {
            return vec![self.error_response(&command_id, "invalid_message", "kind is required")];
        };
        if !matches!(
            kind,
            "ping"
                | "list_windows"
                | "observe"
                | "show_hud"
                | "clear_hud"
                | "mock_stop"
                | "shutdown"
        ) {
            return vec![self.error_response(
                &command_id,
                "invalid_message",
                &format!("unsupported command kind: {kind}"),
            )];
        }
        let params = object
            .get("params")
            .and_then(|value| match value {
                JsonValue::Object(map) => Some(map.clone()),
                _ => None,
            })
            .unwrap_or_default();

        let target_scoped = matches!(kind, "observe" | "show_hud" | "clear_hud");
        if target_scoped {
            let switching_target = self.current_target_id.as_deref() != Some(target_id);
            if switching_target
                && self.current_target_id.is_some()
                && permission_generation <= self.last_permission_generation
            {
                return vec![self.error_response(
                    &command_id,
                    "target_mismatch",
                    "target_id changed without a new approval generation",
                )];
            }

            let history = self.targets.get(target_id).cloned().unwrap_or_default();
            let mut next_superseded = history.superseded_observations;
            let mut next_current_observation = history.current_observation;
            let mut next_max_version = history.max_version;
            if next_max_version.is_some_and(|max_version| target_version < max_version) {
                return vec![self.error_response(
                    &command_id,
                    "stale_target",
                    "target_version is older than the current target",
                )];
            }
            if next_superseded.contains(observation_id) {
                return vec![self.error_response(
                    &command_id,
                    "stale_observation",
                    "observation_id was superseded by a newer observation",
                )];
            }
            let version_advanced = next_max_version.is_none_or(|version| target_version > version);
            if version_advanced {
                if next_current_observation.as_deref() == Some(observation_id) {
                    return vec![self.error_response(
                        &command_id,
                        "stale_observation",
                        "observation_id was already used for an older target version",
                    )];
                }
                if let Some(previous_observation) = next_current_observation.take() {
                    next_superseded.insert(previous_observation);
                }
                next_max_version = Some(target_version);
                next_current_observation = Some(observation_id.to_string());
            } else if next_current_observation.as_deref() != Some(observation_id) {
                if let Some(previous_observation) = next_current_observation.take() {
                    next_superseded.insert(previous_observation);
                }
                next_current_observation = Some(observation_id.to_string());
            }

            self.current_target_id = Some(target_id.to_string());
            self.targets.insert(
                target_id.to_string(),
                TargetHistory {
                    max_version: next_max_version,
                    current_observation: next_current_observation,
                    superseded_observations: next_superseded,
                },
            );
        }
        self.last_permission_generation = permission_generation;
        self.seen_commands.insert(command_id.clone());

        match kind {
            "ping" => vec![self.ok_response(&command_id)],
            "list_windows" => match desktop::list_windows() {
                Ok(windows) => {
                    let displays = desktop::list_displays().unwrap_or_default();
                    let display_values = displays
                        .iter()
                        .map(|display| {
                            JsonValue::Object(JsonObject::from([
                                ("id".to_string(), JsonValue::String(display.id.clone())),
                                (
                                    "bounds".to_string(),
                                    observation::rect_to_json(&display.bounds),
                                ),
                                (
                                    "work_area".to_string(),
                                    observation::rect_to_json(&display.work_area),
                                ),
                                (
                                    "dpi".to_string(),
                                    JsonValue::Integer(i64::from(display.dpi)),
                                ),
                                (
                                    "scale_percent".to_string(),
                                    JsonValue::Integer(i64::from(display.scale_percent)),
                                ),
                            ]))
                        })
                        .collect();
                    let data = JsonValue::Object(JsonObject::from([
                        (
                            "windows".to_string(),
                            JsonValue::Array(
                                windows.iter().map(observation::window_to_json).collect(),
                            ),
                        ),
                        ("displays".to_string(), JsonValue::Array(display_values)),
                    ]));
                    vec![self.ok_response_with_data(&command_id, data)]
                }
                Err(message) => {
                    vec![self.error_response(&command_id, "observation_failed", &message)]
                }
            },
            "observe" => {
                let hwnd = integer_param(&params, "hwnd")
                    .or_else(|| desktop::hwnd_from_target_id(target_id));
                let Some(hwnd) = hwnd else {
                    return vec![self.error_response(
                        &command_id,
                        "invalid_target",
                        "target_id does not identify a window",
                    )];
                };
                let include_image = bool_param(&params, "include_image").unwrap_or(true);
                let query = string_param(&params, "query");
                match observation::observe(
                    target_id,
                    target_version,
                    observation_id,
                    hwnd,
                    include_image,
                    query,
                ) {
                    Ok(result) => {
                        let replaced = self.observations.current(target_id).is_some();
                        let _ = self.observations.insert(result.clone());
                        if replaced
                            || self.hud.active().is_some_and(|active| {
                                active.observation_id != result.observation_id
                            })
                        {
                            let _ = self.hud.clear();
                        }
                        vec![self.ok_response_with_data(&command_id, result.to_json())]
                    }
                    Err(message) => {
                        vec![self.error_response(&command_id, "observation_failed", &message)]
                    }
                }
            }
            "show_hud" => {
                let Some(current) = self.observations.by_id(observation_id).cloned() else {
                    return vec![self.error_response(
                        &command_id,
                        "stale_observation",
                        "observation is not available",
                    )];
                };
                if current.target_id != target_id {
                    return vec![self.error_response(
                        &command_id,
                        "stale_observation",
                        "observation belongs to a different target",
                    )];
                }
                let selector = string_param(&params, "element_id")
                    .or_else(|| string_param(&params, "selector"));
                let Some(selector) = selector else {
                    return vec![self.error_response(
                        &command_id,
                        "invalid_message",
                        "element_id or selector is required",
                    )];
                };
                let Some(element) = current.find_element(selector).cloned() else {
                    return vec![self.error_response(
                        &command_id,
                        "element_not_found",
                        "element was not found in the observation",
                    )];
                };
                let label = string_param(&params, "label")
                    .map(ToString::to_string)
                    .unwrap_or_else(|| element.display_label());
                let spec = HudSpec {
                    target_id: current.target_id.clone(),
                    observation_id: current.observation_id.clone(),
                    element_id: element.element_id.clone(),
                    element_bounds: element.bounds,
                    window_bounds: current.window.bounds,
                    label,
                    hwnd: current.window.hwnd,
                };
                if !desktop::is_window(current.window.hwnd) {
                    return vec![self.error_response(
                        &command_id,
                        "target_missing",
                        "target window is no longer available",
                    )];
                }
                match self.hud.show(spec) {
                    Ok(()) => vec![self.ok_response(&command_id)],
                    Err(message) => {
                        vec![self.error_response(&command_id, "hud_failed", &message)]
                    }
                }
            }
            "clear_hud" => match self.hud.clear() {
                Ok(()) => vec![self.ok_response(&command_id)],
                Err(message) => vec![self.error_response(&command_id, "hud_failed", &message)],
            },
            "mock_stop" => {
                let _ = self.hud.clear();
                cua::shutdown_driver();
                self.interrupt_generation += 1;
                self.stopped = true;
                let session_id = self.session_id.clone().unwrap_or_default();
                let stop = Outgoing {
                    line: object_to_json(&[
                        ("type", JsonValue::String("stop".to_string())),
                        ("reason", JsonValue::String("emergency_stop".to_string())),
                        ("session_id", JsonValue::String(session_id)),
                        (
                            "interrupt_generation",
                            JsonValue::Integer(self.interrupt_generation),
                        ),
                    ]),
                    exit_after: false,
                };
                vec![self.ok_response(&command_id), stop]
            }
            "shutdown" => {
                let _ = self.hud.clear();
                cua::shutdown_driver();
                vec![Outgoing {
                    line: self.ok_response(&command_id).line,
                    exit_after: true,
                }]
            }
            _ => unreachable!("command kind was validated above"),
        }
    }

    fn ok_response(&self, command_id: &str) -> Outgoing {
        Outgoing {
            line: object_to_json(&[
                ("type", JsonValue::String("response".to_string())),
                ("command_id", JsonValue::String(command_id.to_string())),
                ("status", JsonValue::String("ok".to_string())),
            ]),
            exit_after: false,
        }
    }

    fn ok_response_with_data(&self, command_id: &str, data: JsonValue) -> Outgoing {
        Outgoing {
            line: object_to_json(&[
                ("type", JsonValue::String("response".to_string())),
                ("command_id", JsonValue::String(command_id.to_string())),
                ("status", JsonValue::String("ok".to_string())),
                ("data", data),
            ]),
            exit_after: false,
        }
    }

    fn error_response(&self, command_id: &str, code: &str, message: &str) -> Outgoing {
        Outgoing {
            line: object_to_json(&[
                ("type", JsonValue::String("response".to_string())),
                ("command_id", JsonValue::String(command_id.to_string())),
                ("status", JsonValue::String("error".to_string())),
                ("error_code", JsonValue::String(code.to_string())),
                ("error_message", JsonValue::String(message.to_string())),
            ]),
            exit_after: false,
        }
    }

    fn protocol_error(&self, code: &str, message: &str) -> Outgoing {
        Outgoing {
            line: object_to_json(&[
                ("type", JsonValue::String("protocol_error".to_string())),
                ("code", JsonValue::String(code.to_string())),
                ("message", JsonValue::String(message.to_string())),
            ]),
            exit_after: false,
        }
    }
}

impl Drop for NativeSession {
    fn drop(&mut self) {
        self.hud.shutdown();
        cua::shutdown_driver();
    }
}

fn string_param<'a>(params: &'a JsonObject, key: &str) -> Option<&'a str> {
    match params.get(key) {
        Some(JsonValue::String(value)) => Some(value),
        _ => None,
    }
}

fn integer_param(params: &JsonObject, key: &str) -> Option<i64> {
    match params.get(key) {
        Some(JsonValue::Integer(value)) => Some(*value),
        Some(JsonValue::Float(value)) if value.fract() == 0.0 => Some(*value as i64),
        _ => None,
    }
}

fn bool_param(params: &JsonObject, key: &str) -> Option<bool> {
    match params.get(key) {
        Some(JsonValue::Bool(value)) => Some(*value),
        _ => None,
    }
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
        _ => None,
    }
}

pub fn run_stdio() -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut session = NativeSession::new();
    let mut reader = stdin.lock();
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Ok(());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        let mut should_exit = false;
        for outgoing in session.handle_line(trimmed) {
            stdout.write_all(outgoing.line.as_bytes())?;
            stdout.write_all(b"\n")?;
            stdout.flush()?;
            should_exit = should_exit || outgoing.exit_after;
        }
        if should_exit {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_line(line: &str) -> JsonObject {
        parse_object(line).expect("valid json")
    }

    fn hello() -> String {
        r#"{"type":"hello","protocol_version":1,"extension_version":"0.1.0","session_id":"s1"}"#
            .to_string()
    }

    #[allow(clippy::too_many_arguments)]
    fn command_with(
        command_id: &str,
        session_id: &str,
        target_id: &str,
        interrupt_generation: i64,
        permission_generation: i64,
        target_version: i64,
        observation_id: &str,
        kind: &str,
    ) -> String {
        format!(
            r#"{{"type":"command","command_id":"{command_id}","session_id":"{session_id}","target_id":"{target_id}","target_version":{target_version},"observation_id":"{observation_id}","permission_generation":{permission_generation},"interrupt_generation":{interrupt_generation},"kind":"{kind}"}}"#
        )
    }

    fn command(
        command_id: &str,
        session_id: &str,
        interrupt_generation: i64,
        target_version: i64,
        observation_id: &str,
        kind: &str,
    ) -> String {
        command_with(
            command_id,
            session_id,
            "t1",
            interrupt_generation,
            0,
            target_version,
            observation_id,
            kind,
        )
    }

    #[test]
    fn handshake_reports_both_protocol_versions() {
        let mut session = NativeSession::new();
        let responses = session.handle_line(&hello());
        assert_eq!(responses.len(), 1);
        let object = parse_line(&responses[0].line);
        assert_eq!(string_field(&object, "type"), Some("hello_ack"));
        assert_eq!(
            integer_field(&object, "protocol_version"),
            Some(PROTOCOL_VERSION)
        );
        assert_eq!(
            integer_field(&object, "extension_protocol_version"),
            Some(1)
        );
    }

    #[test]
    fn invalid_json_and_unknown_types_return_protocol_errors() {
        let mut session = NativeSession::new();
        let invalid = session.handle_line("{not json");
        assert_eq!(invalid.len(), 1);
        assert_eq!(
            string_field(&parse_line(&invalid[0].line), "code"),
            Some("invalid_json")
        );
        let unknown = session.handle_line(r#"{"type":"mystery"}"#);
        assert_eq!(
            string_field(&parse_line(&unknown[0].line), "code"),
            Some("invalid_message")
        );
    }

    #[test]
    fn rejects_duplicate_session_mismatch_and_stale_generations() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        assert_eq!(
            string_field(
                &parse_line(
                    &session.handle_line(&command("c1", "s1", 0, 1, "o1", "clear_hud"))[0].line
                ),
                "status"
            ),
            Some("ok")
        );
        let duplicate = session.handle_line(&command("c1", "s1", 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&duplicate[0].line), "error_code"),
            Some("duplicate_command")
        );
        let mismatch = session.handle_line(&command("c2", "s2", 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&mismatch[0].line), "error_code"),
            Some("session_mismatch")
        );
        let stale_target = session.handle_line(&command("c3", "s1", 0, 0, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&stale_target[0].line), "error_code"),
            Some("stale_target")
        );
        let reobserved = session.handle_line(&command("c4", "s1", 0, 1, "o2", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&reobserved[0].line), "status"),
            Some("ok")
        );
        let old_observation = session.handle_line(&command("c4c", "s1", 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&old_observation[0].line), "error_code"),
            Some("stale_observation")
        );
        let _ = session.handle_line(&command("c5", "s1", 0, 1, "o2", "mock_stop"));
        let stopped = session.handle_line(&command("c6", "s1", 0, 1, "o2", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&stopped[0].line), "error_code"),
            Some("stopped")
        );
    }

    #[test]
    fn validates_target_id_and_permission_generation() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let missing_target =
            session.handle_line(&command_with("c1", "s1", "", 0, 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&missing_target[0].line), "error_code"),
            Some("invalid_message")
        );
        let approved =
            session.handle_line(&command_with("c2", "s1", "t1", 0, 2, 5, "o5", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&approved[0].line), "status"),
            Some("ok")
        );
        let stale_permission =
            session.handle_line(&command_with("c3", "s1", "t1", 0, 1, 5, "o5", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&stale_permission[0].line), "error_code"),
            Some("stale_permission_generation")
        );
        let switched =
            session.handle_line(&command_with("c4", "s1", "t2", 0, 3, 1, "o6", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&switched[0].line), "status"),
            Some("ok")
        );
        let late_same_generation =
            session.handle_line(&command_with("c5", "s1", "t1", 0, 3, 0, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&late_same_generation[0].line), "error_code"),
            Some("target_mismatch")
        );
        let late_old_generation =
            session.handle_line(&command_with("c6", "s1", "t1", 0, 0, 0, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&late_old_generation[0].line), "error_code"),
            Some("stale_permission_generation")
        );
        let returned =
            session.handle_line(&command_with("c7", "s1", "t1", 0, 4, 5, "o7", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&returned[0].line), "status"),
            Some("ok")
        );
        let old_version =
            session.handle_line(&command_with("c8", "s1", "t1", 0, 4, 4, "o8", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&old_version[0].line), "error_code"),
            Some("stale_target")
        );
        let old_observation =
            session.handle_line(&command_with("c9", "s1", "t1", 0, 4, 5, "o5", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&old_observation[0].line), "error_code"),
            Some("stale_observation")
        );
        let stale_other_target =
            session.handle_line(&command_with("c10", "s1", "t2", 0, 4, 0, "o6", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&stale_other_target[0].line), "error_code"),
            Some("target_mismatch")
        );
    }

    #[test]
    fn rejected_commands_do_not_mutate_session_state() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let first =
            session.handle_line(&command_with("c1", "s1", "t1", 0, 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&first[0].line), "status"),
            Some("ok")
        );
        let reobserved =
            session.handle_line(&command_with("c2", "s1", "t1", 0, 0, 1, "o2", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&reobserved[0].line), "status"),
            Some("ok")
        );
        let rejected =
            session.handle_line(&command_with("c3", "s1", "t1", 0, 9, 2, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&rejected[0].line), "error_code"),
            Some("stale_observation")
        );
        let still_valid =
            session.handle_line(&command_with("c4", "s1", "t1", 0, 0, 1, "o2", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&still_valid[0].line), "status"),
            Some("ok")
        );
        let next_version =
            session.handle_line(&command_with("c5", "s1", "t1", 0, 0, 2, "o3", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&next_version[0].line), "status"),
            Some("ok")
        );
        let invalid_kind =
            session.handle_line(&command_with("c6", "s1", "t1", 0, 5, 3, "o4", "mystery"));
        assert_eq!(
            string_field(&parse_line(&invalid_kind[0].line), "error_code"),
            Some("invalid_message")
        );
        let after_invalid_kind =
            session.handle_line(&command_with("c7", "s1", "t1", 0, 0, 2, "o3", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&after_invalid_kind[0].line), "status"),
            Some("ok")
        );
    }

    #[test]
    fn target_independent_commands_do_not_record_target_state() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let ping = session.handle_line(&command_with("c1", "s1", "t1", 0, 0, 1, "o1", "ping"));
        assert_eq!(
            string_field(&parse_line(&ping[0].line), "status"),
            Some("ok")
        );
        let first_target =
            session.handle_line(&command_with("c2", "s1", "t2", 0, 0, 1, "o2", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&first_target[0].line), "status"),
            Some("ok")
        );
        let switched =
            session.handle_line(&command_with("c3", "s1", "t3", 0, 0, 1, "o3", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&switched[0].line), "error_code"),
            Some("target_mismatch")
        );
    }

    #[test]
    fn mock_stop_emits_stop_event_with_advanced_generation() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let responses = session.handle_line(&command("c1", "s1", 0, 1, "o1", "mock_stop"));
        assert_eq!(responses.len(), 2);
        let stop = parse_line(&responses[1].line);
        assert_eq!(string_field(&stop, "type"), Some("stop"));
        assert_eq!(string_field(&stop, "reason"), Some("emergency_stop"));
        assert_eq!(integer_field(&stop, "interrupt_generation"), Some(1));
    }

    #[test]
    fn shutdown_requests_exit() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let responses = session.handle_line(&command("c1", "s1", 0, 1, "o1", "shutdown"));
        assert_eq!(responses.len(), 1);
        assert!(responses[0].exit_after);
    }
}
