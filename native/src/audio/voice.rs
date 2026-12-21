use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use super::aec::{AecConfig, EchoCanceller, PlaybackReference};
use super::capture::{AudioCapture, AudioDeviceInfo, CaptureFactory, CaptureMessage};
use super::ring::SampleRing;
use super::vad::{FRAME_SAMPLES, VadConfig, VadEvent, VoiceActivityGate};

const PRE_ROLL_FRAMES: usize = 8;
const MAX_STORED_UTTERANCES: usize = 4;
const MAX_UTTERANCE_FRAMES: usize = 625;
const WORKER_POLL: Duration = Duration::from_millis(5);
const PLAYBACK_WARMUP_FRAMES: usize = 4;

pub type VoiceInterruptHook = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceStatus {
    pub active: bool,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub speaking: bool,
    pub aec_active: bool,
    pub barge_in: bool,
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
    aec: EchoCanceller,
    aec_enabled: bool,
    last_playback_active: bool,
    playback_warmup: usize,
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
            aec: EchoCanceller::new(AecConfig::default()),
            aec_enabled: true,
            last_playback_active: false,
            playback_warmup: 0,
            utterance_counter: 0,
            current_utterance_id: None,
            utterance_frames: Vec::new(),
            pre_roll: SampleRing::new(PRE_ROLL_FRAMES * FRAME_SAMPLES),
            utterances: Vec::new(),
        }
    }

    fn aec_ready(&self, enabled: bool) -> bool {
        enabled && !self.aec.is_failed()
    }

    fn process_captured_frame(
        &mut self,
        frame: &[i16],
        reference_frame: Option<&[i16]>,
        playback_active: bool,
        aec_enabled: bool,
    ) -> Vec<VoiceEvent> {
        let mut events = Vec::new();
        if playback_active != self.last_playback_active {
            self.last_playback_active = playback_active;
            if playback_active {
                self.gate.on_playback_started();
                self.playback_warmup = PLAYBACK_WARMUP_FRAMES;
            } else {
                self.gate.on_playback_finished();
                self.playback_warmup = 0;
            }
        }
        if aec_enabled != self.aec_enabled {
            self.aec_enabled = aec_enabled;
            self.aec.reset();
        }
        let processed: Vec<i16> = if aec_enabled && playback_active {
            self.aec.process(frame, reference_frame.unwrap_or(&[]))
        } else {
            frame.to_vec()
        };
        let aec_ok = aec_enabled && !self.aec.is_failed();
        let vad_event = if aec_enabled && playback_active && aec_ok {
            if self.playback_warmup > 0 {
                self.playback_warmup -= 1;
                self.pre_roll.push_slice(&processed);
                None
            } else {
                self.gate.process_frame_allowing_speech(&processed)
            }
        } else {
            self.gate.process_frame(&processed)
        };
        match vad_event {
            Some(VadEvent::SpeechStart) => {
                self.utterance_counter += 1;
                let utterance_id = self.utterance_counter;
                self.current_utterance_id = Some(utterance_id);
                self.utterance_frames.clear();
                self.utterance_frames
                    .extend_from_slice(&self.pre_roll.snapshot());
                self.utterance_frames.extend_from_slice(&processed);
                self.pre_roll.clear();
                events.push(VoiceEvent::SpeechStarted { utterance_id });
            }
            Some(VadEvent::SpeechEnd) => {
                self.utterance_frames.extend_from_slice(&processed);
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
                    self.utterance_frames.extend_from_slice(&processed);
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
                    self.pre_roll.push_slice(&processed);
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

struct WorkerShared {
    sender: Sender<WorkerMessage>,
    speaking: Arc<AtomicBool>,
    aec_ready: Arc<AtomicBool>,
    aec_enabled: Arc<AtomicBool>,
    reference: PlaybackReference,
    hook: Option<VoiceInterruptHook>,
    stop: Arc<AtomicBool>,
}

fn spawn_worker(mut capture: Box<dyn AudioCapture>, shared: WorkerShared) -> JoinHandle<()> {
    thread::Builder::new()
        .name("skydive-voice-vad".to_string())
        .spawn(move || {
            let mut core = VoiceCore::new();
            loop {
                if shared.stop.load(Ordering::SeqCst) {
                    break;
                }
                match capture.recv_timeout(WORKER_POLL) {
                    Some(CaptureMessage::Frame(frame)) => {
                        let playback_active = shared.reference.is_active();
                        let reference_frame = if playback_active {
                            Some(shared.reference.next_frame(frame.len()))
                        } else {
                            None
                        };
                        let enabled = shared.aec_enabled.load(Ordering::SeqCst);
                        let events = core.process_captured_frame(
                            &frame,
                            reference_frame.as_deref(),
                            playback_active,
                            enabled,
                        );
                        shared
                            .aec_ready
                            .store(core.aec_ready(enabled), Ordering::SeqCst);
                        for event in events {
                            if matches!(event, VoiceEvent::SpeechStarted { .. })
                                && let Some(hook) = &shared.hook
                            {
                                hook();
                            }
                            if let VoiceEvent::SpeechFinal { utterance_id } = &event
                                && let Some(pcm) = core.take_utterance(*utterance_id)
                            {
                                let _ = shared.sender.send(WorkerMessage::Utterance {
                                    utterance_id: *utterance_id,
                                    pcm,
                                });
                            }
                            let _ = shared.sender.send(WorkerMessage::Event(event));
                        }
                        shared
                            .speaking
                            .store(core.gate.is_speaking(), Ordering::SeqCst);
                    }
                    Some(CaptureMessage::Error(message)) => {
                        let _ = shared
                            .sender
                            .send(WorkerMessage::Event(VoiceEvent::AudioError {
                                code: "capture_error".to_string(),
                                message,
                            }));
                        break;
                    }
                    None => {}
                }
            }
            shared.speaking.store(false, Ordering::SeqCst);
            shared.aec_ready.store(false, Ordering::SeqCst);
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
    aec_ready: Arc<AtomicBool>,
    aec_enabled: Arc<AtomicBool>,
    reference: PlaybackReference,
    hook: Option<VoiceInterruptHook>,
}

impl VoiceRuntime {
    #[cfg(test)]
    pub fn new(factory: Arc<dyn CaptureFactory>) -> Self {
        Self::with_hooks_and_reference(factory, None, PlaybackReference::new())
    }

    #[cfg(test)]
    pub fn with_hooks(factory: Arc<dyn CaptureFactory>, hook: Option<VoiceInterruptHook>) -> Self {
        Self::with_hooks_and_reference(factory, hook, PlaybackReference::new())
    }

    pub fn with_hooks_and_reference(
        factory: Arc<dyn CaptureFactory>,
        hook: Option<VoiceInterruptHook>,
        reference: PlaybackReference,
    ) -> Self {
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
            aec_ready: Arc::new(AtomicBool::new(false)),
            aec_enabled: Arc::new(AtomicBool::new(true)),
            reference,
            hook,
        }
    }

    pub fn set_aec_enabled(&mut self, enabled: bool) {
        self.aec_enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            self.aec_ready.store(false, Ordering::SeqCst);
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
        self.aec_ready.store(false, Ordering::SeqCst);
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn_worker(
            capture,
            WorkerShared {
                sender: self.sender.clone(),
                speaking: Arc::clone(&self.speaking),
                aec_ready: Arc::clone(&self.aec_ready),
                aec_enabled: Arc::clone(&self.aec_enabled),
                reference: self.reference.clone(),
                hook: self.hook.clone(),
                stop: Arc::clone(&stop),
            },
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
        self.aec_ready.store(false, Ordering::SeqCst);
        while self.receiver.try_recv().is_ok() {}
        self.status()
    }

    pub fn status(&self) -> VoiceStatus {
        let aec_active = self.aec_ready.load(Ordering::SeqCst);
        VoiceStatus {
            active: self.active,
            device_id: self.device_id.clone(),
            device_name: self.device_name.clone(),
            speaking: self.speaking.load(Ordering::SeqCst),
            aec_active,
            barge_in: aec_active,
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
                        self.aec_ready.store(false, Ordering::SeqCst);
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
    use crate::audio::aec::PlaybackReference;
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

    fn reference_signal(length: usize) -> Vec<i16> {
        let mut state = 4321u32;
        (0..length)
            .map(|_| {
                state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                (((state >> 16) % 24_000) as i32 - 12_000) as i16
            })
            .collect()
    }

    fn echo_of(reference: &[i16], delay: usize, gain: f32) -> Vec<i16> {
        (0..reference.len())
            .map(|index| {
                if index < delay {
                    0
                } else {
                    (f32::from(reference[index - delay]) * gain) as i16
                }
            })
            .collect()
    }

    fn wait_events<F>(runtime: &mut VoiceRuntime, done: F) -> Vec<VoiceEvent>
    where
        F: Fn(&[VoiceEvent]) -> bool,
    {
        let mut events = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(3);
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
    fn speech_start_hook_runs_immediately() {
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

    #[test]
    fn barge_in_detects_near_end_speech_during_playback() {
        let factory = FakeFactory::new();
        let reference = PlaybackReference::new();
        let mut runtime =
            VoiceRuntime::with_hooks_and_reference(factory.clone(), None, reference.clone());
        runtime.start(None).expect("start");
        let frame = FRAME_SAMPLES;
        let samples = reference_signal(frame * 24 + 8);
        reference.start(1, samples.clone());
        let echo = echo_of(&samples, 8, 0.4);
        for index in 0..8 {
            factory.push(CaptureMessage::Frame(
                echo[index * frame..(index + 1) * frame].to_vec(),
            ));
        }
        let mut detected = false;
        for index in 8..14 {
            let mut frame_samples = echo[index * frame..(index + 1) * frame].to_vec();
            for (offset, sample) in frame_samples.iter_mut().enumerate() {
                let speech = if offset % 2 == 0 { 8_000 } else { -8_000 };
                *sample = sample.saturating_add(speech);
            }
            factory.push(CaptureMessage::Frame(frame_samples));
            let events = wait_events(&mut runtime, |events| {
                events
                    .iter()
                    .any(|event| matches!(event, VoiceEvent::SpeechStarted { .. }))
            });
            if events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechStarted { .. }))
            {
                detected = true;
                break;
            }
        }
        assert!(
            detected,
            "near-end speech during playback should trigger barge-in"
        );
        assert!(runtime.status().barge_in);
    }

    #[test]
    fn echo_only_during_playback_does_not_trigger_barge_in() {
        let factory = FakeFactory::new();
        let reference = PlaybackReference::new();
        let mut runtime =
            VoiceRuntime::with_hooks_and_reference(factory.clone(), None, reference.clone());
        runtime.start(None).expect("start");
        let frame = FRAME_SAMPLES;
        let samples = reference_signal(frame * 24 + 8);
        reference.start(1, samples.clone());
        let echo = echo_of(&samples, 8, 0.4);
        for index in 0..20 {
            factory.push(CaptureMessage::Frame(
                echo[index * frame..(index + 1) * frame].to_vec(),
            ));
        }
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechStarted { .. }))
        });
        assert!(
            events
                .iter()
                .all(|event| !matches!(event, VoiceEvent::SpeechStarted { .. })),
            "self echo triggered speech"
        );
    }

    #[test]
    fn disabled_aec_falls_back_to_suppressing_playback() {
        let factory = FakeFactory::new();
        let reference = PlaybackReference::new();
        let mut runtime =
            VoiceRuntime::with_hooks_and_reference(factory.clone(), None, reference.clone());
        runtime.start(None).expect("start");
        runtime.set_aec_enabled(false);
        let frame = FRAME_SAMPLES;
        reference.start(1, reference_signal(frame * 16));
        for _ in 0..6 {
            let mut frame_samples = vec![0i16; frame];
            for (offset, sample) in frame_samples.iter_mut().enumerate() {
                *sample = if offset % 2 == 0 { 8_000 } else { -8_000 };
            }
            factory.push(CaptureMessage::Frame(frame_samples));
        }
        let events = wait_events(&mut runtime, |events| {
            events
                .iter()
                .any(|event| matches!(event, VoiceEvent::SpeechStarted { .. }))
        });
        assert!(
            events
                .iter()
                .all(|event| !matches!(event, VoiceEvent::SpeechStarted { .. }))
        );
        assert!(!runtime.status().barge_in);
    }
}
