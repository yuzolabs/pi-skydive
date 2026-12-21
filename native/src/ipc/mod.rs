use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use json::{JsonObject, JsonValue, object_to_json, parse_object};

use crate::audio::capture::{CaptureFactory, default_capture_factory};
use crate::audio::voice::{VoiceEvent, VoiceInterruptHook, VoiceRuntime, VoiceStatus};
use crate::desktop;
use crate::hud::HudService;
use crate::hud::geometry::HudSpec;
use crate::input;
use crate::uia::cua;
use crate::uia::observation::{self, ObservationStore};

pub mod json;

pub const PROTOCOL_VERSION: i64 = 3;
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

#[derive(Debug)]
struct TargetTransition {
    target_id: String,
    history: TargetHistory,
}

pub struct NativeSession {
    session_id: Option<String>,
    interrupt_generation: i64,
    last_permission_generation: i64,
    current_target_id: Option<String>,
    targets: HashMap<String, TargetHistory>,
    seen_commands: HashSet<String>,
    stopped: bool,
    paused: Arc<AtomicBool>,
    interrupt_counter: Arc<AtomicU64>,
    operation_active: Arc<AtomicBool>,
    observations: ObservationStore,
    hud: HudService,
    voice: VoiceRuntime,
}

impl Default for NativeSession {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeSession {
    pub fn new() -> Self {
        Self::with_voice_factory(default_capture_factory())
    }

    pub fn with_voice_factory(factory: Arc<dyn CaptureFactory>) -> Self {
        let paused = Arc::new(AtomicBool::new(false));
        let interrupt_counter = Arc::new(AtomicU64::new(0));
        let operation_active = Arc::new(AtomicBool::new(false));
        let hook_paused = Arc::clone(&paused);
        let hook_counter = Arc::clone(&interrupt_counter);
        let hook_active = Arc::clone(&operation_active);
        let hook: VoiceInterruptHook = Arc::new(move || {
            if hook_active.load(Ordering::SeqCst) {
                hook_counter.fetch_add(1, Ordering::SeqCst);
                hook_paused.store(true, Ordering::SeqCst);
                input::release_pressed();
            }
        });
        Self {
            session_id: None,
            interrupt_generation: 0,
            last_permission_generation: 0,
            current_target_id: None,
            targets: HashMap::new(),
            seen_commands: HashSet::new(),
            stopped: false,
            paused,
            interrupt_counter,
            operation_active,
            observations: ObservationStore::new(),
            hud: HudService::new(),
            voice: VoiceRuntime::with_hooks(factory, Some(hook)),
        }
    }

