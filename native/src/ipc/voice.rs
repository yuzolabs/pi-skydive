use std::time::Duration;

use super::json::{JsonObject, JsonValue, object_to_json};
use super::{NativeSession, Outgoing, bool_param, string_param};

use crate::audio::pipeline::Language;
use crate::audio::speech::{SpeechConfig, SpeechEvent, SpeechStatus};
use crate::audio::voice::{VoiceEvent, VoiceStatus};

pub(super) fn is_audio_command(kind: &str) -> bool {
    matches!(
        kind,
        "audio_devices"
            | "voice_start"
            | "voice_stop"
            | "voice_status"
            | "speech_configure"
            | "speech_status"
            | "speak"
            | "cancel_speech"
    )
}

pub(super) fn handle_audio_command(
    session: &mut NativeSession,
    command_id: &str,
    kind: &str,
    params: &JsonObject,
) -> Vec<Outgoing> {
    match kind {
        "audio_devices" => {
            let inputs = session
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
            vec![session.ok_response_with_data(command_id, data)]
        }
        "voice_start" => {
            let device_id = string_param(params, "device_id").map(ToString::to_string);
            let aec_enabled = bool_param(params, "aec_enabled");
            match session.voice.start(device_id) {
                Ok(_) => {
                    if let Some(enabled) = aec_enabled {
                        session.voice.set_aec_enabled(enabled);
                    }
                    let status = session.voice.status();
                    vec![session.ok_response_with_data(command_id, voice_status_to_json(&status))]
                }
                Err(message) => {
                    vec![session.error_response(command_id, "audio_failed", &message)]
                }
            }
        }
        "voice_stop" => {
            let status = session.voice.stop();
            session.speech.cancel_all();
            vec![session.ok_response_with_data(command_id, voice_status_to_json(&status))]
        }
        "voice_status" => {
            let status = session.voice.status();
            vec![session.ok_response_with_data(command_id, voice_status_to_json(&status))]
        }
        "speech_configure" => {
            let output_language = match string_param(params, "output_language") {
                None => session.speech.output_language(),
                Some(code) => match Language::parse(code) {
                    Some(language) => language,
                    None => {
                        return vec![session.error_response(
                            command_id,
                            "invalid_message",
                            &format!("unsupported output language: {code}"),
                        )];
                    }
                },
            };
            let recognition_language = match string_param(params, "recognition_language") {
                None | Some("auto") => None,
                Some(code) => match Language::parse(code) {
                    Some(language) => Some(language),
                    None => {
                        return vec![session.error_response(
                            command_id,
                            "invalid_message",
                            &format!("unsupported recognition language: {code}"),
                        )];
                    }
                },
            };
            let config = SpeechConfig {
                whisper_bin: string_param(params, "whisper_bin").map(ToString::to_string),
                whisper_model: string_param(params, "whisper_model").map(ToString::to_string),
                piper_ja_bin: string_param(params, "piper_ja_bin").map(ToString::to_string),
                piper_ja_model: string_param(params, "piper_ja_model").map(ToString::to_string),
                piper_ja_config: string_param(params, "piper_ja_config").map(ToString::to_string),
                piper_en_bin: string_param(params, "piper_en_bin").map(ToString::to_string),
                piper_en_model: string_param(params, "piper_en_model").map(ToString::to_string),
                piper_en_config: string_param(params, "piper_en_config").map(ToString::to_string),
                appdata_dir: string_param(params, "appdata_dir").map(ToString::to_string),
                recognition_language,
                output_language,
            };
            let status = session.speech.configure(config);
            vec![session.ok_response_with_data(command_id, speech_status_to_json(&status))]
        }
        "speech_status" => {
            let status = session.speech.status();
            vec![session.ok_response_with_data(command_id, speech_status_to_json(&status))]
        }
        "speak" => {
            let Some(text) = string_param(params, "text") else {
                return vec![session.error_response(
                    command_id,
                    "invalid_message",
                    "text is required",
                )];
            };
            if text.trim().is_empty() || text.chars().count() > 10_000 {
                return vec![session.error_response(
                    command_id,
                    "invalid_message",
                    "text must be non-empty and at most 10000 characters",
                )];
            }
            let language = match string_param(params, "language") {
                None => None,
                Some(code) => match Language::parse(code) {
                    Some(language) => Some(language),
                    None => {
                        return vec![session.error_response(
                            command_id,
                            "invalid_message",
                            &format!("unsupported speech language: {code}"),
                        )];
                    }
                },
            };
            match session.speech.speak(text.to_string(), language) {
                Ok(playback_id) => {
                    let data = JsonValue::Object(JsonObject::from([(
                        "playback_id".to_string(),
                        JsonValue::Integer(playback_id as i64),
                    )]));
                    vec![session.ok_response_with_data(command_id, data)]
                }
                Err(message) => {
                    vec![session.error_response(command_id, "speech_failed", &message)]
                }
            }
        }
        "cancel_speech" => {
            session.speech.cancel_all();
            vec![session.ok_response(command_id)]
        }
        _ => unreachable!("command kind was validated above"),
    }
}

