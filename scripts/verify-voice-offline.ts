import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const assetRoot = join(repoRoot, "native", "target", "voice-assets");
const downloads = join(assetRoot, "downloads");
const binRoot = join(assetRoot, "bin");
const outDir = join(assetRoot, "out");
const appData = join(assetRoot, "appdata");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

function run(
  command: string,
  args: string[],
  env: Record<string, string | undefined> = process.env,
) {
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- local verification script runs fixed tools with fixed arguments
  const result = spawnSync(command, args, { encoding: "utf8", env });
  if (result.status !== 0) {
    throw new Error(
      `command failed (${result.status}): ${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function findFile(directory: string, predicate: (path: string) => boolean): string {
  const entries = readdirSync(directory, { recursive: true }) as string[];
  const match = entries.map((entry) => join(directory, entry)).find(predicate);
  if (match === undefined) {
    throw new Error(`no matching file under ${directory}`);
  }
  return match;
}

function verifyPinnedAssets(): void {
  if (!existsSync(join(appData, "piper-plus", "open_jtalk_dic_utf_8-1.11", "sys.dic"))) {
    throw new Error('missing Open JTalk dictionary; run "bun run fetch:voice-assets"');
  }
  const checks: Array<{ path: string; sha256: string }> = [
    {
      path: join(downloads, "ggml-base-multilingual-ggml-base.bin"),
      sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
    },
    {
      path: join(downloads, "silero-vad-onnx-silero_vad.onnx"),
      sha256: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
    },
    {
      path: join(downloads, "piper-plus-css10-ja-6lang-css10-ja-6lang-fp16.onnx"),
      sha256: "5ebc51dbf897238523f3df0d6e0f6c93033bc5cda3f8602a8379ebe2a4738c42",
    },
    {
      path: join(downloads, "piper-plus-css10-config-config.json"),
      sha256: "3c613dacf139349c20159433559b2e94e6364e9a340d95245f3de6006f453fcc",
    },
  ];
  for (const check of checks) {
    if (!existsSync(check.path)) {
      throw new Error(`missing voice asset ${check.path}; run "bun run fetch:voice-assets"`);
    }
    const digest = sha256(check.path);
    if (digest !== check.sha256) {
      throw new Error(`checksum mismatch for ${check.path}: ${digest}`);
    }
  }
  console.log("asset checksums verified (whisper, silero-vad, piper-plus model and config)");
}

function createEnglishFixture(path: string): void {
  const escaped = path.replaceAll("'", "''");
  const script = [
    "Add-Type -AssemblyName System.Speech;",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
    `$s.SetOutputToWaveFile('${escaped}');`,
    "$s.Speak('Please stop the operation now');",
    "$s.Dispose();",
  ].join(" ");
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  if (result.status !== 0 || !existsSync(path) || statSync(path).size <= 44) {
    throw new Error(`failed to create the offline English fixture: ${result.stderr}`);
  }
}

function main(): number {
  verifyPinnedAssets();
  mkdirSync(outDir, { recursive: true });

  const whisperCli = findFile(join(binRoot, "whisper"), (path) => path.endsWith("whisper-cli.exe"));
  const piperCli = findFile(join(binRoot, "piper-rs"), (path) =>
    path.endsWith("piper-plus-cli.exe"),
  );
  const whisperModel = join(downloads, "ggml-base-multilingual-ggml-base.bin");
  const piperModel = join(downloads, "piper-plus-css10-ja-6lang-css10-ja-6lang-fp16.onnx");
  const piperConfig = join(downloads, "piper-plus-css10-config-config.json");
  const piperEnv = { ...process.env, APPDATA: appData };

  const jaWav = join(outDir, "ja.wav");
  const ttsDurations: number[] = [];
  for (let index = 0; index < 5; index += 1) {
    const startedAt = performance.now();
    run(
      piperCli,
      [
        "-m",
        piperModel,
        "-c",
        piperConfig,
        "-f",
        jaWav,
        "-t",
        "止めてください、お願いします",
        "-l",
        "ja",
      ],
      piperEnv,
    );
    ttsDurations.push(performance.now() - startedAt);
  }
  const ttsMedian = median(ttsDurations);
  console.log(`ja TTS median ${ttsMedian.toFixed(0)} ms (5 samples)`);
  if (ttsMedian > 1000) {
    throw new Error(`ja TTS median ${ttsMedian} ms exceeds 1000 ms`);
  }

  const enWav = join(outDir, "en.wav");
  createEnglishFixture(enWav);

  const jaAsrDurations: number[] = [];
  let jaText = "";
  for (let index = 0; index < 5; index += 1) {
    const startedAt = performance.now();
    const result = run(whisperCli, ["-m", whisperModel, "-f", jaWav, "-l", "ja", "-nt"]);
    jaAsrDurations.push(performance.now() - startedAt);
    jaText = result.stdout.trim();
  }
  const jaAsrMedian = median(jaAsrDurations);
  console.log(`ja ASR median ${jaAsrMedian.toFixed(0)} ms: ${jaText}`);
  if (jaAsrMedian > 2000) {
    throw new Error(`ja ASR median ${jaAsrMedian} ms exceeds 2000 ms`);
  }
  if (!jaText.includes("お願い") && !jaText.includes("止め") && !jaText.includes("留め")) {
    throw new Error(`ja ASR text did not match the spoken phrase: ${jaText}`);
  }

  const enAsrDurations: number[] = [];
  let enText = "";
  for (let index = 0; index < 5; index += 1) {
    const startedAt = performance.now();
    const result = run(whisperCli, ["-m", whisperModel, "-f", enWav, "-l", "en", "-nt"]);
    enAsrDurations.push(performance.now() - startedAt);
    enText = result.stdout.trim();
  }
  const enAsrMedian = median(enAsrDurations);
  console.log(`en ASR median ${enAsrMedian.toFixed(0)} ms: ${enText}`);
  if (enAsrMedian > 2000) {
    throw new Error(`en ASR median ${enAsrMedian} ms exceeds 2000 ms`);
  }
  if (!enText.toLowerCase().includes("stop")) {
    throw new Error(`en ASR text did not match the spoken phrase: ${enText}`);
  }

  const enTts = spawnSync(
    piperCli,
    [
      "-m",
      piperModel,
      "-c",
      piperConfig,
      "-f",
      join(outDir, "en-tts.wav"),
      "-t",
      "Stop now",
      "-l",
      "en",
    ],
    { encoding: "utf8", env: piperEnv },
  );
  if (enTts.status === 0) {
    console.log("en TTS: synthesized with the css10 model");
  } else {
    const reason = (enTts.stderr || enTts.stdout).trim().split(/\r?\n/).at(-1) ?? "unknown error";
    console.log(`en TTS: unsupported by piper-plus-rs + css10 model (${reason})`);
  }

  console.log(`OK offline voice verification completed under ${outDir}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
