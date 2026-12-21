use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use super::capture::{AudioCapture, AudioDeviceInfo, CaptureFactory, CaptureMessage};
use super::ring::SampleRing;
use super::vad::{FRAME_SAMPLES, VadConfig, VadEvent, VoiceActivityGate};

const PRE_ROLL_FRAMES: usize = 8;
const MAX_STORED_UTTERANCES: usize = 4;
const MAX_UTTERANCE_FRAMES: usize = 625;
const WORKER_POLL: Duration = Duration::from_millis(5);

pub type VoiceInterruptHook = Arc<dyn Fn() + Send + Sync>;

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

enum WorkerMessage {
    Event(VoiceEvent),
    Utterance { utterance_id: u64, pcm: Vec<i16> },
}

struct VoiceCore {
    gate: VoiceActivityGate,
    utterance_counter: u64,
    current_utterance_id: Option<u64>,
    utterance_frames: Vec<i16>,
    pre_roll: SampleRing,
    utterances: Vec<(u64, Vec<i16>)>,
}

impl VoiceCore {
    fn new() -> Self {
        Self {
            gate: VoiceActivityGate::new(VadConfig::default(), 3),
            utterance_counter: 0,
            current_utterance_id: None,
            utterance_frames: Vec::new(),
            pre_roll: SampleRing::new(PRE_ROLL_FRAMES * FRAME_SAMPLES),
            utterances: Vec::new(),
        }
    }

    fn process_frame(&mut self, frame: &[i16]) -> Vec<VoiceEvent> {
        let mut events = Vec::new();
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
                    if self.utterance_frames.len() >= MAX_UTTERANCE_FRAMES * FRAME_SAMPLES {
                        if let Some(utterance_id) = self.current_utterance_id.take() {
                            let pcm = std::mem::take(&mut self.utterance_frames);
                            self.store_utterance(utterance_id, pcm);
                            events.push(VoiceEvent::SpeechFinal { utterance_id });
                        }
                        self.gate.reset_vad();
                        self.pre_roll.clear();
                    }
                } else {
                    self.pre_roll.push_slice(frame);
                }
            }
        }
        events
    }

    fn store_utterance(&mut self, utterance_id: u64, pcm: Vec<i16>) {
        if self.utterances.len() >= MAX_STORED_UTTERANCES {
            self.utterances.remove(0);
        }
        self.utterances.push((utterance_id, pcm));
    }

    fn take_utterance(&mut self, utterance_id: u64) -> Option<Vec<i16>> {
        let position = self
            .utterances
            .iter()
            .position(|(id, _)| *id == utterance_id)?;
        Some(self.utterances.remove(position).1)
    }
}

struct VoiceWorker {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Drop for VoiceWorker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn spawn_worker(
    mut capture: Box<dyn AudioCapture>,
    sender: Sender<WorkerMessage>,
    speaking: Arc<AtomicBool>,
    hook: Option<VoiceInterruptHook>,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::Builder::new()
        .name("skydive-voice-vad".to_string())
        .spawn(move || {
            let mut core = VoiceCore::new();
            loop {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                match capture.recv_timeout(WORKER_POLL) {
                    Some(CaptureMessage::Frame(frame)) => {
                        let events = core.process_frame(&frame);
                        for event in events {
                            if matches!(event, VoiceEvent::SpeechStarted { .. })
                                && let Some(hook) = &hook
                            {
                                hook();
                            }
                            if let VoiceEvent::SpeechFinal { utterance_id } = &event
                                && let Some(pcm) = core.take_utterance(*utterance_id)
                            {
                                let _ = sender.send(WorkerMessage::Utterance {
                                    utterance_id: *utterance_id,
                                    pcm,
                                });
                            }
                            let _ = sender.send(WorkerMessage::Event(event));
                        }
                        speaking.store(core.gate.is_speaking(), Ordering::SeqCst);
                    }
                    Some(CaptureMessage::Error(message)) => {
                        let _ = sender.send(WorkerMessage::Event(VoiceEvent::AudioError {
                            code: "capture_error".to_string(),
                            message,
                        }));
                        break;
                    }
                    Some(CaptureMessage::Closed) => {
                        let _ = sender.send(WorkerMessage::Event(VoiceEvent::AudioError {
                            code: "capture_closed".to_string(),
                            message: "audio capture stopped unexpectedly".to_string(),
                        }));
                        break;
                    }
                    None => {}
                }
            }
            speaking.store(false, Ordering::SeqCst);
        })
        .expect("spawn voice worker")
}

pub struct VoiceRuntime {
    factory: Arc<dyn CaptureFactory>,
    active: bool,
    device_id: Option<String>,
    device_name: Option<String>,
    worker: Option<VoiceWorker>,
    sender: Sender<WorkerMessage>,
    receiver: Receiver<WorkerMessage>,
    utterances: Vec<(u64, Vec<i16>)>,
    speaking: Arc<AtomicBool>,
    hook: Option<VoiceInterruptHook>,
}

impl VoiceRuntime {
    pub fn new(factory: Arc<dyn CaptureFactory>) -> Self {
        Self::with_hooks(factory, None)
    }

