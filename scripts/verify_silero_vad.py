"""Offline Silero VAD verification on generated silence, noise, and speech fixtures."""

import sys
import wave
from pathlib import Path

import numpy as np
import onnxruntime as ort

SAMPLE_RATE = 16_000
CHUNK_SAMPLES = 512
CONTEXT_SAMPLES = 64
SPEECH_THRESHOLD = 0.5


def read_wav(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as handle:
        channels = handle.getnchannels()
        width = handle.getsampwidth()
        rate = handle.getframerate()
        frames = handle.readframes(handle.getnframes())
    if width != 2:
        raise ValueError(f"{path}: expected 16-bit PCM, got {width * 8}-bit")
    samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    if rate != SAMPLE_RATE:
        source_positions = np.linspace(0, len(samples) - 1, num=len(samples), dtype=np.float64)
        target_length = int(round(len(samples) * SAMPLE_RATE / rate))
        target_positions = np.linspace(0, len(samples) - 1, num=target_length, dtype=np.float64)
        samples = np.interp(target_positions, source_positions, samples).astype(np.float32)
    return samples


def probabilities(session: ort.InferenceSession, samples: np.ndarray) -> list[float]:
    state = np.zeros((2, 1, 128), dtype=np.float32)
    sr = np.array(SAMPLE_RATE, dtype=np.int64)
    context = np.zeros(CONTEXT_SAMPLES, dtype=np.float32)
    output: list[float] = []
    for start in range(0, len(samples), CHUNK_SAMPLES):
        chunk = samples[start : start + CHUNK_SAMPLES]
        if len(chunk) < CHUNK_SAMPLES:
            chunk = np.pad(chunk, (0, CHUNK_SAMPLES - len(chunk)))
        model_input = np.concatenate((context, chunk)).astype(np.float32)
        context = chunk[-CONTEXT_SAMPLES:].astype(np.float32)
        result, state = session.run(
            ["output", "stateN"],
            {
                "input": model_input.reshape(1, -1),
                "state": state,
                "sr": sr,
            },
        )
        output.append(float(result[0][0]))
    return output


def main() -> int:
    if len(sys.argv) != 4:
        print("usage: verify_silero_vad.py <silero_vad.onnx> <ja.wav> <en.wav>", file=sys.stderr)
        return 2
    model_path = Path(sys.argv[1])
    session = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])

    rng = np.random.default_rng(20261221)
    silence = np.zeros(SAMPLE_RATE * 2, dtype=np.float32)
    noise = (rng.standard_normal(SAMPLE_RATE * 2) * 0.002).astype(np.float32)
    silence_probs = probabilities(session, silence)
    noise_probs = probabilities(session, noise)
    print(f"silero silence max p={max(silence_probs):.4f}")
    print(f"silero noise max p={max(noise_probs):.4f}")
    if max(silence_probs) >= SPEECH_THRESHOLD:
        print("silence was classified as speech", file=sys.stderr)
        return 1
    if max(noise_probs) >= SPEECH_THRESHOLD:
        print("low noise was classified as speech", file=sys.stderr)
        return 1

    for label, path in (("ja", Path(sys.argv[2])), ("en", Path(sys.argv[3]))):
        samples = read_wav(path)
        probs = probabilities(session, samples)
        speech_chunks = sum(1 for value in probs if value >= SPEECH_THRESHOLD)
        print(f"silero {label} speech chunks={speech_chunks}/{len(probs)} max p={max(probs):.4f}")
        if speech_chunks < 5:
            print(f"{label} speech was not detected by silero", file=sys.stderr)
            return 1
    print("OK silero VAD inference verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
