use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const DELAY_COMPENSATION_SAMPLES: usize = 1_024;
const ECHO_TAIL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy)]
pub struct AecConfig {
    pub taps: usize,
    pub step_size: f32,
    pub double_talk_ratio: f32,
}

impl Default for AecConfig {
    fn default() -> Self {
        Self {
            taps: 1_536,
            step_size: 0.5,
            double_talk_ratio: 0.5,
        }
    }
}

pub struct EchoCanceller {
    taps: usize,
    step_size: f32,
    double_talk_ratio: f32,
    weights: Vec<f32>,
    history: Vec<f32>,
    position: usize,
    failed: bool,
}

impl EchoCanceller {
    pub fn new(config: AecConfig) -> Self {
        let taps = config.taps.max(1);
        Self {
            taps,
            step_size: config.step_size,
            double_talk_ratio: config.double_talk_ratio,
            weights: vec![0.0; taps],
            history: vec![0.0; taps],
            position: 0,
            failed: false,
        }
    }

    pub fn reset(&mut self) {
        self.weights.fill(0.0);
        self.history.fill(0.0);
        self.position = 0;
        self.failed = false;
    }

    pub fn is_failed(&self) -> bool {
        self.failed
    }

    pub fn process(&mut self, mic: &[i16], reference: &[i16]) -> Vec<i16> {
        let mic_energy: f64 = mic
            .iter()
            .map(|sample| {
                let value = f64::from(*sample);
                value * value
            })
            .sum();
        let reference_energy: f64 = mic
            .iter()
            .enumerate()
            .map(|(index, _)| {
                let value = f64::from(reference.get(index).copied().unwrap_or(0));
                value * value
            })
            .sum();
        let double_talk = reference_energy > 1.0
            && mic_energy > reference_energy * f64::from(self.double_talk_ratio);

        let taps = self.taps;
        let mut weights = std::mem::take(&mut self.weights);
        let mut history = std::mem::take(&mut self.history);
        let mut position = self.position;
        let step_size = self.step_size;
        let mut output = Vec::with_capacity(mic.len());
        let mut failed = self.failed;

        for (index, mic_sample) in mic.iter().enumerate() {
            let reference_sample = f32::from(reference.get(index).copied().unwrap_or(0));
            position = (position + taps - 1) % taps;
            history[position] = reference_sample;
            let mut estimate = 0.0f32;
            let mut energy = 0.0f32;
            for tap in 0..taps {
                let reference_tap = history[(position + tap) % taps];
                estimate += weights[tap] * reference_tap;
                energy += reference_tap * reference_tap;
            }
            if !estimate.is_finite() || !energy.is_finite() {
                weights.fill(0.0);
                history.fill(0.0);
                position = 0;
                failed = true;
                output.extend_from_slice(&mic[index..]);
                break;
            }
            let target = f32::from(*mic_sample);
            let error = target - estimate;
            if !double_talk && energy > 1e-6 {
                let factor = step_size * error / (energy + 1e-6);
                for tap in 0..taps {
                    let reference_tap = history[(position + tap) % taps];
                    weights[tap] = (weights[tap] + factor * reference_tap).clamp(-4.0, 4.0);
                }
            }
            output.push(error.round().clamp(-32768.0, 32767.0) as i16);
        }

        self.weights = weights;
        self.history = history;
        self.position = position;
        self.failed = failed;
        output
    }

    #[cfg(test)]
    fn mark_failed(&mut self) {
        self.failed = true;
    }
}

#[derive(Clone, Default)]
pub struct PlaybackReference {
    inner: Arc<Mutex<ReferenceState>>,
}

#[derive(Default)]
struct ReferenceState {
    playback_id: u64,
    samples: Vec<i16>,
    offset: usize,
    active: bool,
    tail_until: Option<Instant>,
    position: Option<Arc<AtomicU64>>,
}

impl PlaybackReference {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub fn start(&self, playback_id: u64, samples: Vec<i16>) {
        self.start_internal(playback_id, samples, None);
    }

    pub fn start_with_position(
        &self,
        playback_id: u64,
        samples: Vec<i16>,
        position: Arc<AtomicU64>,
    ) {
        self.start_internal(playback_id, samples, Some(position));
    }

    fn start_internal(
        &self,
        playback_id: u64,
        samples: Vec<i16>,
        position: Option<Arc<AtomicU64>>,
    ) {
        if let Ok(mut state) = self.inner.lock() {
            state.playback_id = playback_id;
            state.samples = samples;
            state.offset = 0;
            state.active = true;
            state.tail_until = None;
            state.position = position;
        }
    }

    pub fn stop(&self, playback_id: u64) {
        if let Ok(mut state) = self.inner.lock()
            && state.playback_id == playback_id
        {
            state.active = false;
            state.tail_until = Some(Instant::now() + ECHO_TAIL);
        }
    }

    pub fn is_active(&self) -> bool {
        let Ok(mut state) = self.inner.lock() else {
            return false;
        };
        if state.active {
            return true;
        }
        match state.tail_until {
            Some(tail_until) if Instant::now() < tail_until => true,
            Some(_) => {
                state.tail_until = None;
                state.samples.clear();
                state.offset = 0;
                false
            }
            None => false,
        }
    }

