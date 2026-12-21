use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

use super::pipeline::{Language, RecognitionResult};
use super::playback::{AudioPlayer, default_audio_player};
use super::resample::normalize_to_16k_mono;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

pub trait SpeechRecognizer: Send + Sync {
    fn recognize(
        &self,
        pcm: &[i16],
        requested_language: Option<Language>,
    ) -> Result<RecognitionResult, String>;
}

pub trait SpeechSynthesizer: Send + Sync {
    fn synthesize(&self, text: &str, language: Language) -> Result<Vec<i16>, String>;
}

#[derive(Clone)]
pub struct SpeechEngines {
    pub recognizer: Option<Arc<dyn SpeechRecognizer>>,
    pub synthesizer: Option<Arc<dyn SpeechSynthesizer>>,
    pub player: Arc<dyn AudioPlayer>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeechConfig {
    pub whisper_bin: Option<String>,
    pub whisper_model: Option<String>,
    pub piper_ja_bin: Option<String>,
    pub piper_ja_model: Option<String>,
    pub piper_ja_config: Option<String>,
    pub piper_en_bin: Option<String>,
    pub piper_en_model: Option<String>,
    pub piper_en_config: Option<String>,
    pub appdata_dir: Option<String>,
    pub recognition_language: Option<Language>,
    pub output_language: Language,
}

impl Default for SpeechConfig {
    fn default() -> Self {
        Self {
            whisper_bin: None,
            whisper_model: None,
            piper_ja_bin: None,
            piper_ja_model: None,
            piper_ja_config: None,
            piper_en_bin: None,
            piper_en_model: None,
            piper_en_config: None,
            appdata_dir: None,
            recognition_language: None,
            output_language: Language::Japanese,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeechStatus {
    pub recognition_ready: bool,
    pub synthesis_ready: bool,
    pub output_language: String,
    pub playback_active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpeechEvent {
    Recognition {
        utterance_id: u64,
        result: Result<RecognitionResult, String>,
    },
    PlaybackStarted {
        playback_id: u64,
    },
    PlaybackFinished {
        playback_id: u64,
    },
    PlaybackCancelled {
        playback_id: u64,
    },
    PlaybackError {
        playback_id: u64,
        message: String,
    },
}

pub struct SpeechRuntime {
    engines: Option<SpeechEngines>,
    output_language: Language,
    requested_language: Option<Language>,
    recognition_tx: Sender<SpeechEvent>,
    recognition_rx: Receiver<SpeechEvent>,
    playback_tx: Sender<SpeechEvent>,
    playback_rx: Receiver<SpeechEvent>,
    playback_counter: u64,
    active_playback: Option<(u64, Arc<AtomicBool>)>,
    pending_events: Vec<SpeechEvent>,
}

impl Default for SpeechRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl SpeechRuntime {
    pub fn new() -> Self {
        let (recognition_tx, recognition_rx) = mpsc::channel();
        let (playback_tx, playback_rx) = mpsc::channel();
        Self {
            engines: None,
            output_language: Language::Japanese,
            requested_language: None,
            recognition_tx,
            recognition_rx,
            playback_tx,
            playback_rx,
            playback_counter: 0,
            active_playback: None,
            pending_events: Vec::new(),
        }
    }

    pub fn with_engines(engines: SpeechEngines) -> Self {
        let mut runtime = Self::new();
        runtime.engines = Some(engines);
        runtime
    }

    pub fn configure(&mut self, config: SpeechConfig) -> SpeechStatus {
        let recognizer = match (config.whisper_bin, config.whisper_model) {
            (Some(bin), Some(model)) => {
                Some(Arc::new(WhisperCliRecognizer { bin, model }) as Arc<dyn SpeechRecognizer>)
            }
            _ => None,
        };
        let ja = match (
            config.piper_ja_bin,
            config.piper_ja_model,
            config.piper_ja_config,
        ) {
            (Some(bin), Some(model), Some(config_path)) => Some(PiperVoice {
                bin,
                model,
                config: config_path,
            }),
            _ => None,
        };
        let en = match (
            config.piper_en_bin,
            config.piper_en_model,
            config.piper_en_config,
        ) {
            (Some(bin), Some(model), Some(config_path)) => Some(PiperVoice {
                bin,
                model,
                config: config_path,
            }),
            _ => None,
        };
        let synthesizer = if ja.is_some() || en.is_some() {
            Some(Arc::new(PiperCliSynthesizer {
                ja,
                en,
                appdata_dir: config.appdata_dir,
            }) as Arc<dyn SpeechSynthesizer>)
        } else {
            None
        };
        let player = self
            .engines
            .as_ref()
            .map(|engines| engines.player.clone())
            .unwrap_or_else(default_audio_player);
        self.engines = Some(SpeechEngines {
            recognizer,
            synthesizer,
            player,
        });
        self.output_language = config.output_language;
        self.requested_language = config.recognition_language;
        self.status()
    }

    pub fn set_languages(&mut self, output: Language, recognition: Option<Language>) {
        self.output_language = output;
        self.requested_language = recognition;
    }

    pub fn status(&self) -> SpeechStatus {
        let recognition_ready = self
            .engines
            .as_ref()
            .is_some_and(|engines| engines.recognizer.is_some());
        let synthesis_ready = self
            .engines
            .as_ref()
            .is_some_and(|engines| engines.synthesizer.is_some());
        SpeechStatus {
            recognition_ready,
            synthesis_ready,
            output_language: self.output_language.code().to_string(),
            playback_active: self.active_playback.is_some(),
        }
    }

    pub fn recognition_ready(&self) -> bool {
        self.engines
            .as_ref()
            .is_some_and(|engines| engines.recognizer.is_some())
    }

    pub fn synthesis_ready(&self) -> bool {
        self.engines
            .as_ref()
            .is_some_and(|engines| engines.synthesizer.is_some())
    }

    pub fn output_language(&self) -> Language {
        self.output_language
    }

    pub fn submit_recognition(&mut self, utterance_id: u64, pcm: Vec<i16>) -> bool {
        let Some(engines) = self.engines.clone() else {
            return false;
        };
        let Some(recognizer) = engines.recognizer.clone() else {
            return false;
        };
        let sender = self.recognition_tx.clone();
        let requested = self.requested_language;
        thread::spawn(move || {
            let result = recognizer.recognize(&pcm, requested);
            let _ = sender.send(SpeechEvent::Recognition {
                utterance_id,
                result,
            });
        });
        true
    }

    pub fn speak(&mut self, text: String, language: Option<Language>) -> Result<u64, String> {
        if text.trim().is_empty() {
            return Err("speech text must not be empty".to_string());
        }
        let Some(engines) = self.engines.clone() else {
            return Err("speech synthesis is not configured".to_string());
        };
        let Some(synthesizer) = engines.synthesizer.clone() else {
            return Err("speech synthesis is not configured".to_string());
        };
        if let Some((_, flag)) = self.active_playback.take() {
            flag.store(true, Ordering::SeqCst);
        }
        self.playback_counter += 1;
        let playback_id = self.playback_counter;
        let cancel = Arc::new(AtomicBool::new(false));
        self.active_playback = Some((playback_id, Arc::clone(&cancel)));
        let sender = self.playback_tx.clone();
        let player = engines.player.clone();
        let language = language.unwrap_or(self.output_language);
        thread::spawn(move || {
            if cancel.load(Ordering::SeqCst) {
                return;
            }
            let pcm = match synthesizer.synthesize(&text, language) {
                Ok(pcm) => pcm,
                Err(message) => {
                    let _ = sender.send(SpeechEvent::PlaybackError {
                        playback_id,
                        message,
                    });
                    return;
                }
            };
            if cancel.load(Ordering::SeqCst) {
                return;
            }
            let _ = sender.send(SpeechEvent::PlaybackStarted { playback_id });
            match player.play(&pcm, &cancel) {
                Ok(()) if cancel.load(Ordering::SeqCst) => {
                    let _ = sender.send(SpeechEvent::PlaybackCancelled { playback_id });
                }
                Ok(()) => {
                    let _ = sender.send(SpeechEvent::PlaybackFinished { playback_id });
                }
                Err(message) => {
                    let _ = sender.send(SpeechEvent::PlaybackError {
                        playback_id,
                        message,
                    });
                }
            }
        });
        Ok(playback_id)
    }

    pub fn cancel_playback(&mut self) {
        if let Some((playback_id, flag)) = self.active_playback.take() {
            flag.store(true, Ordering::SeqCst);
            self.pending_events
                .push(SpeechEvent::PlaybackCancelled { playback_id });
        }
    }

    pub fn poll_events(&mut self) -> Vec<SpeechEvent> {
        let mut events = std::mem::take(&mut self.pending_events);
        while let Ok(event) = self.recognition_rx.try_recv() {
            events.push(event);
        }
        let playback_events: Vec<SpeechEvent> = self.playback_rx.try_iter().collect();
        for event in playback_events {
            let playback_id = match &event {
                SpeechEvent::PlaybackStarted { playback_id }
                | SpeechEvent::PlaybackFinished { playback_id }
                | SpeechEvent::PlaybackCancelled { playback_id }
                | SpeechEvent::PlaybackError { playback_id, .. } => *playback_id,
                SpeechEvent::Recognition { .. } => continue,
            };
            let Some((active_id, _)) = &self.active_playback else {
                continue;
            };
            if *active_id != playback_id {
                continue;
            }
            let terminal = !matches!(event, SpeechEvent::PlaybackStarted { .. });
            events.push(event);
            if terminal {
                self.active_playback = None;
            }
        }
        events
    }
}

impl Drop for SpeechRuntime {
    fn drop(&mut self) {
        if let Some((_, flag)) = self.active_playback.take() {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

fn temp_path(prefix: &str, extension: &str) -> PathBuf {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
    std::env::temp_dir().join(format!(
        "pi-skydive-{prefix}-{}-{counter}.{extension}",
        std::process::id()
    ))
}

pub fn encode_wav(pcm: &[i16]) -> Vec<u8> {
    let data_len = (pcm.len() * 2) as u32;
    let mut bytes = Vec::with_capacity(44 + data_len as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVE");
    bytes.extend_from_slice(b"fmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&16_000u32.to_le_bytes());
    bytes.extend_from_slice(&32_000u32.to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for sample in pcm {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    bytes
}

pub fn decode_wav(bytes: &[u8]) -> Result<(u16, u32, Vec<i16>), String> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("not a RIFF/WAVE file".to_string());
    }
    let mut offset = 12usize;
    let mut channels: Option<u16> = None;
    let mut sample_rate: Option<u32> = None;
    let mut bits: Option<u16> = None;
    let mut format_tag: Option<u16> = None;
    let mut data: Option<Vec<i16>> = None;
    while offset + 8 <= bytes.len() {
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let body = offset + 8;
        let end = body.saturating_add(chunk_size).min(bytes.len());
        if chunk_id == b"fmt " && end.saturating_sub(body) >= 16 {
            format_tag = Some(u16::from_le_bytes([bytes[body], bytes[body + 1]]));
            channels = Some(u16::from_le_bytes([bytes[body + 2], bytes[body + 3]]));
            sample_rate = Some(u32::from_le_bytes([
                bytes[body + 4],
                bytes[body + 5],
                bytes[body + 6],
                bytes[body + 7],
            ]));
            bits = Some(u16::from_le_bytes([bytes[body + 14], bytes[body + 15]]));
        } else if chunk_id == b"data" {
            let mut samples = Vec::with_capacity((end - body) / 2);
            let mut index = body;
            while index + 2 <= end {
                samples.push(i16::from_le_bytes([bytes[index], bytes[index + 1]]));
                index += 2;
            }
            data = Some(samples);
        }
        offset = body
            .saturating_add(chunk_size)
            .saturating_add(chunk_size % 2);
    }
    let format_tag = format_tag.ok_or_else(|| "missing fmt chunk".to_string())?;
    if format_tag != 1 {
        return Err(format!("unsupported wav format tag: {format_tag}"));
    }
    let bits = bits.ok_or_else(|| "missing fmt chunk".to_string())?;
    if bits != 16 {
        return Err(format!("unsupported wav bit depth: {bits}"));
    }
    let channels = channels.ok_or_else(|| "missing fmt chunk".to_string())?;
    let sample_rate = sample_rate.ok_or_else(|| "missing fmt chunk".to_string())?;
    let samples = data.ok_or_else(|| "missing data chunk".to_string())?;
    Ok((channels, sample_rate, samples))
}

pub fn decode_wav_to_16k_mono(bytes: &[u8]) -> Result<Vec<i16>, String> {
    let (channels, sample_rate, samples) = decode_wav(bytes)?;
    Ok(normalize_to_16k_mono(&samples, channels, sample_rate))
}

pub fn detect_language(text: &str) -> Language {
    if text.chars().any(|character| {
        matches!(
            character as u32,
            0x3040..=0x30FF | 0x4E00..=0x9FFF | 0xFF66..=0xFF9F
        )
    }) {
        Language::Japanese
    } else {
        Language::English
    }
}

pub struct WhisperCliRecognizer {
    pub bin: String,
    pub model: String,
}

impl SpeechRecognizer for WhisperCliRecognizer {
    fn recognize(
        &self,
        pcm: &[i16],
        requested_language: Option<Language>,
    ) -> Result<RecognitionResult, String> {
        let path = temp_path("whisper", "wav");
        std::fs::write(&path, encode_wav(pcm))
            .map_err(|error| format!("failed to write utterance audio: {error}"))?;
        let language_arg = requested_language.map(Language::code).unwrap_or("auto");
        let output = Command::new(&self.bin)
            .args([
                "-m",
                &self.model,
                "-f",
                path.to_str().unwrap_or_default(),
                "-l",
                language_arg,
                "-nt",
            ])
            .output();
        let _ = std::fs::remove_file(&path);
        let output = output.map_err(|error| format!("failed to run whisper: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "whisper failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if text.is_empty() {
            return Err("whisper returned no text".to_string());
        }
        let language = requested_language.unwrap_or_else(|| detect_language(&text));
        Ok(RecognitionResult { language, text })
    }
}

struct PiperVoice {
    bin: String,
    model: String,
    config: String,
}

pub struct PiperCliSynthesizer {
    ja: Option<PiperVoice>,
    en: Option<PiperVoice>,
    appdata_dir: Option<String>,
}

impl SpeechSynthesizer for PiperCliSynthesizer {
    fn synthesize(&self, text: &str, language: Language) -> Result<Vec<i16>, String> {
        let voice = match language {
            Language::Japanese => self.ja.as_ref(),
            Language::English => self.en.as_ref(),
        }
        .ok_or_else(|| format!("speech voice is not configured for {}", language.code()))?;
        let path = temp_path("piper", "wav");
        let mut command = Command::new(&voice.bin);
        command.args([
            "-m",
            &voice.model,
            "-c",
            &voice.config,
            "-f",
            path.to_str().unwrap_or_default(),
            "-t",
            text,
            "-l",
            language.code(),
        ]);
        if let Some(directory) = &self.appdata_dir {
            command.env("APPDATA", directory);
        }
        let output = command.output();
        let result = match output {
            Ok(output) if output.status.success() => std::fs::read(&path)
                .map_err(|error| format!("failed to read synthesized audio: {error}"))
                .and_then(|bytes| decode_wav_to_16k_mono(&bytes)),
            Ok(output) => Err(format!(
                "piper failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            )),
            Err(error) => Err(format!("failed to run piper: {error}")),
        };
        let _ = std::fs::remove_file(&path);
        result
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use super::{
        SpeechEngines, SpeechEvent, SpeechRecognizer, SpeechRuntime, SpeechSynthesizer, decode_wav,
        decode_wav_to_16k_mono, detect_language, encode_wav,
    };
    use crate::audio::pipeline::{Language, RecognitionResult};
    use crate::audio::playback::AudioPlayer;

    struct FakeRecognizer;

    impl SpeechRecognizer for FakeRecognizer {
        fn recognize(
            &self,
            pcm: &[i16],
            _requested_language: Option<Language>,
        ) -> Result<RecognitionResult, String> {
            if pcm.is_empty() {
                return Err("empty".to_string());
            }
            Ok(RecognitionResult {
                language: Language::English,
                text: "Stop".to_string(),
            })
        }
    }

    struct FakeSynthesizer;

    impl SpeechSynthesizer for FakeSynthesizer {
        fn synthesize(&self, _text: &str, _language: Language) -> Result<Vec<i16>, String> {
            Ok(vec![1, 2, 3, 4])
        }
    }

    struct FakePlayer {
        played: mpsc::Sender<Vec<i16>>,
        block: bool,
    }

    impl AudioPlayer for FakePlayer {
        fn play(&self, pcm: &[i16], cancel: &Arc<AtomicBool>) -> Result<(), String> {
            let _ = self.played.send(pcm.to_vec());
            if self.block {
                let deadline = Instant::now() + Duration::from_secs(2);
                while !cancel.load(Ordering::SeqCst) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(1));
                }
            }
            Ok(())
        }
    }

    fn fake_runtime(block: bool) -> (SpeechRuntime, mpsc::Receiver<Vec<i16>>) {
        let (played, played_rx) = mpsc::channel();
        let runtime = SpeechRuntime::with_engines(SpeechEngines {
            recognizer: Some(Arc::new(FakeRecognizer)),
            synthesizer: Some(Arc::new(FakeSynthesizer)),
            player: Arc::new(FakePlayer { played, block }),
        });
        (runtime, played_rx)
    }

    fn collect_events(runtime: &mut SpeechRuntime) -> Vec<SpeechEvent> {
        let mut events = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let polled = runtime.poll_events();
            if !polled.is_empty() {
                events.extend(polled);
                if events.iter().any(|event| {
                    matches!(
                        event,
                        SpeechEvent::Recognition { .. }
                            | SpeechEvent::PlaybackFinished { .. }
                            | SpeechEvent::PlaybackCancelled { .. }
                            | SpeechEvent::PlaybackError { .. }
                    )
                }) {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(2));
        }
        events
    }

    #[test]
    fn wav_round_trip_preserves_samples() {
        let pcm = vec![0, 100, -100, 32_000];
        let bytes = encode_wav(&pcm);
        let (channels, rate, decoded) = decode_wav(&bytes).expect("decode");
        assert_eq!(channels, 1);
        assert_eq!(rate, 16_000);
        assert_eq!(decoded, pcm);
        assert_eq!(decode_wav_to_16k_mono(&bytes).expect("mono"), pcm);
    }

    #[test]
    fn invalid_wav_is_rejected() {
        assert!(decode_wav(b"not a wav").is_err());
        assert!(decode_wav(&encode_wav(&[])[..20]).is_err());
    }

    #[test]
    fn language_detection_uses_japanese_characters() {
        assert_eq!(detect_language("止めて"), Language::Japanese);
        assert_eq!(detect_language("Stop"), Language::English);
    }

    #[test]
    fn recognition_runs_in_the_background_and_emits_a_result() {
        let (mut runtime, _played) = fake_runtime(false);
        assert!(runtime.status().recognition_ready);
        assert!(runtime.submit_recognition(7, vec![1, 2, 3]));
        let events = collect_events(&mut runtime);
        assert!(events.iter().any(|event| matches!(
            event,
            SpeechEvent::Recognition { utterance_id: 7, result: Ok(result) }
                if result.text == "Stop" && result.language == Language::English
        )));
    }

    #[test]
    fn speak_emits_started_and_finished_events() {
        let (mut runtime, played) = fake_runtime(false);
        let id = runtime.speak("hello".to_string(), None).expect("speak");
        assert_eq!(id, 1);
        let events = collect_events(&mut runtime);
        assert!(events.contains(&SpeechEvent::PlaybackStarted { playback_id: 1 }));
        assert!(events.contains(&SpeechEvent::PlaybackFinished { playback_id: 1 }));
        assert_eq!(played.recv().expect("played"), vec![1, 2, 3, 4]);
        assert!(!runtime.status().playback_active);
    }

    #[test]
    fn cancel_emits_cancelled_and_clears_active_playback() {
        let (mut runtime, _played) = fake_runtime(true);
        let id = runtime.speak("hello".to_string(), None).expect("speak");
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut started = false;
        while Instant::now() < deadline && !started {
            started = runtime
                .poll_events()
                .iter()
                .any(|event| matches!(event, SpeechEvent::PlaybackStarted { .. }));
            thread::sleep(Duration::from_millis(2));
        }
        assert!(started);
        runtime.cancel_playback();
        let events = collect_events(&mut runtime);
        assert!(events.contains(&SpeechEvent::PlaybackCancelled { playback_id: id }));
        assert!(!runtime.status().playback_active);
    }

    #[test]
    fn new_speak_discards_events_from_the_previous_request() {
        let (mut runtime, _played) = fake_runtime(true);
        let first = runtime.speak("first".to_string(), None).expect("speak");
        let second = runtime.speak("second".to_string(), None).expect("speak");
        assert_eq!(first, 1);
        assert_eq!(second, 2);
        runtime.cancel_playback();
        let events = collect_events(&mut runtime);
        assert!(events.iter().all(|event| match event {
            SpeechEvent::PlaybackStarted { playback_id }
            | SpeechEvent::PlaybackFinished { playback_id }
            | SpeechEvent::PlaybackCancelled { playback_id }
            | SpeechEvent::PlaybackError { playback_id, .. } => *playback_id == second,
            SpeechEvent::Recognition { .. } => true,
        }));
    }

    #[test]
    fn unconfigured_runtime_reports_not_ready() {
        let mut runtime = SpeechRuntime::new();
        let status = runtime.status();
        assert!(!status.recognition_ready);
        assert!(!status.synthesis_ready);
        assert!(!runtime.submit_recognition(1, vec![1]));
        assert_eq!(
            runtime.speak("hello".to_string(), None),
            Err("speech synthesis is not configured".to_string())
        );
    }
}
