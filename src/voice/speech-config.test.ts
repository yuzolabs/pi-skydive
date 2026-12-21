import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot } from "../runtime/native-process";
import { resolveSpeechConfigFromEnvironment } from "./speech-config";

function touch(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
}

describe("resolveSpeechConfigFromEnvironment", () => {
  test("uses existing environment overrides when assets are missing", () => {
    const root = mkdtempSync(join(tmpdir(), "skydive-voice-env-"));
    try {
      const whisper = join(root, "wbin");
      const jaBin = join(root, "jbin");
      const appdata = join(root, "appdata");
      touch(whisper);
      touch(jaBin);
      mkdirSync(appdata, { recursive: true });
      const missingRoot = join(tmpdir(), `skydive-missing-voice-${Date.now()}`);
      const config = resolveSpeechConfigFromEnvironment(
        {
          SKYDIVE_WHISPER_BIN: whisper,
          SKYDIVE_PIPER_JA_BIN: jaBin,
          SKYDIVE_VOICE_APPDATA: appdata,
        },
        { repoRoot: repositoryRoot(), assetRoot: missingRoot },
      );
      expect(config).toEqual({
        whisperBin: whisper,
        piperJaBin: jaBin,
        appdataDir: appdata,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ignores missing environment overrides and returns null without assets", () => {
    const missingRoot = join(tmpdir(), `skydive-missing-voice-${Date.now()}-none`);
    expect(
      resolveSpeechConfigFromEnvironment(
        { SKYDIVE_WHISPER_BIN: join(missingRoot, "missing.exe") },
        { repoRoot: repositoryRoot(), assetRoot: missingRoot },
      ),
    ).toBeNull();
  });

  test("resolves model, binary and appdata paths from the asset root", () => {
    const root = mkdtempSync(join(tmpdir(), "skydive-voice-assets-"));
    try {
      const downloads = join(root, "downloads");
      touch(join(downloads, "ggml-base-multilingual-ggml-base.bin"));
      touch(join(downloads, "piper-plus-css10-ja-6lang-css10-ja-6lang-fp16.onnx"));
      touch(join(downloads, "piper-plus-css10-config-config.json"));
      touch(join(downloads, "piper-en-libritts-r-medium-en_US-libritts_r-medium.onnx"));
      touch(join(downloads, "piper-en-libritts-r-config-en_US-libritts_r-medium.onnx.json"));
      touch(join(root, "bin", "whisper", "whisper-cli.exe"));
      touch(join(root, "bin", "piper-rs", "piper-plus-cli.exe"));
      touch(join(root, "bin", "piper", "PiperPlus.Cli.exe"));
      mkdirSync(join(root, "appdata"), { recursive: true });
      const config = resolveSpeechConfigFromEnvironment(
        {},
        { repoRoot: repositoryRoot(), assetRoot: root, verifyHashes: false },
      );
      expect(config?.whisperBin?.endsWith("whisper-cli.exe")).toBe(true);
      expect(config?.whisperModel?.endsWith("ggml-base-multilingual-ggml-base.bin")).toBe(true);
      expect(config?.piperJaBin?.endsWith("piper-plus-cli.exe")).toBe(true);
      expect(config?.piperJaModel?.endsWith("css10-ja-6lang-fp16.onnx")).toBe(true);
      expect(config?.piperJaConfig?.endsWith("config.json")).toBe(true);
      expect(config?.piperEnBin?.endsWith("PiperPlus.Cli.exe")).toBe(true);
      expect(config?.piperEnModel?.endsWith("en_US-libritts_r-medium.onnx")).toBe(true);
      expect(config?.piperEnConfig?.endsWith("en_US-libritts_r-medium.onnx.json")).toBe(true);
      expect(config?.appdataDir).toBe(join(root, "appdata"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects asset files whose size or checksum does not match the manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "skydive-voice-assets-bad-"));
    try {
      touch(join(root, "downloads", "ggml-base-multilingual-ggml-base.bin"));
      touch(join(root, "bin", "whisper", "whisper-cli.exe"));
      const config = resolveSpeechConfigFromEnvironment(
        {},
        { repoRoot: repositoryRoot(), assetRoot: root },
      );
      expect(config?.whisperBin?.endsWith("whisper-cli.exe")).toBe(true);
      expect(config?.whisperModel).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
