use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::aec::PlaybackReference;
use super::pipeline::{Language, RecognitionResult};
use super::playback::{AudioPlayer, default_audio_player};
use super::resample::normalize_to_16k_mono;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
type SynthSignature = (
    Option<(String, String, String)>,
    Option<(String, String, String)>,
    Option<String>,
);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const WAIT_POLL: Duration = Duration::from_millis(5);

pub trait SpeechRecognizer: Send + Sync {
    fn recognize(
        &self,
        pcm: &[i16],
        requested_language: Option<Language>,
        cancel: &AtomicBool,
    ) -> Result<RecognitionResult, String>;
}

pub trait SpeechSynthesizer: Send + Sync {
    fn synthesize(
        &self,
        text: &str,
        language: Language,
        cancel: &AtomicBool,
    ) -> Result<Vec<i16>, String>;
}

#[derive(Clone)]
pub struct SpeechEngines {
    pub recognizer: Option<Arc<dyn SpeechRecognizer>>,
    pub synthesizer: Option<Arc<dyn SpeechSynthesizer>>,
    pub player: Arc<dyn AudioPlayer>,
}

#[derive(Clone, Default)]
pub struct PlaybackCancel {
    inner: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}

impl PlaybackCancel {
    fn set(&self, flag: Arc<AtomicBool>) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(flag);
        }
    }

    fn clear(&self, flag: &Arc<AtomicBool>) {
        if let Ok(mut guard) = self.inner.lock()
            && let Some(current) = guard.as_ref()
            && Arc::ptr_eq(current, flag)
        {
            *guard = None;
        }
    }

    pub fn cancel(&self) {
        if let Ok(guard) = self.inner.lock()
            && let Some(flag) = guard.as_ref()
        {
            flag.store(true, Ordering::SeqCst);
        }
    }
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

struct RecognitionJob {
    utterance_id: u64,
    pcm: Vec<i16>,
    recognizer: Arc<dyn SpeechRecognizer>,
    requested: Option<Language>,
    cancel: Arc<AtomicBool>,
}

struct PlaybackJob {
    playback_id: u64,
    text: String,
    language: Language,
    synthesizer: Arc<dyn SpeechSynthesizer>,
    player: Arc<dyn AudioPlayer>,
    cancel: Arc<AtomicBool>,
    reference: PlaybackReference,
}

pub struct SpeechRuntime {
    engines: Option<SpeechEngines>,
    output_language: Language,
    requested_language: Option<Language>,
    recognition_tx: Option<Sender<RecognitionJob>>,
    playback_tx: Option<Sender<PlaybackJob>>,
    recognition_cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    recognition_handle: Option<JoinHandle<()>>,
    playback_handle: Option<JoinHandle<()>>,
    event_tx: Sender<SpeechEvent>,
    event_rx: Receiver<SpeechEvent>,
    playback_counter: u64,
    active_playback: Option<(u64, Arc<AtomicBool>)>,
    pending_events: Vec<SpeechEvent>,
    cancel_handle: PlaybackCancel,
    playback_active: Arc<AtomicBool>,
    synth_signature: Option<SynthSignature>,
    reference: PlaybackReference,
}

