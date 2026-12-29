pub const SAMPLE_RATE: u32 = 16_000;
pub const FRAME_SAMPLES: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VadEvent {
    SpeechStart,
    SpeechEnd,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VadConfig {
    pub speech_threshold: f32,
    pub min_speech_frames: usize,
    pub min_silence_frames: usize,
}

impl Default for VadConfig {
    fn default() -> Self {
        Self {
            speech_threshold: 0.05,
            min_speech_frames: 2,
            min_silence_frames: 3,
        }
    }
}

pub struct EnergyVad {
    config: VadConfig,
    in_speech: bool,
    speech_frames: usize,
    silence_frames: usize,
}

impl EnergyVad {
    pub fn new(config: VadConfig) -> Self {
        Self {
            config,
            in_speech: false,
            speech_frames: 0,
            silence_frames: 0,
        }
    }

    pub fn is_speaking(&self) -> bool {
        self.in_speech
    }

    pub fn process_frame(&mut self, frame: &[i16]) -> Option<VadEvent> {
        let rms = root_mean_square(frame);
        if rms >= self.config.speech_threshold {
            self.speech_frames += 1;
            self.silence_frames = 0;
            if !self.in_speech && self.speech_frames >= self.config.min_speech_frames {
                self.in_speech = true;
                return Some(VadEvent::SpeechStart);
            }
        } else {
            self.silence_frames += 1;
            self.speech_frames = 0;
            if self.in_speech && self.silence_frames >= self.config.min_silence_frames {
                self.in_speech = false;
                return Some(VadEvent::SpeechEnd);
            }
        }
        None
    }

    pub fn reset(&mut self) {
        self.in_speech = false;
        self.speech_frames = 0;
        self.silence_frames = 0;
    }
}

pub fn root_mean_square(frame: &[i16]) -> f32 {
    if frame.is_empty() {
        return 0.0;
    }
    let sum: f64 = frame
        .iter()
        .map(|sample| {
            let normalized = f64::from(*sample) / f64::from(i16::MAX);
            normalized * normalized
        })
        .sum();
    (sum / frame.len() as f64).sqrt() as f32
}

pub struct LoopbackSuppressor {
    tail_frames: usize,
    frame_index: usize,
    playback_active: bool,
    suppress_until_frame: usize,
}

impl LoopbackSuppressor {
    pub fn new(tail_frames: usize) -> Self {
        Self {
            tail_frames,
            frame_index: 0,
            playback_active: false,
            suppress_until_frame: 0,
        }
    }

    pub fn on_playback_started(&mut self) {
        self.playback_active = true;
        self.suppress_until_frame = self.frame_index.saturating_add(self.tail_frames);
    }

    pub fn on_playback_finished(&mut self) {
        self.playback_active = false;
        self.suppress_until_frame = self.frame_index.saturating_add(self.tail_frames);
    }

    pub fn is_suppressed(&mut self) -> bool {
        let suppressed = self.playback_active || self.frame_index < self.suppress_until_frame;
        self.frame_index = self.frame_index.saturating_add(1);
        suppressed
    }
}

pub struct VoiceActivityGate {
    vad: EnergyVad,
    suppressor: LoopbackSuppressor,
}

impl VoiceActivityGate {
    pub fn new(vad_config: VadConfig, loopback_tail_frames: usize) -> Self {
        Self {
            vad: EnergyVad::new(vad_config),
            suppressor: LoopbackSuppressor::new(loopback_tail_frames),
        }
    }

    pub fn on_playback_started(&mut self) {
        self.suppressor.on_playback_started();
        self.vad.reset();
    }

    pub fn on_playback_finished(&mut self) {
        self.suppressor.on_playback_finished();
    }

    pub fn process_frame(&mut self, frame: &[i16]) -> Option<VadEvent> {
        if self.suppressor.is_suppressed() {
            return None;
        }
        self.vad.process_frame(frame)
    }

    pub fn process_frame_allowing_speech(&mut self, frame: &[i16]) -> Option<VadEvent> {
        let _ = self.suppressor.is_suppressed();
        self.vad.process_frame(frame)
    }

    pub fn reset_vad(&mut self) {
        self.vad.reset();
    }

    pub fn is_speaking(&self) -> bool {
        self.vad.is_speaking()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        EnergyVad, FRAME_SAMPLES, LoopbackSuppressor, VadConfig, VadEvent, VoiceActivityGate,
    };

    fn silence_frame() -> Vec<i16> {
        vec![0; FRAME_SAMPLES]
    }

    fn noise_frame(amplitude: i16) -> Vec<i16> {
        (0..FRAME_SAMPLES)
            .map(|index| {
                if index % 2 == 0 {
                    amplitude
                } else {
                    -amplitude
                }
            })
            .collect()
    }

    fn speech_frame() -> Vec<i16> {
        noise_frame(8_000)
    }

    #[test]
    fn silence_and_low_noise_never_start_speech() {
        let mut vad = EnergyVad::new(VadConfig::default());
        for _ in 0..50 {
            assert_eq!(vad.process_frame(&silence_frame()), None);
            assert_eq!(vad.process_frame(&noise_frame(500)), None);
        }
        assert!(!vad.is_speaking());
    }

    #[test]
    fn speech_burst_emits_start_and_end() {
        let mut vad = EnergyVad::new(VadConfig::default());
        assert_eq!(vad.process_frame(&speech_frame()), None);
        assert_eq!(
            vad.process_frame(&speech_frame()),
            Some(VadEvent::SpeechStart)
        );
        assert!(vad.is_speaking());
        for _ in 0..2 {
            assert_eq!(vad.process_frame(&silence_frame()), None);
        }
        assert_eq!(
            vad.process_frame(&silence_frame()),
            Some(VadEvent::SpeechEnd)
        );
        assert!(!vad.is_speaking());
    }

    #[test]
    fn loopback_suppression_covers_playback_and_tail() {
        let mut suppressor = LoopbackSuppressor::new(3);
        suppressor.on_playback_started();
        assert!(suppressor.is_suppressed());
        suppressor.on_playback_finished();
        assert!(suppressor.is_suppressed());
        assert!(suppressor.is_suppressed());
        assert!(suppressor.is_suppressed());
        assert!(!suppressor.is_suppressed());
    }

    #[test]
    fn gate_ignores_echo_during_playback_and_resumes_after_tail() {
        let mut gate = VoiceActivityGate::new(VadConfig::default(), 2);
        assert_eq!(gate.process_frame(&speech_frame()), None);
        assert_eq!(
            gate.process_frame(&speech_frame()),
            Some(VadEvent::SpeechStart)
        );
        gate.on_playback_started();
        assert_eq!(gate.process_frame(&speech_frame()), None);
        gate.on_playback_finished();
        assert_eq!(gate.process_frame(&speech_frame()), None);
        assert_eq!(gate.process_frame(&speech_frame()), None);
        assert_eq!(gate.process_frame(&speech_frame()), None);
        assert_eq!(
            gate.process_frame(&speech_frame()),
            Some(VadEvent::SpeechStart)
        );
    }
}
