// The audio pipeline is currently exercised by its unit tests and the offline verification script.
#[allow(dead_code)]
pub mod pipeline;

pub mod aec;
pub mod capture;
pub mod playback;
pub mod resample;
pub mod ring;
pub mod speech;
pub mod vad;
pub mod voice;