impl Default for SpeechRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl SpeechRuntime {
    pub fn new() -> Self {
        let (event_tx, event_rx) = mpsc::channel();
        let (recognition_tx, recognition_rx) = mpsc::channel::<RecognitionJob>();
        let (playback_tx, playback_rx) = mpsc::channel::<PlaybackJob>();
        let recognition_cancel: Arc<Mutex<Option<Arc<AtomicBool>>>> = Arc::new(Mutex::new(None));
        let playback_active = Arc::new(AtomicBool::new(false));
        let worker_playing = Arc::clone(&playback_active);

        let recognition_event = event_tx.clone();
        let recognition_handle = thread::Builder::new()
            .name("skydive-speech-recognition".to_string())
            .spawn(move || {
                while let Ok(job) = recognition_rx.recv() {
                    if job.cancel.load(Ordering::SeqCst) {
                        continue;
                    }
                    let result = job
                        .recognizer
                        .recognize(&job.pcm, job.requested, &job.cancel);
                    if job.cancel.load(Ordering::SeqCst) {
                        continue;
                    }
                    let _ = recognition_event.send(SpeechEvent::Recognition {
                        utterance_id: job.utterance_id,
                        result,
                    });
                }
            })
            .expect("spawn speech recognition worker");

        let playback_event = event_tx.clone();
        let playback_handle = thread::Builder::new()
            .name("skydive-speech-playback".to_string())
            .spawn(move || {
                while let Ok(job) = playback_rx.recv() {
                    if job.cancel.load(Ordering::SeqCst) {
                        continue;
                    }
                    let pcm = match job
                        .synthesizer
                        .synthesize(&job.text, job.language, &job.cancel)
                    {
                        Ok(pcm) => pcm,
                        Err(message) => {
                            if !job.cancel.load(Ordering::SeqCst) {
                                let _ = playback_event.send(SpeechEvent::PlaybackError {
                                    playback_id: job.playback_id,
                                    message,
                                });
                            }
                            continue;
                        }
                    };
                    if job.cancel.load(Ordering::SeqCst) {
                        continue;
                    }
                    let position = Arc::new(AtomicU64::new(0));
                    job.reference.start_with_position(
                        job.playback_id,
                        pcm.clone(),
                        Arc::clone(&position),
                    );
                    worker_playing.store(true, Ordering::SeqCst);
                    let _ = playback_event.send(SpeechEvent::PlaybackStarted {
                        playback_id: job.playback_id,
                    });
                    let play_result = job.player.play(&pcm, &job.cancel, &position);
                    worker_playing.store(false, Ordering::SeqCst);
                    job.reference.stop(job.playback_id);
                    match play_result {
                        Ok(()) if job.cancel.load(Ordering::SeqCst) => {
                            let _ = playback_event.send(SpeechEvent::PlaybackCancelled {
                                playback_id: job.playback_id,
                            });
                        }
                        Ok(()) => {
                            let _ = playback_event.send(SpeechEvent::PlaybackFinished {
                                playback_id: job.playback_id,
                            });
                        }
                        Err(message) => {
                            let _ = playback_event.send(SpeechEvent::PlaybackError {
                                playback_id: job.playback_id,
                                message,
                            });
                        }
                    }
                }
            })
            .expect("spawn speech playback worker");

        Self {
            engines: None,
            output_language: Language::Japanese,
            requested_language: None,
            recognition_tx: Some(recognition_tx),
            playback_tx: Some(playback_tx),
            recognition_cancel,
            recognition_handle: Some(recognition_handle),
            playback_handle: Some(playback_handle),
            event_tx,
            event_rx,
            playback_counter: 0,
            active_playback: None,
            pending_events: Vec::new(),
            cancel_handle: PlaybackCancel::default(),
            playback_active,
            synth_signature: None,
            reference: PlaybackReference::new(),
        }
    }

    #[cfg(test)]
    pub fn with_engines(engines: SpeechEngines) -> Self {
        let mut runtime = Self::new();
        runtime.engines = Some(engines);
        runtime
    }

    pub fn cancel_handle(&self) -> PlaybackCancel {
        self.cancel_handle.clone()
    }