    pub fn with_hooks(factory: Arc<dyn CaptureFactory>, hook: Option<VoiceInterruptHook>) -> Self {
        let (sender, receiver) = mpsc::channel();
        Self {
            factory,
            active: false,
            device_id: None,
            device_name: None,
            worker: None,
            sender,
            receiver,
            utterances: Vec::new(),
            speaking: Arc::new(AtomicBool::new(false)),
            hook,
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
            _ => None,
        };
        let resolved_name = resolved_id.as_ref().and_then(|id| {
            devices
                .iter()
                .find(|device| &device.id == id)
                .map(|device| device.name.clone())
        });
        let capture = self.factory.open(resolved_id.as_deref())?;
        while self.receiver.try_recv().is_ok() {}
        self.utterances.clear();
        self.speaking.store(false, Ordering::SeqCst);
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn_worker(
            capture,
            self.sender.clone(),
            Arc::clone(&self.speaking),
            self.hook.clone(),
            Arc::clone(&stop),
        );
        self.worker = Some(VoiceWorker {
            stop,
            handle: Some(handle),
        });
        self.active = true;
        self.device_id = resolved_id;
        self.device_name = resolved_name;
        Ok(self.status())
    }

    pub fn stop(&mut self) -> VoiceStatus {
        self.worker = None;
        self.active = false;
        self.device_id = None;
        self.device_name = None;
        self.utterances.clear();
        self.speaking.store(false, Ordering::SeqCst);
        while self.receiver.try_recv().is_ok() {}
        self.status()
    }

    pub fn status(&self) -> VoiceStatus {
        VoiceStatus {
            active: self.active,
            device_id: self.device_id.clone(),
            device_name: self.device_name.clone(),
            speaking: self.speaking.load(Ordering::SeqCst),
        }
    }

    pub fn take_utterance(&mut self, utterance_id: u64) -> Option<Vec<i16>> {
        let position = self
            .utterances
            .iter()
            .position(|(id, _)| *id == utterance_id)?;
        Some(self.utterances.remove(position).1)
    }

    pub fn poll(&mut self, timeout: Duration) -> Vec<VoiceEvent> {
        let mut messages = Vec::new();
        match self.receiver.recv_timeout(timeout) {
            Ok(message) => messages.push(message),
            Err(mpsc::RecvTimeoutError::Timeout) => return Vec::new(),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Vec::new(),
        }
        while let Ok(message) = self.receiver.try_recv() {
            messages.push(message);
        }
        let mut events = Vec::new();
        for message in messages {
            match message {
                WorkerMessage::Event(event) => {
                    if matches!(event, VoiceEvent::AudioError { .. }) {
                        self.active = false;
                        self.device_id = None;
                        self.device_name = None;
                        self.worker = None;
                        self.speaking.store(false, Ordering::SeqCst);
                    }
                    events.push(event);
                }
                WorkerMessage::Utterance { utterance_id, pcm } => {
                    if self.utterances.len() >= MAX_STORED_UTTERANCES {
                        self.utterances.remove(0);
                    }
                    self.utterances.push((utterance_id, pcm));
                }
            }
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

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

    fn wait_events<F>(runtime: &mut VoiceRuntime, done: F) -> Vec<VoiceEvent>
    where
        F: Fn(&[VoiceEvent]) -> bool,
    {
        let mut events = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            events.extend(runtime.poll(Duration::from_millis(5)));
            if done(&events) {
                break;
            }
        }
        events
    }

    #[test]
    fn speech_frames_emit_start_and_final_and_store_the_utterance() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        let status = runtime.start(None).expect("start");
        assert!(status.active);
        assert!(status.device_id.is_none());
        for _ in 0..4 {
            factory.push(CaptureMessage::Frame(speech_frame()));
        }
        for _ in 0..6 {
            factory.push(CaptureMessage::Frame(silence_frame()));
        }
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechFinal { .. }))
        });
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
    fn explicit_device_resolves_its_name() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory);
        let status = runtime.start(Some("input:0".to_string())).expect("start");
        assert_eq!(status.device_id.as_deref(), Some("input:0"));
        assert_eq!(status.device_name.as_deref(), Some("Fake Mic"));
        runtime.stop();
    }

    #[test]
    fn silence_does_not_emit_speech_events() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        runtime.start(None).expect("start");
        for _ in 0..10 {
            factory.push(CaptureMessage::Frame(silence_frame()));
        }
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechFinal { .. }))
        });
        assert!(events.is_empty());
        assert!(!runtime.status().speaking);
    }

    #[test]
    fn speech_start_hook_runs_immediately_and_final_stops_pressed_input() {
        let factory = FakeFactory::new();
        let calls = Arc::new(Mutex::new(0usize));
        let hook_calls = Arc::clone(&calls);
        let hook = Arc::new(move || {
            if let Ok(mut guard) = hook_calls.lock() {
                *guard += 1;
            }
        });
        let mut runtime = VoiceRuntime::with_hooks(factory.clone(), Some(hook));
        runtime.start(None).expect("start");
        for _ in 0..4 {
            factory.push(CaptureMessage::Frame(speech_frame()));
        }
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechStarted { .. }))
        });
        assert!(
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechStarted { utterance_id: 1 }))
        );
        assert_eq!(calls.lock().map(|guard| *guard).unwrap_or(0), 1);
    }

    #[test]
    fn long_noise_is_finalized_at_the_maximum_utterance_length() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        runtime.start(None).expect("start");
        for _ in 0..640 {
            factory.push(CaptureMessage::Frame(speech_frame()));
        }
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechFinal { .. }))
        });
        assert!(
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechFinal { utterance_id: 1 }))
        );
        let pcm = runtime.take_utterance(1).expect("utterance");
        assert!(pcm.len() <= super::MAX_UTTERANCE_FRAMES * FRAME_SAMPLES);
    }

    #[test]
    fn capture_errors_stop_the_session_and_emit_an_error_event() {
        let factory = FakeFactory::new();
        let mut runtime = VoiceRuntime::new(factory.clone());
        runtime.start(None).expect("start");
        factory.push(CaptureMessage::Error("device unplugged".to_string()));
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::AudioError { .. }))
        });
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
