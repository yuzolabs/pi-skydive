use std::sync::Arc;
use std::time::Duration;

use super::capture::{AudioCapture, AudioDeviceInfo, CaptureFactory, CaptureMessage};
use super::ring::SampleRing;
use super::vad::{FRAME_SAMPLES, VadConfig, VadEvent, VoiceActivityGate};

const PRE_ROLL_FRAMES: usize = 8;
const MAX_STORED_UTTERANCES: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceStatus {
    pub active: bool,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub speaking: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VoiceEvent {
    SpeechStarted { utterance_id: u64 },
    SpeechFinal { utterance_id: u64 },
    AudioError { code: String, message: String },
}

pub struct VoiceRuntime {
    factory: Arc<dyn CaptureFactory>,
    capture: Option<Box<dyn AudioCapture>>,
    active: bool,
    device_id: Option<String>,
    device_name: Option<String>,
    gate: VoiceActivityGate,
    utterance_counter: u64,
    current_utterance_id: Option<u64>,
    utterance_frames: Vec<i16>,
    pre_roll: SampleRing,
    utterances: Vec<(u64, Vec<i16>)>,
}

impl VoiceRuntime {
    pub fn new(factory: Arc<dyn CaptureFactory>) -> Self {
        Self {
            factory,
            capture: None,
            active: false,
            device_id: None,
            device_name: None,
            gate: VoiceActivityGate::new(VadConfig::default(), 3),
            utterance_counter: 0,
            current_utterance_id: None,
            utterance_frames: Vec::new(),
            pre_roll: SampleRing::new(PRE_ROLL_FRAMES * FRAME_SAMPLES),
            utterances: Vec::new(),
        }
    }

    pub fn devices(&self) -> Vec<AudioDeviceInfo> {
        self.factory.devices()
    }

    pub fn start(&mut self, device_id: Option<String>) -> Result<VoiceStatus, String> {
        if self.active {
            self.stop();
        }
        let devices = self.factory.devices();
        let resolved_id = match device_id.as_deref() {
            Some(id) if !id.is_empty() && id != "default" => Some(id.to_string()),
            _ => devices
                .iter()
                .find(|device| device.is_default)
                .map(|device| device.id.clone()),
        };
        let resolved_name = resolved_id.as_ref().and_then(|id| {
            devices
                .iter()
                .find(|device| &device.id == id)
                .map(|device| device.name.clone())
        });
        let capture = self.factory.open(resolved_id.as_deref())?;
        self.capture = Some(capture);
        self.active = true;
        self.device_id = resolved_id;
        self.device_name = resolved_name;
        self.gate = VoiceActivityGate::new(VadConfig::default(), 3);
        self.current_utterance_id = None;
        self.utterance_frames.clear();
        self.pre_roll.clear();
        self.utterances.clear();
        Ok(self.status())
    }

    pub fn stop(&mut self) -> VoiceStatus {
        self.capture = None;
        self.active = false;
        self.device_id = None;
        self.device_name = None;
        self.gate = VoiceActivityGate::new(VadConfig::default(), 3);
        self.current_utterance_id = None;
        self.utterance_frames.clear();
        self.pre_roll.clear();
        self.utterances.clear();
        self.status()
    }

    pub fn status(&self) -> VoiceStatus {
        VoiceStatus {
            active: self.active,
            device_id: self.device_id.clone(),
            device_name: self.device_name.clone(),
            speaking: self.gate.is_speaking(),
        }
    }

    pub fn on_playback_started(&mut self) {
        self.gate.on_playback_started();
    }

    pub fn on_playback_finished(&mut self) {
        self.gate.on_playback_finished();
    }

    pub fn take_utterance(&mut self, utterance_id: u64) -> Option<Vec<i16>> {
        let position = self
            .utterances
            .iter()
            .position(|(id, _)| *id == utterance_id)?;
        Some(self.utterances.remove(position).1)
    }

    pub fn poll(&mut self, timeout: Duration) -> Vec<VoiceEvent> {
        if !self.active {
            return Vec::new();
        }
        let mut messages = Vec::new();
        if let Some(capture) = self.capture.as_mut() {
            let mut wait = timeout;
            while let Some(message) = capture.recv_timeout(wait) {
                let terminal = matches!(message, CaptureMessage::Error(_) | CaptureMessage::Closed);
                messages.push(message);
                if terminal {
                    break;
                }
                wait = Duration::ZERO;
            }
        }
        let mut events = Vec::new();
        for message in messages {
            match message {
                CaptureMessage::Frame(frame) => self.process_frame(&frame, &mut events),
                CaptureMessage::Error(message) => {
                    self.handle_audio_error("capture_error", message, &mut events);
                    break;
                }
                CaptureMessage::Closed => {
                    self.handle_audio_error(
                        "capture_closed",
                        "audio capture stopped unexpectedly".to_string(),
                        &mut events,
                    );
                    break;
                }
            }
        }
        events
    }

    fn process_frame(&mut self, frame: &[i16], events: &mut Vec<VoiceEvent>) {
        match self.gate.process_frame(frame) {
            Some(VadEvent::SpeechStart) => {
                self.utterance_counter += 1;
                let utterance_id = self.utterance_counter;
                self.current_utterance_id = Some(utterance_id);
                self.utterance_frames.clear();
                self.utterance_frames
                    .extend_from_slice(&self.pre_roll.snapshot());
                self.utterance_frames.extend_from_slice(frame);
                self.pre_roll.clear();
                events.push(VoiceEvent::SpeechStarted { utterance_id });
            }
            Some(VadEvent::SpeechEnd) => {
                self.utterance_frames.extend_from_slice(frame);
                if let Some(utterance_id) = self.current_utterance_id.take() {
                    if self.utterance_frames.len() >= FRAME_SAMPLES * 2 {
                        let pcm = std::mem::take(&mut self.utterance_frames);
                        self.store_utterance(utterance_id, pcm);
                        events.push(VoiceEvent::SpeechFinal { utterance_id });
                    } else {
                        self.utterance_frames.clear();
                    }
                }
                self.pre_roll.clear();
            }
            None => {
                if self.gate.is_speaking() {
                    self.utterance_frames.extend_from_slice(frame);
                } else {
                    self.pre_roll.push_slice(frame);
                }
            }
        }
    }

    fn store_utterance(&mut self, utterance_id: u64, pcm: Vec<i16>) {
        if self.utterances.len() >= MAX_STORED_UTTERANCES {
            self.utterances.remove(0);
        }
        self.utterances.push((utterance_id, pcm));
    }

    fn handle_audio_error(&mut self, code: &str, message: String, events: &mut Vec<VoiceEvent>) {
        self.capture = None;
        self.active = false;
        self.device_id = None;
        self.device_name = None;
        self.current_utterance_id = None;
        self.utterance_frames.clear();
        self.pre_roll.clear();
        events.push(VoiceEvent::AudioError {
            code: code.to_string(),
            message,
        });
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use super::{VoiceEvent, VoiceRuntime};
    use crate::audio::capture::{AudioCapture, AudioDeviceInfo, CaptureFactory, CaptureMessage};
    use crate::audio::vad::FRAME_SAMPLES;

    struct FakeCapture {
        receiver: Receiver<CaptureMessage>,
    }

    impl AudioCapture for FakeCapture {
        fn recv_timeout(&mut self, timeout: Duration) -> Option<CaptureMessage> {
            self.receiver.recv_timeout(timeout).ok()
        }
    }

    struct FakeFactory {
        devices: Vec<AudioDeviceInfo>,
        sender: Mutex<Option<Sender<CaptureMessage>>>,
        fail_open: bool,
    }

    impl FakeFactory {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                devices: vec![AudioDeviceInfo {
                    id: "input:0".to_string(),
                    name: "Fake Mic".to_string(),
                    is_default: true,
                }],
                sender: Mutex::new(None),
                fail_open: false,
            })
        }

        fn push(&self, message: CaptureMessage) {
            if let Ok(guard) = self.sender.lock()
                && let Some(sender) = guard.as_ref()
            {
                let _ = sender.send(message);
            }
        }
    }

    impl CaptureFactory for FakeFactory {
        fn devices(&self) -> Vec<AudioDeviceInfo> {
            self.devices.clone()
        }

        fn open(&self, _device_id: Option<&str>) -> Result<Box<dyn AudioCapture>, String> {
            if self.fail_open {
                return Err("device unavailable".to_string());
            }
            let (sender, receiver) = mpsc::channel();
            if let Ok(mut guard) = self.sender.lock() {
                *guard = Some(sender);
            }
            Ok(Box::new(FakeCapture { receiver }))
        }
    }

    fn speech_frame() -> Vec<i16> {
        (0..FRAME_SAMPLES)
            .map(|index| if index % 2 == 0 { 8_000 } else { -8_000 })
            .collect()
    }

    fn silence_frame() -> Vec<i16> {
        vec![0; FRAME_SAMPLES]
    }

    fn collect_events(runtime: &mut VoiceRuntime) -> Vec<VoiceEvent> {
        let mut events = Vec::new();
        for _ in 0..20 {
            let polled = runtime.poll(Duration::ZERO);
            if polled.is_empty() {
                break;
            }
            events.extend(polled);
        }
        events
    }

    #[test]
    fn speech_frames_emit_start_and_final_and_store_the_utterance() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        let status = runtime.start(None).expect("start");
        assert!(status.active);
        assert_eq!(status.device_name.as_deref(), Some("Fake Mic"));
        for _ in 0..4 {
            factory.push(CaptureMessage::Frame(speech_frame()));
        }
        for _ in 0..6 {
            factory.push(CaptureMessage::Frame(silence_frame()));
        }
        let events = collect_events(&mut runtime);
        assert!(
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechStarted { utterance_id: 1 }))
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechFinal { utterance_id: 1 }))
        );
        let pcm = runtime.take_utterance(1).expect("utterance");
        assert!(pcm.len() >= FRAME_SAMPLES * 2);
        assert!(runtime.take_utterance(1).is_none());
    }

    #[test]
    fn silence_does_not_emit_speech_events() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        runtime.start(None).expect("start");
        for _ in 0..10 {
            factory.push(CaptureMessage::Frame(silence_frame()));
        }
        assert!(collect_events(&mut runtime).is_empty());
        assert!(!runtime.status().speaking);
    }

    #[test]
    fn capture_errors_stop_the_session_and_emit_an_error_event() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        runtime.start(None).expect("start");
        factory.push(CaptureMessage::Error("device unplugged".to_string()));
        let events = collect_events(&mut runtime);
        assert!(events.iter().any(|event| matches!(
            event,
            VoiceEvent::AudioError { code, message }
                if code == "capture_error" && message == "device unplugged"
        )));
        assert!(!runtime.status().active);
        assert!(runtime.poll(Duration::ZERO).is_empty());
    }

    #[test]
    fn stop_releases_the_capture_and_clears_state() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        runtime.start(Some("input:0".to_string())).expect("start");
        let status = runtime.stop();
        assert!(!status.active);
        assert!(status.device_id.is_none());
        factory.push(CaptureMessage::Frame(speech_frame()));
        assert!(runtime.poll(Duration::ZERO).is_empty());
    }

    #[test]
    fn open_failures_are_reported() {
        let factory = Arc::new(FakeFactory {
            devices: Vec::new(),
            sender: Mutex::new(None),
            fail_open: true,
        });
        let mut runtime = VoiceRuntime::new(factory);
        assert_eq!(runtime.start(None), Err("device unavailable".to_string()));
        assert!(!runtime.status().active);
    }
}
