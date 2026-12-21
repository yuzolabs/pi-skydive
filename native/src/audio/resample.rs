use super::vad::SAMPLE_RATE;

pub fn normalize_to_16k_mono(samples: &[i16], channels: u16, sample_rate: u32) -> Vec<i16> {
    let channels = channels.max(1);
    let mono = downmix(samples, channels);
    if sample_rate == 0 || sample_rate == SAMPLE_RATE || mono.is_empty() {
        return mono;
    }
    resample_linear(&mono, sample_rate, SAMPLE_RATE)
}

fn downmix(samples: &[i16], channels: u16) -> Vec<i16> {
    let channels = usize::from(channels);
    if channels == 1 {
        return samples.to_vec();
    }
    samples
        .chunks_exact(channels)
        .map(|frame| {
            let sum: i32 = frame.iter().map(|sample| i32::from(*sample)).sum();
            (sum / channels as i32) as i16
        })
        .collect()
}

fn resample_linear(samples: &[i16], from_rate: u32, to_rate: u32) -> Vec<i16> {
    if samples.len() <= 1 {
        return samples.to_vec();
    }
    let output_len = ((samples.len() as u64 * u64::from(to_rate) + u64::from(from_rate) / 2)
        / u64::from(from_rate))
    .max(1) as usize;
    let step = f64::from(from_rate) / f64::from(to_rate);
    let last_index = samples.len() - 1;
    let mut output = Vec::with_capacity(output_len);
    for index in 0..output_len {
        let position = (index as f64 * step).min(last_index as f64);
        let base = position.floor() as usize;
        let next = (base + 1).min(last_index);
        let fraction = position - base as f64;
        let left = f64::from(samples[base]);
        let right = f64::from(samples[next]);
        let value = left + (right - left) * fraction;
        output.push(
            value
                .round()
                .clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16,
        );
    }
    output
}

#[cfg(test)]
mod tests {
    use super::{downmix, normalize_to_16k_mono, resample_linear};

    #[test]
    fn sixteen_kilohertz_mono_passes_through() {
        let input = [0, 100, -100, 200];
        assert_eq!(normalize_to_16k_mono(&input, 1, 16_000), input.to_vec());
    }

    #[test]
    fn stereo_is_averaged_into_mono() {
        assert_eq!(downmix(&[100, 300, -100, -300], 2), vec![200, -200]);
    }

    #[test]
    fn thirty_two_kilohertz_halves_the_sample_count() {
        let input: Vec<i16> = (0..32).map(|value| value * 100).collect();
        let output = normalize_to_16k_mono(&input, 1, 32_000);
        assert_eq!(output.len(), 16);
        assert_eq!(output[0], 0);
        assert_eq!(output[1], 200);
        assert_eq!(output[15], 3000);
    }

    #[test]
    fn forty_eight_kilohertz_is_downsampled_to_one_third() {
        let input: Vec<i16> = (0..48).map(|value| value * 10).collect();
        let output = resample_linear(&input, 48_000, 16_000);
        assert_eq!(output.len(), 16);
        assert_eq!(output[0], 0);
        assert_eq!(output[15], 450);
    }

    #[test]
    fn empty_and_single_sample_inputs_are_safe() {
        assert!(normalize_to_16k_mono(&[], 2, 48_000).is_empty());
        assert_eq!(normalize_to_16k_mono(&[42], 1, 48_000), vec![42]);
    }
}