impl NativeSession {
    pub fn poll_voice_events(&mut self) -> Vec<Outgoing> {
        let Some(session_id) = self.session_id.clone() else {
            return Vec::new();
        };
        let mut outgoing = Vec::new();
        for event in self.voice.poll(Duration::from_millis(0)) {
            match event {
                VoiceEvent::SpeechStarted { utterance_id } => {
                    self.speech.cancel_all();
                    outgoing.push(Outgoing {
                        line: object_to_json(&[
                            ("type", JsonValue::String("speech_started".to_string())),
                            ("session_id", JsonValue::String(session_id.clone())),
                            ("utterance_id", JsonValue::Integer(utterance_id as i64)),
                        ]),
                        exit_after: false,
                    });
                }
                VoiceEvent::SpeechFinal { utterance_id } => {
                    let pcm = self.voice.take_utterance(utterance_id);
                    let submitted =
                        pcm.is_some_and(|pcm| self.speech.submit_recognition(utterance_id, pcm));
                    if !submitted {
                        outgoing.push(Outgoing {
                            line: object_to_json(&[
                                ("type", JsonValue::String("speech_final".to_string())),
                                ("session_id", JsonValue::String(session_id.clone())),
                                ("utterance_id", JsonValue::Integer(utterance_id as i64)),
                            ]),
                            exit_after: false,
                        });
                    }
                }
                VoiceEvent::AudioError { code, message } => {
                    outgoing.push(audio_error_line(&session_id, &code, message));
                }
            }
        }
        for event in self.speech.poll_events() {
            match event {
                SpeechEvent::Recognition {
                    utterance_id,
                    result,
                } => match result {
                    Ok(recognized) => outgoing.push(Outgoing {
                        line: object_to_json(&[
                            ("type", JsonValue::String("speech_final".to_string())),
                            ("session_id", JsonValue::String(session_id.clone())),
                            ("utterance_id", JsonValue::Integer(utterance_id as i64)),
                            ("text", JsonValue::String(recognized.text)),
                            (
                                "language",
                                JsonValue::String(recognized.language.code().to_string()),
                            ),
                        ]),
                        exit_after: false,
                    }),
                    Err(message) => {
                        outgoing.push(audio_error_line(&session_id, "recognition_failed", message));
                    }
                },
                SpeechEvent::PlaybackStarted { playback_id } => {
                    outgoing.push(playback_event_line(
                        &session_id,
                        "playback_started",
                        playback_id,
                        None,
                    ));
                }
                SpeechEvent::PlaybackFinished { playback_id } => {
                    outgoing.push(playback_event_line(
                        &session_id,
                        "playback_finished",
                        playback_id,
                        None,
                    ));
                }
                SpeechEvent::PlaybackCancelled { playback_id } => {
                    outgoing.push(playback_event_line(
                        &session_id,
                        "playback_cancelled",
                        playback_id,
                        None,
                    ));
                }
                SpeechEvent::PlaybackError {
                    playback_id,
                    message,
                } => {
                    outgoing.push(playback_event_line(
                        &session_id,
                        "playback_error",
                        playback_id,
                        Some(message),
                    ));
                }
            }
        }
        outgoing
    }
}

