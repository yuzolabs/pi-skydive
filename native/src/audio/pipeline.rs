use super::vad::{FRAME_SAMPLES, VadConfig, VadEvent, VoiceActivityGate};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Japanese,
    English,
}

impl Language {
    pub fn parse(code: &str) -> Option<Self> {
        match code.trim().to_ascii_lowercase().as_str() {
            "ja" | "ja-jp" | "japanese" => Some(Self::Japanese),
            "en" | "en-us" | "en-gb" | "english" => Some(Self::English),
            _ => None,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::Japanese => "ja",
            Self::English => "en",
        }
    }
}

pub trait RecognitionEngine {
    fn recognize(&self, pcm: &[i16], language: Language) -> Result<String, String>;
}

pub trait SynthesisEngine {
    fn synthesize(&self, text: &str, language: Language) -> Result<Vec<i16>, String>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Utterance {
    pub input_language: Language,
    pub recognized: String,
    pub output_language: Language,
    pub reply_audio: Vec<i16>,
}

pub struct VoicePipeline<'a> {
    gate: VoiceActivityGate,
    recognition_language: Language,
    output_language: Language,
    recognizer: &'a dyn RecognitionEngine,
    synthesizer: &'a dyn SynthesisEngine,
    utterance_frames: Vec<i16>,
}

impl<'a> VoicePipeline<'a> {
    pub fn new(
        vad_config: VadConfig,
        loopback_tail_frames: usize,
        recognition_language: Language,
        output_language: Language,
        recognizer: &'a dyn RecognitionEngine,
        synthesizer: &'a dyn SynthesisEngine,
    ) -> Self {
        Self {
            gate: VoiceActivityGate::new(vad_config, loopback_tail_frames),
            recognition_language,
            output_language,
            recognizer,
            synthesizer,
            utterance_frames: Vec::new(),
        }
    }