    pub fn playback_active_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.playback_active)
    }

    pub fn set_playback_reference(&mut self, reference: PlaybackReference) {
        self.reference = reference;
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
        let ja_signature = ja
            .as_ref()
            .map(|voice| (voice.bin.clone(), voice.model.clone(), voice.config.clone()));
        let en_signature = en
            .as_ref()
            .map(|voice| (voice.bin.clone(), voice.model.clone(), voice.config.clone()));
        let signature = (ja_signature, en_signature, config.appdata_dir.clone());
        let has_voice = signature.0.is_some() || signature.1.is_some();
        let existing = if self.synth_signature.as_ref() == Some(&signature) {
            self.engines
                .as_ref()
                .and_then(|engines| engines.synthesizer.clone())
        } else {
            None
        };
        let synthesizer = if !has_voice {
            None
        } else if existing.is_some() {
            existing
        } else {
            Some(Arc::new(PiperCliSynthesizer {
                ja,
                en,
                appdata_dir: config.appdata_dir,
                english: Mutex::new(None),
            }) as Arc<dyn SpeechSynthesizer>)
        };
        self.synth_signature = if has_voice { Some(signature) } else { None };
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
        let Some(sender) = self.recognition_tx.as_ref() else {
            return false;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.recognition_cancel.lock() {
            *guard = Some(Arc::clone(&cancel));
        }
        sender
            .send(RecognitionJob {
                utterance_id,
                pcm,
                recognizer,
                requested: self.requested_language,
                cancel,
            })
            .is_ok()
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
        let Some(sender) = self.playback_tx.as_ref() else {
            return Err("speech runtime is stopped".to_string());
        };
        if let Some((_, flag)) = self.active_playback.take() {
            flag.store(true, Ordering::SeqCst);
            self.cancel_handle.clear(&flag);
        }
        self.playback_counter += 1;
        let playback_id = self.playback_counter;
        let cancel = Arc::new(AtomicBool::new(false));
        self.cancel_handle.set(Arc::clone(&cancel));
        self.active_playback = Some((playback_id, Arc::clone(&cancel)));
        let language = language.unwrap_or(self.output_language);
        sender
            .send(PlaybackJob {
                playback_id,
                text,
                language,
                synthesizer,
                player: engines.player.clone(),
                cancel,
                reference: self.reference.clone(),
            })
            .map_err(|_| "speech runtime is stopped".to_string())?;
        Ok(playback_id)
    }

    pub fn cancel_playback(&mut self) {
        if let Some((playback_id, flag)) = self.active_playback.take() {
            flag.store(true, Ordering::SeqCst);
            self.cancel_handle.clear(&flag);
            self.reference.stop(playback_id);
            self.pending_events
                .push(SpeechEvent::PlaybackCancelled { playback_id });
        }
    }

    pub fn cancel_all(&mut self) {
        self.cancel_playback();
        if let Ok(guard) = self.recognition_cancel.lock()
            && let Some(flag) = guard.as_ref()
        {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn poll_events(&mut self) -> Vec<SpeechEvent> {
        let mut events = std::mem::take(&mut self.pending_events);
        while let Ok(event) = self.event_rx.try_recv() {
            match event {
                SpeechEvent::Recognition { .. } => events.push(event),
                SpeechEvent::PlaybackStarted { playback_id }
                | SpeechEvent::PlaybackFinished { playback_id }
                | SpeechEvent::PlaybackCancelled { playback_id }
                | SpeechEvent::PlaybackError { playback_id, .. } => {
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
            }
        }
        events
    }
}

impl Drop for SpeechRuntime {
    fn drop(&mut self) {
        self.cancel_all();
        self.recognition_tx.take();
        self.playback_tx.take();
        if let Some(handle) = self.recognition_handle.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.playback_handle.take() {
            let _ = handle.join();
        }
        let _ = &self.event_tx;
    }
}

fn temp_path(prefix: &str, extension: &str) -> PathBuf {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
    std::env::temp_dir().join(format!(
        "pi-skydive-{prefix}-{}-{counter}.{extension}",
        std::process::id()
    ))
}

fn json_escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t")
}

pub fn normalize_recognition_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let cleaned = trimmed
        .replace("[BLANK_AUDIO]", "")
        .replace("[SILENCE]", "");
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn english_piper_args(model: &str, config: &str) -> Vec<String> {
    vec![
        "-m".to_string(),
        model.to_string(),
        "-c".to_string(),
        config.to_string(),
        "--json-input".to_string(),
        "--language".to_string(),
        "en".to_string(),
        "-s".to_string(),
        "0".to_string(),
    ]
}

pub fn safe_tts_text(text: &str) -> String {
    if text.trim_start().starts_with('-') {
        format!(" {text}")
    } else {
        text.to_string()
    }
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

pub fn is_complete_wav(bytes: &[u8]) -> bool {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return false;
    }
    let declared = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if declared.saturating_add(8) != bytes.len() {
        return false;
    }
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let chunk_id = &bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let body = offset + 8;
        if chunk_id == b"data" {
            return body.saturating_add(chunk_size) <= bytes.len();
        }
        offset = body
            .saturating_add(chunk_size)
            .saturating_add(chunk_size % 2);
    }
    false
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
        cancel: &AtomicBool,
    ) -> Result<RecognitionResult, String> {
        let path = temp_path("whisper", "wav");
        std::fs::write(&path, encode_wav(pcm))
            .map_err(|error| format!("failed to write utterance audio: {error}"))?;
        let language_arg = requested_language.map(Language::code).unwrap_or("auto");
        let child = Command::new(&self.bin)
            .args([
                "-m",
                &self.model,
                "-f",
                path.to_str().unwrap_or_default(),
                "-l",
                language_arg,
                "-nt",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let result = match child {
            Ok(mut child) => {
                let deadline = Instant::now() + COMMAND_TIMEOUT;
                loop {
                    if cancel.load(Ordering::SeqCst) {
                        let _ = child.kill();
                        let _ = child.wait();
                        break Err("cancelled".to_string());
                    }
                    match child.try_wait() {
                        Ok(Some(_)) => {
                            let output = child.wait_with_output().map_err(|error| {
                                format!("failed to collect whisper output: {error}")
                            });
                            break match output {
                                Ok(output) if output.status.success() => {
                                    let text = normalize_recognition_text(
                                        &String::from_utf8_lossy(&output.stdout),
                                    );
                                    let language = requested_language
                                        .unwrap_or_else(|| detect_language(&text));
                                    Ok(RecognitionResult { language, text })
                                }
                                Ok(output) => Err(format!(
                                    "whisper failed: {}",
                                    String::from_utf8_lossy(&output.stderr).trim()
                                )),
                                Err(error) => Err(error),
                            };
                        }
                        Ok(None) => {}
                        Err(error) => {
                            break Err(format!("failed to wait for whisper: {error}"));
                        }
                    }
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        break Err("whisper timed out".to_string());
                    }
                    thread::sleep(WAIT_POLL);
                }
            }
            Err(error) => Err(format!("failed to run whisper: {error}")),
        };
        let _ = std::fs::remove_file(&path);
        result
    }
}

struct PiperVoice {
    bin: String,
    model: String,
    config: String,
}

struct ResidentEnglishPiper {
    child: Child,
    stdin: std::process::ChildStdin,
    output_dir: PathBuf,
    counter: AtomicU64,
}

impl ResidentEnglishPiper {
    fn spawn(voice: &PiperVoice, appdata_dir: Option<&str>) -> Result<Self, String> {
        let output_dir =
            std::env::temp_dir().join(format!("pi-skydive-piper-{}", std::process::id()));
        std::fs::create_dir_all(&output_dir)
            .map_err(|error| format!("failed to create piper output dir: {error}"))?;
        let mut command = Command::new(&voice.bin);
        command
            .args(english_piper_args(&voice.model, &voice.config))
            .current_dir(&output_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(directory) = appdata_dir {
            command.env("APPDATA", directory);
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("failed to start english piper: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "failed to open english piper stdin".to_string())?;
        Ok(Self {
            child,
            stdin,
            output_dir,
            counter: AtomicU64::new(0),
        })
    }

    fn synthesize(&mut self, text: &str, cancel: &AtomicBool) -> Result<Vec<i16>, String> {
        let index = self.counter.fetch_add(1, Ordering::SeqCst);
        let relative = format!("out-{index}.wav");
        let full = self.output_dir.join(&relative);
        let _ = std::fs::remove_file(&full);
        let payload = format!(
            "{{\"text\":\"{}\",\"language\":\"en\",\"output_file\":\"{}\"}}\n",
            json_escape(text),
            relative
        );
        self.stdin
            .write_all(payload.as_bytes())
            .and_then(|_| self.stdin.flush())
            .map_err(|error| format!("failed to write to english piper: {error}"))?;
        let deadline = Instant::now() + COMMAND_TIMEOUT;
        loop {
            if cancel.load(Ordering::SeqCst) {
                self.kill();
                return Err("cancelled".to_string());
            }
            if let Ok(bytes) = std::fs::read(&full)
                && is_complete_wav(&bytes)
            {
                let result = decode_wav_to_16k_mono(&bytes);
                let _ = std::fs::remove_file(&full);
                return result;
            }
            if let Ok(Some(status)) = self.child.try_wait() {
                let _ = std::fs::remove_file(&full);
                return Err(format!("english piper exited with {status}"));
            }
            if Instant::now() >= deadline {
                self.kill();
                let _ = std::fs::remove_file(&full);
                return Err("english piper timed out".to_string());
            }
            thread::sleep(WAIT_POLL);
        }
    }

    fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.output_dir);
    }
}

impl Drop for ResidentEnglishPiper {
    fn drop(&mut self) {
        self.kill();
    }
}

pub struct PiperCliSynthesizer {
    ja: Option<PiperVoice>,
    en: Option<PiperVoice>,
    appdata_dir: Option<String>,
    english: Mutex<Option<ResidentEnglishPiper>>,
}

impl Drop for PiperCliSynthesizer {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.english.lock()
            && let Some(mut resident) = guard.take()
        {
            resident.kill();
        }
    }
}

fn run_piper_cli(
    voice: &PiperVoice,
    text: &str,
    language: &str,
    appdata_dir: Option<&str>,
    cancel: &AtomicBool,
) -> Result<Vec<i16>, String> {
    let path = temp_path("piper", "wav");
    let mut command = Command::new(&voice.bin);
    command
        .args([
            "-m",
            &voice.model,
            "-c",
            &voice.config,
            "-f",
            path.to_str().unwrap_or_default(),
            "-t",
            &safe_tts_text(text),
            "-l",
            language,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(directory) = appdata_dir {
        command.env("APPDATA", directory);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to run piper: {error}"))?;
    let deadline = Instant::now() + COMMAND_TIMEOUT;
    let status = loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            break Err("cancelled".to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                break if status.success() {
                    Ok(())
                } else {
                    let mut stderr = String::new();
                    if let Some(mut stream) = child.stderr.take() {
                        let _ = stream.read_to_string(&mut stderr);
                    }
                    Err(format!("piper failed: {}", stderr.trim()))
                };
            }
            Ok(None) => {}
            Err(error) => break Err(format!("failed to wait for piper: {error}")),
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break Err("piper timed out".to_string());
        }
        thread::sleep(WAIT_POLL);
    };
    let result = match status {
        Ok(()) => std::fs::read(&path)
            .map_err(|error| format!("failed to read synthesized audio: {error}"))
            .and_then(|bytes| decode_wav_to_16k_mono(&bytes)),
        Err(error) => Err(error),
    };
    let _ = std::fs::remove_file(&path);
    result
}

impl SpeechSynthesizer for PiperCliSynthesizer {
    fn synthesize(
        &self,
        text: &str,
        language: Language,
        cancel: &AtomicBool,
    ) -> Result<Vec<i16>, String> {
        match language {
            Language::Japanese => {
                let voice = self
                    .ja
                    .as_ref()
                    .ok_or_else(|| "speech voice is not configured for ja".to_string())?;
                run_piper_cli(voice, text, "ja", self.appdata_dir.as_deref(), cancel)
            }
            Language::English => {
                let mut guard = self
                    .english
                    .lock()
                    .map_err(|_| "english piper lock is poisoned".to_string())?;
                if guard.is_none() {
                    let voice = self
                        .en
                        .as_ref()
                        .ok_or_else(|| "speech voice is not configured for en".to_string())?;
                    *guard = Some(ResidentEnglishPiper::spawn(
                        voice,
                        self.appdata_dir.as_deref(),
                    )?);
                }
                let result = guard
                    .as_mut()
                    .ok_or_else(|| "english piper is not running".to_string())?
                    .synthesize(text, cancel);
                if result.is_err()
                    && let Some(mut resident) = guard.take()
                {
                    resident.kill();
                }
                result
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use super::{
        SpeechEngines, SpeechEvent, SpeechRecognizer, SpeechRuntime, SpeechSynthesizer, decode_wav,
        decode_wav_to_16k_mono, detect_language, encode_wav, english_piper_args, is_complete_wav,
        normalize_recognition_text, safe_tts_text,
    };
    use crate::audio::pipeline::{Language, RecognitionResult};
    use crate::audio::playback::AudioPlayer;

    struct FakeRecognizer;

    impl SpeechRecognizer for FakeRecognizer {
        fn recognize(
            &self,
            pcm: &[i16],
            _requested_language: Option<Language>,
            _cancel: &AtomicBool,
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
        fn synthesize(
            &self,
            _text: &str,
            _language: Language,
            _cancel: &AtomicBool,
        ) -> Result<Vec<i16>, String> {
            Ok(vec![1, 2, 3, 4])
        }
    }

    struct FakePlayer {
        played: mpsc::Sender<Vec<i16>>,
        block: bool,
    }

    impl AudioPlayer for FakePlayer {
        fn play(
            &self,
            pcm: &[i16],
            cancel: &Arc<AtomicBool>,
            _position: &Arc<AtomicU64>,
        ) -> Result<(), String> {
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
        assert!(is_complete_wav(&bytes));
        assert!(!is_complete_wav(&bytes[..20]));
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
    fn recognition_text_filters_blank_audio_tokens() {
        assert_eq!(normalize_recognition_text(""), "");
        assert_eq!(normalize_recognition_text("  [BLANK_AUDIO]  "), "");
        assert_eq!(normalize_recognition_text(" [SILENCE] "), "");
        assert_eq!(normalize_recognition_text("  Stop   now "), "Stop now");
    }

    #[test]
    fn english_piper_uses_the_resident_json_interface() {
        let args = english_piper_args("model.onnx", "config.json");
        assert_eq!(
            args,
            vec![
                "-m",
                "model.onnx",
                "-c",
                "config.json",
                "--json-input",
                "--language",
                "en",
                "-s",
                "0"
            ]
        );
    }

    #[test]
    fn leading_dash_text_is_prefixed_for_cli_arguments() {
        assert_eq!(safe_tts_text("- item"), " - item");
        assert_eq!(safe_tts_text("hello"), "hello");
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

    struct ReferencePlayer {
        reference: crate::audio::aec::PlaybackReference,
        active_seen: mpsc::Sender<bool>,
    }

    impl AudioPlayer for ReferencePlayer {
        fn play(
            &self,
            _pcm: &[i16],
            _cancel: &Arc<AtomicBool>,
            _position: &Arc<AtomicU64>,
        ) -> Result<(), String> {
            let _ = self.active_seen.send(self.reference.is_active());
            Ok(())
        }
    }

    #[test]
    fn playback_sets_the_echo_reference_and_keeps_a_tail() {
        let reference = crate::audio::aec::PlaybackReference::new();
        let (active_seen, active_rx) = mpsc::channel();
        let mut runtime = SpeechRuntime::with_engines(SpeechEngines {
            recognizer: None,
            synthesizer: Some(Arc::new(FakeSynthesizer)),
            player: Arc::new(ReferencePlayer {
                reference: reference.clone(),
                active_seen,
            }),
        });
        runtime.set_playback_reference(reference.clone());
        runtime.speak("hello".to_string(), None).expect("speak");
        let events = collect_events(&mut runtime);
        assert!(events.contains(&SpeechEvent::PlaybackFinished { playback_id: 1 }));
        assert!(active_rx.recv().expect("played"));
        assert!(reference.is_active());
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