    fn validate_target_command(
        &self,
        target_id: &str,
        target_version: i64,
        observation_id: &str,
        permission_generation: i64,
    ) -> Result<TargetTransition, (&'static str, &'static str)> {
        let switching_target = self.current_target_id.as_deref() != Some(target_id);
        if switching_target
            && self.current_target_id.is_some()
            && permission_generation <= self.last_permission_generation
        {
            return Err((
                "target_mismatch",
                "target_id changed without a new approval generation",
            ));
        }

        let history = self.targets.get(target_id).cloned().unwrap_or_default();
        let mut next_superseded = history.superseded_observations;
        let mut next_current_observation = history.current_observation;
        let mut next_max_version = history.max_version;
        if next_max_version.is_some_and(|max_version| target_version < max_version) {
            return Err((
                "stale_target",
                "target_version is older than the current target",
            ));
        }
        if next_superseded.contains(observation_id) {
            return Err((
                "stale_observation",
                "observation_id was superseded by a newer observation",
            ));
        }
        let version_advanced = next_max_version.is_none_or(|version| target_version > version);
        if version_advanced {
            if next_current_observation.as_deref() == Some(observation_id) {
                return Err((
                    "stale_observation",
                    "observation_id was already used for an older target version",
                ));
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

        Ok(TargetTransition {
            target_id: target_id.to_string(),
            history: TargetHistory {
                max_version: next_max_version,
                current_observation: next_current_observation,
                superseded_observations: next_superseded,
            },
        })
    }

    fn commit_target(&mut self, transition: TargetTransition, permission_generation: i64) {
        self.current_target_id = Some(transition.target_id.clone());
        self.targets
            .insert(transition.target_id, transition.history);
        self.last_permission_generation = permission_generation;
    }

    pub fn handle_line(&mut self, line: &str) -> Vec<Outgoing> {
        let object = match parse_object(line) {
            Ok(object) => object,
            Err(error) => {
                return vec![self.protocol_error("invalid_json", &error.to_string())];
            }
        };
        let is_emergency_stop = string_field(&object, "kind") == Some("emergency_stop");
        let responses = match string_field(&object, "type") {
            Some("hello") => self.handle_hello(&object),
            Some("command") => self.handle_command(&object),
            Some(other) => vec![self.protocol_error(
                "invalid_message",
                &format!("unsupported message type: {other}"),
            )],
            None => vec![self.protocol_error("invalid_message", "message type is missing")],
        };
        if is_emergency_stop {
            let _ = input::take_emergency_stop();
        }
        responses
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
                | "desktop_act"
                | "emergency_stop"
                | "interrupt"
                | "resume"
                | "audio_devices"
                | "voice_start"
                | "voice_stop"
                | "voice_status"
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
        if kind == "shutdown" {
            self.seen_commands.insert(command_id.clone());
            let _ = self.hud.clear();
            self.voice.stop();
            cua::shutdown_driver();
            input::release_pressed();
            input::disable_monitor();
            return vec![Outgoing {
                line: self.ok_response(&command_id).line,
                exit_after: true,
            }];
        }
        if kind == "interrupt" {
            match string_param(&params, "reason") {
                None | Some("speech_started") => {}
                Some(other) => {
                    return vec![self.error_response(
                        &command_id,
                        "invalid_message",
                        &format!("unsupported interrupt reason: {other}"),
                    )];
                }
            }
            self.seen_commands.insert(command_id.clone());
            if !self.stopped {
                self.interrupt_generation += 1;
                self.paused.store(true, Ordering::SeqCst);
                self.interrupt_counter.fetch_add(1, Ordering::SeqCst);
                let _ = self.hud.clear();
                input::release_pressed();
            }
            let data = JsonValue::Object(JsonObject::from([(
                "interrupt_generation".to_string(),
                JsonValue::Integer(self.interrupt_generation),
            )]));
            return vec![self.ok_response_with_data(&command_id, data)];
        }
        if kind == "resume" {
            self.seen_commands.insert(command_id.clone());
            if self.stopped {
                return vec![self.error_response(&command_id, "stopped", "session is stopped")];
            }
            self.paused.store(false, Ordering::SeqCst);
            return vec![self.ok_response(&command_id)];
        }
        if kind == "emergency_stop" {
            let reason = match string_param(&params, "reason") {
                None => "emergency_stop",
                Some(
                    reason @ ("emergency_stop" | "speech_started" | "physical_takeover"
                    | "transport_closed"),
                ) => reason,
                Some(other) => {
                    return vec![self.error_response(
                        &command_id,
                        "invalid_message",
                        &format!("unsupported stop reason: {other}"),
                    )];
                }
            };
            self.seen_commands.insert(command_id.clone());
            if self.stopped {
                return vec![self.ok_response(&command_id)];
            }
            let stop = self.stop_event(reason);
            return vec![self.ok_response(&command_id), stop];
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
        let target_scoped = matches!(kind, "observe" | "show_hud" | "desktop_act");
        let target_transition = if target_scoped {
            match self.validate_target_command(
                target_id,
                target_version,
                observation_id,
                permission_generation,
            ) {
                Ok(transition) => Some(transition),
                Err((code, message)) => {
                    return vec![self.error_response(&command_id, code, message)];
                }
            }
        } else {
            None
        };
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
                let target_hwnd = desktop::hwnd_from_target_id(target_id);
                let param_hwnd = integer_param(&params, "hwnd");
                let hwnd = match (target_hwnd, param_hwnd) {
                    (Some(from_target), Some(from_params)) if from_target != from_params => {
                        return vec![self.error_response(
                            &command_id,
                            "invalid_target",
                            "params.hwnd does not match target_id",
                        )];
                    }
                    (Some(from_target), _) => Some(from_target),
                    (None, Some(from_params)) => Some(from_params),
                    (None, None) => None,
                };
                let Some(hwnd) = hwnd else {
                    return vec![self.error_response(
                        &command_id,
                        "invalid_target",
                        "target_id does not identify a window",
                    )];
                };
                let include_image = bool_param(&params, "include_image").unwrap_or(true);
                let query = string_param(&params, "query");
                let observe_counter = self.interrupt_counter.load(Ordering::SeqCst);
                let observation_result = observation::observe(
                    target_id,
                    target_version,
                    observation_id,
                    hwnd,
                    include_image,
                    query,
                );
                match observation_result {
                    Ok(result) => {
                        if let Some(transition) = target_transition {
                            self.commit_target(transition, permission_generation);
                        }
                        if self.interrupt_counter.load(Ordering::SeqCst) == observe_counter {
                            self.paused.store(false, Ordering::SeqCst);
                        }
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
                    Ok(()) => {
                        if let Some(transition) = target_transition {
                            self.commit_target(transition, permission_generation);
                        }
                        vec![self.ok_response(&command_id)]
                    }
                    Err(message) => {
                        vec![self.error_response(&command_id, "hud_failed", &message)]
                    }
                }
            }
            "clear_hud" => match self.hud.clear() {
                Ok(()) => vec![self.ok_response(&command_id)],
                Err(message) => vec![self.error_response(&command_id, "hud_failed", &message)],
            },
            "audio_devices" => {
                let inputs = self
                    .voice
                    .devices()
                    .into_iter()
                    .map(|device| {
                        JsonValue::Object(JsonObject::from([
                            ("id".to_string(), JsonValue::String(device.id)),
                            ("name".to_string(), JsonValue::String(device.name)),
                            ("is_default".to_string(), JsonValue::Bool(device.is_default)),
                        ]))
                    })
                    .collect();
                let data = JsonValue::Object(JsonObject::from([(
                    "inputs".to_string(),
                    JsonValue::Array(inputs),
                )]));
                vec![self.ok_response_with_data(&command_id, data)]
            }
            "voice_start" => {
                let device_id = string_param(&params, "device_id").map(ToString::to_string);
                match self.voice.start(device_id) {
                    Ok(status) => {
                        vec![self.ok_response_with_data(&command_id, voice_status_to_json(&status))]
                    }
                    Err(message) => {
                        vec![self.error_response(&command_id, "audio_failed", &message)]
                    }
                }
            }
            "voice_stop" => {
                let status = self.voice.stop();
                vec![self.ok_response_with_data(&command_id, voice_status_to_json(&status))]
            }
            "voice_status" => {
                let status = self.voice.status();
                vec![self.ok_response_with_data(&command_id, voice_status_to_json(&status))]
            }
            "desktop_act" => {
                if self.paused.load(Ordering::SeqCst) {
                    return vec![self.error_response(
                        &command_id,
                        "paused",
                        "operations are paused after an interruption",
                    )];
                }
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
                let Some(hwnd) = desktop::hwnd_from_target_id(target_id) else {
                    return vec![self.error_response(
                        &command_id,
                        "invalid_target",
                        "target_id does not identify a window",
                    )];
                };
                let Some(live_window) = desktop::get_window(hwnd).ok() else {
                    return vec![self.error_response(
                        &command_id,
                        "target_missing",
                        "target window is no longer available",
                    )];
                };
                if live_window.bounds != current.window.bounds {
                    return vec![self.error_response(
                        &command_id,
                        "stale_observation",
                        "target window moved or resized since the observation",
                    )];
                }
                let action = match input::parse_action(&params) {
                    Ok(action) => action,
                    Err(message) => {
                        return vec![self.error_response(&command_id, "invalid_message", &message)];
                    }
                };
                let start_counter = self.interrupt_counter.load(Ordering::SeqCst);
                let counter = Arc::clone(&self.interrupt_counter);
                let should_stop = move || counter.load(Ordering::SeqCst) != start_counter;
                self.operation_active.store(true, Ordering::SeqCst);
                let action_result = input::execute_action(
                    &action,
                    Some(&current),
                    hwnd,
                    current.window.bounds,
                    &should_stop,
                );
                self.operation_active.store(false, Ordering::SeqCst);
                match action_result {
                    Ok(()) => {
                        if let Some(transition) = target_transition {
                            self.commit_target(transition, permission_generation);
                        }
                        vec![self.ok_response(&command_id)]
                    }
                    Err(message) if message == "stopped" => {
                        vec![self.error_response(&command_id, "stopped", "operation was stopped")]
                    }
                    Err(message) => {
                        vec![self.error_response(&command_id, "action_failed", &message)]
                    }
                }
            }
            _ => unreachable!("command kind was validated above"),
        }
    }

    fn stop_event(&mut self, reason: &str) -> Outgoing {
        let _ = self.hud.clear();
        self.voice.stop();
        cua::shutdown_driver();
        input::release_pressed();
        input::disable_monitor();
        self.interrupt_generation += 1;
        self.stopped = true;
        self.paused.store(false, Ordering::SeqCst);
        let session_id = self.session_id.clone().unwrap_or_default();
        Outgoing {
            line: object_to_json(&[
                ("type", JsonValue::String("stop".to_string())),
                ("reason", JsonValue::String(reason.to_string())),
                ("session_id", JsonValue::String(session_id)),
                (
                    "interrupt_generation",
                    JsonValue::Integer(self.interrupt_generation),
                ),
            ]),
            exit_after: false,
        }
    }

    pub fn handle_physical_stop(&mut self, reason: &str) -> Option<Outgoing> {
        if self.session_id.is_none() || self.stopped {
            return None;
        }
        Some(self.stop_event(reason))
    }

    pub fn poll_voice_events(&mut self) -> Vec<Outgoing> {
        let Some(session_id) = self.session_id.clone() else {
            return Vec::new();
        };
        let events = self.voice.poll(Duration::from_millis(0));
        events
            .into_iter()
            .map(|event| {
                let line = match event {
                    VoiceEvent::SpeechStarted { utterance_id } => object_to_json(&[
                        ("type", JsonValue::String("speech_started".to_string())),
                        ("session_id", JsonValue::String(session_id.clone())),
                        ("utterance_id", JsonValue::Integer(utterance_id as i64)),
                    ]),
                    VoiceEvent::SpeechFinal { utterance_id } => object_to_json(&[
                        ("type", JsonValue::String("speech_final".to_string())),
                        ("session_id", JsonValue::String(session_id.clone())),
                        ("utterance_id", JsonValue::Integer(utterance_id as i64)),
                    ]),
                    VoiceEvent::AudioError { code, message } => object_to_json(&[
                        ("type", JsonValue::String("audio_error".to_string())),
                        ("session_id", JsonValue::String(session_id.clone())),
                        ("code", JsonValue::String(code)),
                        ("message", JsonValue::String(message)),
                    ]),
                };
                Outgoing {
                    line,
                    exit_after: false,
                }
            })
            .collect()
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
        self.voice.stop();
        cua::shutdown_driver();
        input::release_pressed();
        input::disable_monitor();
    }
}

fn voice_status_to_json(status: &VoiceStatus) -> JsonValue {
    let mut map = JsonObject::new();
    map.insert("active".to_string(), JsonValue::Bool(status.active));
    map.insert("speaking".to_string(), JsonValue::Bool(status.speaking));
    if let Some(device_id) = &status.device_id {
        map.insert(
            "device_id".to_string(),
            JsonValue::String(device_id.clone()),
        );
    }
    if let Some(device_name) = &status.device_name {
        map.insert(
            "device_name".to_string(),
            JsonValue::String(device_name.clone()),
        );
    }
    JsonValue::Object(map)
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
    let (sender, receiver) = mpsc::channel::<String>();
    let mut session = NativeSession::new();
    let reader_counter = Arc::clone(&session.interrupt_counter);
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let reader = stdin.lock();
        for line in reader.lines() {
            match line {
                Ok(line) => {
                    let kind = parse_object(&line)
                        .ok()
                        .and_then(|object| string_field(&object, "kind").map(str::to_string));
                    if kind.as_deref() == Some("emergency_stop") {
                        input::request_emergency_stop();
                    }
                    if kind.as_deref() == Some("interrupt") {
                        reader_counter.fetch_add(1, Ordering::SeqCst);
                    }
                    if sender.send(line).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    let mut stdout = std::io::stdout();
    loop {
        let trimmed = match receiver.recv_timeout(Duration::from_millis(25)) {
            Ok(line) => Some(line.trim_end_matches(['\r', '\n']).to_string()),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
        };
        let mut should_exit = false;
        if let Some(trimmed) = trimmed
            && !trimmed.is_empty()
        {
            for outgoing in session.handle_line(&trimmed) {
                stdout.write_all(outgoing.line.as_bytes())?;
                stdout.write_all(b"\n")?;
                stdout.flush()?;
                should_exit = should_exit || outgoing.exit_after;
            }
        }
        if let Some(reason) = input::take_stop_reason()
            && let Some(outgoing) = session.handle_physical_stop(reason)
        {
            stdout.write_all(outgoing.line.as_bytes())?;
            stdout.write_all(b"\n")?;
            stdout.flush()?;
        }
        for outgoing in session.poll_voice_events() {
            stdout.write_all(outgoing.line.as_bytes())?;
            stdout.write_all(b"\n")?;
            stdout.flush()?;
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
        r#"{"type":"hello","protocol_version":3,"extension_version":"0.1.0","session_id":"s1"}"#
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

    struct FakeCapture {
        receiver: mpsc::Receiver<crate::audio::capture::CaptureMessage>,
    }

    impl crate::audio::capture::AudioCapture for FakeCapture {
        fn recv_timeout(
            &mut self,
            timeout: Duration,
        ) -> Option<crate::audio::capture::CaptureMessage> {
            self.receiver.recv_timeout(timeout).ok()
        }
    }

    struct FakeVoiceFactory {
        sender: std::sync::Mutex<Option<mpsc::Sender<crate::audio::capture::CaptureMessage>>>,
    }

    impl FakeVoiceFactory {
        fn push(&self, message: crate::audio::capture::CaptureMessage) {
            if let Ok(guard) = self.sender.lock()
                && let Some(sender) = guard.as_ref()
            {
                let _ = sender.send(message);
            }
        }
    }

    impl crate::audio::capture::CaptureFactory for FakeVoiceFactory {
        fn devices(&self) -> Vec<crate::audio::capture::AudioDeviceInfo> {
            vec![crate::audio::capture::AudioDeviceInfo {
                id: "input:0".to_string(),
                name: "Fake Mic".to_string(),
                is_default: true,
            }]
        }

        fn open(
            &self,
            _device_id: Option<&str>,
        ) -> Result<Box<dyn crate::audio::capture::AudioCapture>, String> {
            let (sender, receiver) = mpsc::channel();
            if let Ok(mut guard) = self.sender.lock() {
                *guard = Some(sender);
            }
            Ok(Box::new(FakeCapture { receiver }))
        }
    }

    fn speech_frame() -> Vec<i16> {
        (0..crate::audio::vad::FRAME_SAMPLES)
            .map(|index| if index % 2 == 0 { 8_000 } else { -8_000 })
            .collect()
    }

    fn silence_frame() -> Vec<i16> {
        vec![0; crate::audio::vad::FRAME_SAMPLES]
    }

    fn response_data(object: &JsonObject) -> &JsonObject {
        match object.get("data") {
            Some(JsonValue::Object(map)) => map,
            other => panic!("response data missing: {other:?}"),
        }
    }

    #[test]
    fn voice_commands_control_capture_and_emit_events() {
        let factory = Arc::new(FakeVoiceFactory {
            sender: std::sync::Mutex::new(None),
        });
        let mut session = NativeSession::with_voice_factory(factory.clone());
        let _ = session.handle_line(&hello());

        let devices = session.handle_line(&command("c1", "s1", 0, 0, "obs-1", "audio_devices"));
        let devices_object = parse_line(&devices[0].line);
        let data = response_data(&devices_object);
        match data.get("inputs") {
            Some(JsonValue::Array(inputs)) => assert_eq!(inputs.len(), 1),
            other => panic!("inputs missing: {other:?}"),
        }

        let started = session.handle_line(&command("c2", "s1", 0, 0, "obs-1", "voice_start"));
        let started_object = parse_line(&started[0].line);
        assert_eq!(string_field(&started_object, "status"), Some("ok"));
        match response_data(&started_object).get("active") {
            Some(JsonValue::Bool(value)) => assert!(*value),
            other => panic!("active missing: {other:?}"),
        }

        for _ in 0..4 {
            factory.push(crate::audio::capture::CaptureMessage::Frame(speech_frame()));
        }
        for _ in 0..6 {
            factory.push(crate::audio::capture::CaptureMessage::Frame(silence_frame()));
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut event_types: Vec<String> = Vec::new();
        while std::time::Instant::now() < deadline
            && !(event_types.iter().any(|kind| kind == "speech_started")
                && event_types.iter().any(|kind| kind == "speech_final"))
        {
            for outgoing in session.poll_voice_events() {
                let object = parse_line(&outgoing.line);
                event_types.push(string_field(&object, "type").unwrap_or("").to_string());
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(event_types.iter().any(|kind| kind == "speech_started"));
        assert!(event_types.iter().any(|kind| kind == "speech_final"));
        assert!(!session.paused.load(Ordering::SeqCst));
        assert!(!session.operation_active.load(Ordering::SeqCst));

        let status = session.handle_line(&command("c3", "s1", 0, 0, "obs-1", "voice_status"));
        match response_data(&parse_line(&status[0].line)).get("active") {
            Some(JsonValue::Bool(value)) => assert!(*value),
            other => panic!("active missing: {other:?}"),
        }

        factory.push(crate::audio::capture::CaptureMessage::Error(
            "device unplugged".to_string(),
        ));
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut saw_error = false;
        while std::time::Instant::now() < deadline && !saw_error {
            for outgoing in session.poll_voice_events() {
                let object = parse_line(&outgoing.line);
                if string_field(&object, "type") == Some("audio_error")
                    && string_field(&object, "code") == Some("capture_error")
                {
                    saw_error = true;
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(saw_error);

        let stopped = session.handle_line(&command("c4", "s1", 0, 0, "obs-1", "voice_stop"));
        match response_data(&parse_line(&stopped[0].line)).get("active") {
            Some(JsonValue::Bool(value)) => assert!(!*value),
            other => panic!("active missing: {other:?}"),
        }
    }

    #[test]
    fn interrupt_pauses_without_stopping_and_resume_clears_pause() {
        let mut session = NativeSession::new();
        let _ = session.handle_line(&hello());
        let interrupt = command("c1", "s1", 0, 0, "obs-1", "interrupt");
        let responses = session.handle_line(&interrupt);
        assert_eq!(responses.len(), 1);
        let object = parse_line(&responses[0].line);
        assert_eq!(string_field(&object, "status"), Some("ok"));
        let data = match object.get("data") {
            Some(JsonValue::Object(map)) => map,
            other => panic!("interrupt response data missing: {other:?}"),
        };
        assert_eq!(integer_field(data, "interrupt_generation"), Some(1));
        assert!(session.paused.load(Ordering::SeqCst));
        assert!(!session.stopped);

        let blocked = session.handle_line(&command("c2", "s1", 1, 1, "obs-1", "desktop_act"));
        let blocked_object = parse_line(&blocked[0].line);
        assert_eq!(string_field(&blocked_object, "error_code"), Some("paused"));

        let resumed = session.handle_line(&command("c3", "s1", 1, 1, "obs-1", "resume"));
        assert_eq!(
            string_field(&parse_line(&resumed[0].line), "status"),
            Some("ok")
        );
        assert!(!session.paused.load(Ordering::SeqCst));
        let after = session.handle_line(&command("c4", "s1", 1, 1, "obs-1", "desktop_act"));
        assert_ne!(
            string_field(&parse_line(&after[0].line), "error_code"),
            Some("paused")
        );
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
            Some(3)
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

    fn observe_target(
        session: &mut NativeSession,
        target_id: &str,
        target_version: i64,
        observation_id: &str,
        permission_generation: i64,
    ) -> Result<(), (&'static str, &'static str)> {
        let transition = session.validate_target_command(
            target_id,
            target_version,
            observation_id,
            permission_generation,
        )?;
        session.commit_target(transition, permission_generation);
        Ok(())
    }

    #[test]
    fn rejects_duplicate_session_mismatch_and_stopped_sessions() {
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
        let _ = session.handle_line(&command("c5", "s1", 0, 1, "o2", "emergency_stop"));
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
        observe_target(&mut session, "t1", 5, "o5", 2).unwrap();
        assert_eq!(session.current_target_id.as_deref(), Some("t1"));
        assert_eq!(session.last_permission_generation, 2);

        let stale_permission =
            session.handle_line(&command_with("c2", "s1", "t1", 0, 1, 5, "o5", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&stale_permission[0].line), "error_code"),
            Some("stale_permission_generation")
        );

        assert_eq!(
            session
                .validate_target_command("t2", 1, "o6", 2)
                .unwrap_err()
                .0,
            "target_mismatch"
        );
        assert_eq!(
            session
                .validate_target_command("t2", 1, "o6", 1)
                .unwrap_err()
                .0,
            "target_mismatch"
        );
        observe_target(&mut session, "t2", 1, "o6", 3).unwrap();

        assert_eq!(
            session
                .validate_target_command("t1", 5, "o7", 3)
                .unwrap_err()
                .0,
            "target_mismatch"
        );
        observe_target(&mut session, "t1", 5, "o7", 4).unwrap();

        assert_eq!(
            session
                .validate_target_command("t1", 4, "o8", 4)
                .unwrap_err()
                .0,
            "stale_target"
        );
        assert_eq!(
            session
                .validate_target_command("t1", 5, "o5", 4)
                .unwrap_err()
                .0,
            "stale_observation"
        );
        assert_eq!(
            session
                .validate_target_command("t2", 0, "o6", 4)
                .unwrap_err()
                .0,
            "target_mismatch"
        );
    }

    #[test]
    fn rejected_commands_do_not_mutate_target_state() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        observe_target(&mut session, "t1", 1, "o1", 0).unwrap();

        let rejected =
            session.handle_line(&command_with("c1", "s1", "t2", 0, 0, 1, "o2", "show_hud"));
        assert_eq!(
            string_field(&parse_line(&rejected[0].line), "error_code"),
            Some("target_mismatch")
        );

        let missing_observation =
            session.handle_line(&command_with("c2", "s1", "t2", 0, 1, 1, "o2", "show_hud"));
        assert_eq!(
            string_field(&parse_line(&missing_observation[0].line), "error_code"),
            Some("stale_observation")
        );
        assert_eq!(session.current_target_id.as_deref(), Some("t1"));
        assert_eq!(session.last_permission_generation, 0);

        let invalid_kind =
            session.handle_line(&command_with("c3", "s1", "t1", 0, 5, 2, "o3", "mystery"));
        assert_eq!(
            string_field(&parse_line(&invalid_kind[0].line), "error_code"),
            Some("invalid_message")
        );
        assert_eq!(session.last_permission_generation, 0);

        let transition = session
            .validate_target_command("t2", 1, "o2", 1)
            .expect("the rejected generation was not consumed");
        session.commit_target(transition, 1);
    }

    #[test]
    fn clear_hud_does_not_record_target_state() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let clear = session.handle_line(&command_with(
            "c1",
            "s1",
            "mock-target",
            0,
            0,
            0,
            "mock-observation",
            "clear_hud",
        ));
        assert_eq!(
            string_field(&parse_line(&clear[0].line), "status"),
            Some("ok")
        );
        assert_eq!(session.current_target_id, None);
        assert_eq!(session.last_permission_generation, 0);

        let ping = session.handle_line(&command_with(
            "c2",
            "s1",
            "mock-target",
            0,
            0,
            0,
            "mock-observation",
            "ping",
        ));
        assert_eq!(
            string_field(&parse_line(&ping[0].line), "status"),
            Some("ok")
        );
        assert_eq!(session.current_target_id, None);

        let transition = session
            .validate_target_command("window:10", 1, "o1", 0)
            .expect("the first observe target does not need a new generation");
        session.commit_target(transition, 0);
    }

    #[test]
    fn failed_observe_does_not_commit_target_state() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let failed = session.handle_line(&command_with(
            "c1",
            "s1",
            "window:999999999",
            0,
            0,
            1,
            "o1",
            "observe",
        ));
        assert_eq!(
            string_field(&parse_line(&failed[0].line), "error_code"),
            Some("observation_failed")
        );
        assert_eq!(session.current_target_id, None);
        assert_eq!(session.last_permission_generation, 0);

        let transition = session
            .validate_target_command("window:999999999", 1, "o2", 0)
            .expect("a failed observation must not consume the target or generation");
        session.commit_target(transition, 0);
    }

    #[test]
    fn observe_rejects_hwnd_that_disagrees_with_target_id() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let response = session.handle_line(
            r#"{"type":"command","command_id":"c1","session_id":"s1","target_id":"window:10","target_version":1,"observation_id":"o1","permission_generation":0,"interrupt_generation":0,"kind":"observe","params":{"hwnd":20}}"#,
        );
        assert_eq!(
            string_field(&parse_line(&response[0].line), "error_code"),
            Some("invalid_target")
        );
        assert_eq!(session.current_target_id, None);
    }

    #[test]
    fn emergency_stop_emits_stop_event_with_advanced_generation() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let responses = session.handle_line(&command("c1", "s1", 0, 1, "o1", "emergency_stop"));
        assert_eq!(responses.len(), 2);
        let stop = parse_line(&responses[1].line);
        assert_eq!(string_field(&stop, "type"), Some("stop"));
        assert_eq!(string_field(&stop, "reason"), Some("emergency_stop"));
        assert_eq!(integer_field(&stop, "interrupt_generation"), Some(1));
    }

    #[test]
    fn emergency_stop_flag_clears_after_command_processing() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        input::request_emergency_stop();
        let rejected = session.handle_line(&command_with(
            "c1",
            "s2",
            "t1",
            0,
            0,
            0,
            "o1",
            "emergency_stop",
        ));
        assert_eq!(
            string_field(&parse_line(&rejected[0].line), "error_code"),
            Some("session_mismatch")
        );
        assert!(!input::take_emergency_stop());
        let still_running = session.handle_line(&command("c2", "s1", 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&still_running[0].line), "status"),
            Some("ok")
        );
        input::request_emergency_stop();
        let invalid_reason = session.handle_line(
            r#"{"type":"command","command_id":"c3","session_id":"s1","target_id":"t1","target_version":0,"observation_id":"o1","permission_generation":0,"interrupt_generation":0,"kind":"emergency_stop","params":{"reason":"mystery"}}"#,
        );
        assert_eq!(
            string_field(&parse_line(&invalid_reason[0].line), "error_code"),
            Some("invalid_message")
        );
        assert!(!input::take_emergency_stop());
        let still_running = session.handle_line(&command("c4", "s1", 0, 1, "o1", "clear_hud"));
        assert_eq!(
            string_field(&parse_line(&still_running[0].line), "status"),
            Some("ok")
        );
        input::request_emergency_stop();
        let accepted = session.handle_line(
            r#"{"type":"command","command_id":"c5","session_id":"s1","target_id":"t1","target_version":0,"observation_id":"o1","permission_generation":0,"interrupt_generation":0,"kind":"emergency_stop","params":{"reason":"speech_started"}}"#,
        );
        let stop = parse_line(&accepted[1].line);
        assert_eq!(string_field(&stop, "reason"), Some("speech_started"));
        assert!(!input::take_emergency_stop());
    }

    #[test]
    fn emergency_stop_accepts_a_physical_takeover_reason_and_rejects_unknown_reasons() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let responses = session.handle_line(
            r#"{"type":"command","command_id":"c1","session_id":"s1","target_id":"t1","target_version":0,"observation_id":"o1","permission_generation":0,"interrupt_generation":0,"kind":"emergency_stop","params":{"reason":"physical_takeover"}}"#,
        );
        assert_eq!(responses.len(), 2);
        let stop = parse_line(&responses[1].line);
        assert_eq!(string_field(&stop, "reason"), Some("physical_takeover"));
        assert_eq!(integer_field(&stop, "interrupt_generation"), Some(1));

        let mut invalid = NativeSession::new();
        invalid.handle_line(&hello());
        let rejected = invalid.handle_line(
            r#"{"type":"command","command_id":"c1","session_id":"s1","target_id":"t1","target_version":0,"observation_id":"o1","permission_generation":0,"interrupt_generation":0,"kind":"emergency_stop","params":{"reason":"mystery"}}"#,
        );
        assert_eq!(
            string_field(&parse_line(&rejected[0].line), "error_code"),
            Some("invalid_message")
        );
        assert!(!invalid.stopped);
    }

    #[test]
    fn emergency_stop_is_idempotent_and_shutdown_works_after_stop() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let first = session.handle_line(&command("c1", "s1", 0, 1, "o1", "emergency_stop"));
        assert_eq!(first.len(), 2);
        let second = session.handle_line(&command("c2", "s1", 0, 1, "o1", "emergency_stop"));
        assert_eq!(second.len(), 1);
        assert_eq!(
            string_field(&parse_line(&second[0].line), "status"),
            Some("ok")
        );
        assert_eq!(session.interrupt_generation, 1);
        let stale_shutdown =
            session.handle_line(&command_with("c3", "s1", "t1", 0, 0, 1, "o1", "shutdown"));
        assert_eq!(stale_shutdown.len(), 1);
        assert!(stale_shutdown[0].exit_after);
    }

    #[test]
    fn emergency_stop_ignores_stale_generations() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        session.interrupt_generation = 5;
        let responses = session.handle_line(&command("c1", "s1", 0, 1, "o1", "emergency_stop"));
        assert_eq!(responses.len(), 2);
        let stop = parse_line(&responses[1].line);
        assert_eq!(string_field(&stop, "reason"), Some("emergency_stop"));
        assert_eq!(integer_field(&stop, "interrupt_generation"), Some(6));
    }

    #[test]
    fn desktop_act_requires_a_current_observation() {
        let mut session = NativeSession::new();
        session.handle_line(&hello());
        let responses = session.handle_line(&command("c1", "s1", 0, 1, "o1", "desktop_act"));
        assert_eq!(
            string_field(&parse_line(&responses[0].line), "error_code"),
            Some("stale_observation")
        );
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