fn voice_status_to_json(status: &VoiceStatus) -> JsonValue {
    let mut map = JsonObject::new();
    map.insert("active".to_string(), JsonValue::Bool(status.active));
    map.insert("speaking".to_string(), JsonValue::Bool(status.speaking));
    map.insert("aec_active".to_string(), JsonValue::Bool(status.aec_active));
    map.insert("barge_in".to_string(), JsonValue::Bool(status.barge_in));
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

fn speech_status_to_json(status: &SpeechStatus) -> JsonValue {
    let mut map = JsonObject::new();
    map.insert(
        "recognition_ready".to_string(),
        JsonValue::Bool(status.recognition_ready),
    );
    map.insert(
        "synthesis_ready".to_string(),
        JsonValue::Bool(status.synthesis_ready),
    );
    map.insert(
        "output_language".to_string(),
        JsonValue::String(status.output_language.clone()),
    );
    map.insert(
        "playback_active".to_string(),
        JsonValue::Bool(status.playback_active),
    );
    JsonValue::Object(map)
}

fn audio_error_line(session_id: &str, code: &str, message: String) -> Outgoing {
    Outgoing {
        line: object_to_json(&[
            ("type", JsonValue::String("audio_error".to_string())),
            ("session_id", JsonValue::String(session_id.to_string())),
            ("code", JsonValue::String(code.to_string())),
            ("message", JsonValue::String(message)),
        ]),
        exit_after: false,
    }
}

fn playback_event_line(
    session_id: &str,
    kind: &str,
    playback_id: u64,
    message: Option<String>,
) -> Outgoing {
    let mut fields = vec![
        ("type", JsonValue::String(kind.to_string())),
        ("session_id", JsonValue::String(session_id.to_string())),
        ("playback_id", JsonValue::Integer(playback_id as i64)),
    ];
    if let Some(message) = message {
        fields.push(("message", JsonValue::String(message)));
    }
    Outgoing {
        line: object_to_json(&fields),
        exit_after: false,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::time::Duration;

    use crate::audio::speech::SpeechRuntime;
    use crate::ipc::NativeSession;
    use crate::ipc::json::{JsonObject, JsonValue};

    fn parse_line(line: &str) -> JsonObject {
        crate::ipc::json::parse_object(line).expect("valid json")
    }

    fn string_field<'a>(object: &'a JsonObject, key: &str) -> Option<&'a str> {
        match object.get(key) {
            Some(JsonValue::String(value)) => Some(value),
            _ => None,
        }
    }

    fn hello() -> String {
        r#"{"type":"hello","protocol_version":4,"extension_version":"0.1.0","session_id":"s1"}"#
            .to_string()
    }

    fn command_with_params(command_id: &str, session_id: &str, kind: &str, params: &str) -> String {
        format!(
            r#"{{"type":"command","command_id":"{command_id}","session_id":"{session_id}","target_id":"t1","target_version":0,"observation_id":"obs-1","permission_generation":0,"interrupt_generation":0,"kind":"{kind}","params":{params}}}"#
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
        format!(
            r#"{{"type":"command","command_id":"{command_id}","session_id":"{session_id}","target_id":"t1","target_version":{target_version},"observation_id":"{observation_id}","permission_generation":0,"interrupt_generation":{interrupt_generation},"kind":"{kind}"}}"#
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
        assert!(!session.paused.load(std::sync::atomic::Ordering::SeqCst));
        assert!(
            !session
                .operation_active
                .load(std::sync::atomic::Ordering::SeqCst)
        );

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
    fn speech_commands_and_recognition_events() {
        use crate::audio::pipeline::{Language, RecognitionResult};
        use crate::audio::playback::AudioPlayer;
        use crate::audio::speech::{SpeechEngines, SpeechRecognizer, SpeechSynthesizer};

        struct TestRecognizer;
        impl SpeechRecognizer for TestRecognizer {
            fn recognize(
                &self,
                pcm: &[i16],
                _requested: Option<Language>,
                _cancel: &std::sync::atomic::AtomicBool,
            ) -> Result<RecognitionResult, String> {
                if pcm.is_empty() {
                    return Err("empty".to_string());
                }
                Ok(RecognitionResult {
                    language: Language::Japanese,
                    text: "止めて".to_string(),
                })
            }
        }
        struct TestSynthesizer;
        impl SpeechSynthesizer for TestSynthesizer {
            fn synthesize(
                &self,
                _text: &str,
                _language: Language,
                _cancel: &std::sync::atomic::AtomicBool,
            ) -> Result<Vec<i16>, String> {
                Ok(vec![1, 2, 3, 4])
            }
        }
        struct TestPlayer;
        impl AudioPlayer for TestPlayer {
            fn play(
                &self,
                _pcm: &[i16],
                _cancel: &Arc<std::sync::atomic::AtomicBool>,
                _position: &Arc<std::sync::atomic::AtomicU64>,
            ) -> Result<(), String> {
                Ok(())
            }
        }

        let factory = Arc::new(FakeVoiceFactory {
            sender: std::sync::Mutex::new(None),
        });
        let mut session = NativeSession::with_voice_factory(factory.clone());
        session.speech = SpeechRuntime::with_engines(SpeechEngines {
            recognizer: Some(Arc::new(TestRecognizer)),
            synthesizer: Some(Arc::new(TestSynthesizer)),
            player: Arc::new(TestPlayer),
        });
        let _ = session.handle_line(&hello());

        let status = session.handle_line(&command("c1", "s1", 0, 0, "obs-1", "speech_status"));
        let status_object = parse_line(&status[0].line);
        let data = response_data(&status_object);
        assert_eq!(data.get("recognition_ready"), Some(&JsonValue::Bool(true)));
        assert_eq!(data.get("synthesis_ready"), Some(&JsonValue::Bool(true)));
        assert_eq!(
            data.get("output_language"),
            Some(&JsonValue::String("ja".to_string()))
        );

        let speak = session.handle_line(&command_with_params(
            "c2",
            "s1",
            "speak",
            r#"{"text":"こんにちは"}"#,
        ));
        let speak_object = parse_line(&speak[0].line);
        assert_eq!(string_field(&speak_object, "status"), Some("ok"));
        assert_eq!(
            response_data(&speak_object).get("playback_id"),
            Some(&JsonValue::Integer(1))
        );

        let started = session.handle_line(&command("c3", "s1", 0, 0, "obs-1", "voice_start"));
        assert_eq!(
            string_field(&parse_line(&started[0].line), "status"),
            Some("ok")
        );
        for _ in 0..4 {
            factory.push(crate::audio::capture::CaptureMessage::Frame(speech_frame()));
        }
        for _ in 0..6 {
            factory.push(crate::audio::capture::CaptureMessage::Frame(silence_frame()));
        }

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut recognized_text: Option<String> = None;
        let mut playback_finished = false;
        while std::time::Instant::now() < deadline
            && (recognized_text.is_none() || !playback_finished)
        {
            for outgoing in session.poll_voice_events() {
                let object = parse_line(&outgoing.line);
                match string_field(&object, "type") {
                    Some("speech_final") => {
                        if let Some(text) = string_field(&object, "text") {
                            recognized_text = Some(text.to_string());
                        }
                    }
                    Some("playback_finished") => playback_finished = true,
                    _ => {}
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(recognized_text.as_deref(), Some("止めて"));
        assert!(playback_finished);

        let cancel = session.handle_line(&command("c4", "s1", 0, 0, "obs-1", "cancel_speech"));
        assert_eq!(
            string_field(&parse_line(&cancel[0].line), "status"),
            Some("ok")
        );
    }
}