    pub fn next_frame(&self, len: usize) -> Vec<i16> {
        let Ok(mut state) = self.inner.lock() else {
            return vec![0; len];
        };
        if !state.active && state.tail_until.is_none_or(|tail| Instant::now() >= tail) {
            return vec![0; len];
        }
        if state.active
            && let Some(position) = &state.position
        {
            let played = position.load(Ordering::SeqCst) as usize;
            if played == 0 {
                return vec![0; len];
            }
            state.offset = played.saturating_sub(DELAY_COMPENSATION_SAMPLES);
        }
        let mut frame = Vec::with_capacity(len);
        for index in 0..len {
            let sample_index = state.offset + index;
            frame.push(state.samples.get(sample_index).copied().unwrap_or(0));
        }
        state.offset = state.offset.saturating_add(len);
        frame
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use super::AecConfig;

    fn reference_signal(length: usize) -> Vec<i16> {
        let mut state = 12345u32;
        (0..length)
            .map(|_| {
                state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                let value = ((state >> 16) % 20_000) as i32 - 10_000;
                value as i16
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

    fn energy(samples: &[i16]) -> f64 {
        samples
            .iter()
            .map(|sample| {
                let value = f64::from(*sample);
                value * value
            })
            .sum()
    }

    #[test]
    fn cancels_synthetic_echo_after_convergence() {
        let frame = 512;
        let frames = 12;
        let reference = reference_signal(frame * frames + 8);
        let echo = echo_of(&reference, 8, 0.4);
        let mut canceller = super::EchoCanceller::new(AecConfig {
            taps: 64,
            step_size: 0.5,
            double_talk_ratio: 0.5,
        });
        let mut residual = Vec::new();
        let mut mic_energy = 0.0;
        for index in 0..frames {
            let start = index * frame;
            let output = canceller.process(
                &echo[start..start + frame],
                &reference[start..start + frame],
            );
            if index >= frames - 4 {
                residual.extend_from_slice(&output);
                mic_energy += energy(&echo[start..start + frame]);
            }
        }
        let residual_energy = energy(&residual);
        assert!(
            residual_energy < mic_energy * 0.3,
            "residual {residual_energy} vs mic {mic_energy}"
        );
        assert!(!canceller.is_failed());
    }

    #[test]
    fn preserves_near_end_speech_during_echo() {
        let frame = 512;
        let frames = 10;
        let reference = reference_signal(frame * frames + 8);
        let echo = echo_of(&reference, 8, 0.4);
        let mut canceller = super::EchoCanceller::new(AecConfig {
            taps: 64,
            step_size: 0.5,
            double_talk_ratio: 0.5,
        });
        for index in 0..frames - 2 {
            let start = index * frame;
            canceller.process(
                &echo[start..start + frame],
                &reference[start..start + frame],
            );
        }
        let start = (frames - 2) * frame;
        let mut mic: Vec<i16> = echo[start..start + frame].to_vec();
        let mut near_end = Vec::new();
        for (index, sample) in mic.iter_mut().enumerate() {
            let speech = if index % 2 == 0 { 6_000 } else { -6_000 };
            near_end.push(speech);
            *sample = sample.saturating_add(speech);
        }
        let output = canceller.process(&mic, &reference[start..start + frame]);
        let near_end_energy = energy(&near_end);
        let output_energy = energy(&output);
        assert!(
            output_energy > near_end_energy * 0.25,
            "near-end speech was suppressed: {output_energy} vs {near_end_energy}"
        );
    }

    #[test]
    fn reset_clears_the_failed_state() {
        let mut canceller = super::EchoCanceller::new(AecConfig::default());
        canceller.mark_failed();
        assert!(canceller.is_failed());
        canceller.reset();
        assert!(!canceller.is_failed());
    }

    #[test]
    fn playback_reference_advances_and_keeps_a_tail_after_stop() {
        let reference = super::PlaybackReference::new();
        assert!(!reference.is_active());
        reference.start(1, vec![10, 20, 30, 40]);
        assert!(reference.is_active());
        assert_eq!(reference.next_frame(2), vec![10, 20]);
        assert_eq!(reference.next_frame(2), vec![30, 40]);
        assert_eq!(reference.next_frame(2), vec![0, 0]);
        reference.stop(2);
        assert!(reference.is_active());
        reference.stop(1);
        assert!(reference.is_active());
        std::thread::sleep(Duration::from_millis(260));
        assert!(!reference.is_active());
    }

    #[test]
    fn playback_reference_waits_for_playback_to_start() {
        let reference = super::PlaybackReference::new();
        let samples: Vec<i16> = (0..20).collect();
        let position = Arc::new(AtomicU64::new(0));
        reference.start_with_position(1, samples, Arc::clone(&position));
        assert_eq!(reference.next_frame(2), vec![0, 0]);
        position.store(1_030, Ordering::SeqCst);
        assert_eq!(reference.next_frame(2), vec![6, 7]);
    }

    #[test]
    fn playback_reference_aligns_to_the_reported_position() {
        let reference = super::PlaybackReference::new();
        let samples: Vec<i16> = (0..20).collect();
        let position = Arc::new(AtomicU64::new(1_030));
        reference.start_with_position(1, samples, Arc::clone(&position));
        assert_eq!(reference.next_frame(2), vec![6, 7]);
        position.store(1_034, Ordering::SeqCst);
        assert_eq!(reference.next_frame(2), vec![10, 11]);
    }
}