    pub fn process_frame(&mut self, frame: &[i16]) -> Result<Option<Utterance>, String> {
        match self.gate.process_frame(frame) {
            Some(VadEvent::SpeechStart) => {
                self.utterance_frames.clear();
                self.utterance_frames.extend_from_slice(frame);
                Ok(None)
            }
            None => {
                if self.gate.is_speaking() {
                    self.utterance_frames.extend_from_slice(frame);
                }
                Ok(None)
            }
            Some(VadEvent::SpeechEnd) => {
                if self.utterance_frames.len() < FRAME_SAMPLES * 2 {
                    self.utterance_frames.clear();
                    return Ok(None);
                }
                let recognized = self
                    .recognizer
                    .recognize(&self.utterance_frames, self.recognition_language)?;
                self.utterance_frames.clear();
                let reply = self
                    .synthesizer
                    .synthesize(&recognized, self.output_language)?;
                let reply_audio = reply.clone();
                let utterance = Utterance {
                    input_language: self.recognition_language,
                    recognized,
                    output_language: self.output_language,
                    reply_audio,
                };
                // Simulated playback keeps the loopback gate closed for the configured tail.
                self.gate.on_playback_started();
                self.gate.on_playback_finished();
                Ok(Some(utterance))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Language, RecognitionEngine, SynthesisEngine, VoicePipeline};
    use crate::audio::vad::{FRAME_SAMPLES, VadConfig};

    struct FixedRecognizer {
        text: String,
        seen_languages: std::cell::RefCell<Vec<Language>>,
    }

    impl RecognitionEngine for FixedRecognizer {
        fn recognize(&self, pcm: &[i16], language: Language) -> Result<String, String> {
            if pcm.is_empty() {
                return Err("empty utterance".to_string());
            }
            self.seen_languages.borrow_mut().push(language);
            Ok(self.text.clone())
        }
    }

    struct FixedSynthesizer {
        seen_languages: std::cell::RefCell<Vec<Language>>,
    }

    impl SynthesisEngine for FixedSynthesizer {
        fn synthesize(&self, text: &str, language: Language) -> Result<Vec<i16>, String> {
            self.seen_languages.borrow_mut().push(language);
            Ok(vec![text.len() as i16; 4])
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

    fn noise_frame() -> Vec<i16> {
        (0..FRAME_SAMPLES)
            .map(|index| if index % 2 == 0 { 300 } else { -300 })
            .collect()
    }

    fn run_utterance(pipeline: &mut VoicePipeline<'_>) -> Option<super::Utterance> {
        for _ in 0..4 {
            assert!(
                pipeline
                    .process_frame(&speech_frame())
                    .expect("frame")
                    .is_none()
            );
        }
        for _ in 0..6 {
            if let Some(utterance) = pipeline.process_frame(&silence_frame()).expect("frame") {
                return Some(utterance);
            }
        }
        None
    }

    #[test]
    fn language_codes_round_trip() {
        assert_eq!(Language::parse("ja"), Some(Language::Japanese));
        assert_eq!(Language::parse("EN"), Some(Language::English));
        assert_eq!(Language::parse("fr"), None);
        assert_eq!(Language::Japanese.code(), "ja");
        assert_eq!(Language::English.code(), "en");
    }

    #[test]
    fn silence_and_noise_produce_no_utterance() {
        let recognizer = FixedRecognizer {
            text: "should not run".to_string(),
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let synthesizer = FixedSynthesizer {
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let mut pipeline = VoicePipeline::new(
            VadConfig::default(),
            2,
            Language::Japanese,
            Language::Japanese,
            &recognizer,
            &synthesizer,
        );
        for _ in 0..30 {
            assert!(
                pipeline
                    .process_frame(&silence_frame())
                    .expect("frame")
                    .is_none()
            );
            assert!(
                pipeline
                    .process_frame(&noise_frame())
                    .expect("frame")
                    .is_none()
            );
        }
        assert!(recognizer.seen_languages.borrow().is_empty());
        assert!(synthesizer.seen_languages.borrow().is_empty());
    }

    #[test]
    fn short_japanese_utterance_is_recognized_and_answered() {
        let recognizer = FixedRecognizer {
            text: "止めて".to_string(),
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let synthesizer = FixedSynthesizer {
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let mut pipeline = VoicePipeline::new(
            VadConfig::default(),
            2,
            Language::Japanese,
            Language::Japanese,
            &recognizer,
            &synthesizer,
        );
        let result = run_utterance(&mut pipeline);
        let utterance = result.expect("utterance");
        assert_eq!(utterance.recognized, "止めて");
        assert_eq!(utterance.input_language, Language::Japanese);
        assert_eq!(utterance.output_language, Language::Japanese);
        assert_eq!(
            recognizer.seen_languages.borrow().as_slice(),
            &[Language::Japanese]
        );
        assert_eq!(
            synthesizer.seen_languages.borrow().as_slice(),
            &[Language::Japanese]
        );
    }

    #[test]
    fn english_input_keeps_the_configured_output_language() {
        let recognizer = FixedRecognizer {
            text: "Stop".to_string(),
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let synthesizer = FixedSynthesizer {
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let mut pipeline = VoicePipeline::new(
            VadConfig::default(),
            2,
            Language::English,
            Language::Japanese,
            &recognizer,
            &synthesizer,
        );
        let result = run_utterance(&mut pipeline);
        let utterance = result.expect("utterance");
        assert_eq!(utterance.input_language, Language::English);
        assert_eq!(utterance.output_language, Language::Japanese);
        assert_eq!(
            synthesizer.seen_languages.borrow().as_slice(),
            &[Language::Japanese]
        );
    }

    #[test]
    fn echo_during_playback_tail_is_not_recognized_as_a_new_utterance() {
        let recognizer = FixedRecognizer {
            text: "Stop".to_string(),
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let synthesizer = FixedSynthesizer {
            seen_languages: std::cell::RefCell::new(Vec::new()),
        };
        let mut pipeline = VoicePipeline::new(
            VadConfig::default(),
            3,
            Language::English,
            Language::English,
            &recognizer,
            &synthesizer,
        );
        let first = run_utterance(&mut pipeline);
        assert!(first.is_some());
        let recognized_before = recognizer.seen_languages.borrow().len();
        for _ in 0..3 {
            assert!(
                pipeline
                    .process_frame(&speech_frame())
                    .expect("frame")
                    .is_none()
            );
        }
        assert_eq!(recognizer.seen_languages.borrow().len(), recognized_before);
        let next = run_utterance(&mut pipeline);
        assert!(next.is_some());
        assert_eq!(
            recognizer.seen_languages.borrow().len(),
            recognized_before + 1
        );
    }
}
