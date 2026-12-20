import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const assetRoot = join(repoRoot, "native", "target", "voice-assets");
const downloads = join(assetRoot, "downloads");
const binRoot = join(assetRoot, "bin");
const outDir = join(assetRoot, "out");
const appData = join(assetRoot, "appdata");
const SAMPLE_COUNT = 10;

interface ManifestAsset {
  id: string;
  url: string;
  sha256: string;
  size: number;
}

interface Manifest {
  assets: ManifestAsset[];
}

const manifestPaths = [
  join(repoRoot, "packages", "voice-whisper-base", "manifest.json"),
  join(repoRoot, "packages", "voice-silero-vad", "manifest.json"),
  join(repoRoot, "packages", "voice-piper-plus", "manifest.json"),
  join(repoRoot, "packages", "voice-piper-en", "manifest.json"),
];

function fileNameFor(asset: ManifestAsset): string {
  const url = new URL(asset.url);
  const baseName = decodeURIComponent(url.pathname.split("/").at(-1) ?? asset.id);
  return `${asset.id}-${baseName}`;
}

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
  cwd: string = repoRoot,
) {
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- local verification script runs fixed tools with fixed arguments
  const result = spawnSync(command, args, { encoding: "utf8", env, cwd });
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

function isCompleteWav(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  const size = statSync(path).size;
  if (size < 44) {
    return false;
  }
  const bytes = readFileSync(path);
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    return false;
  }
  if (bytes.readUInt32LE(4) + 8 !== size) {
    return false;
  }
  let offset = 12;
  while (offset + 8 <= size) {
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === "data") {
      return body + chunkSize <= size;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  return false;
}

function wavDurationSeconds(path: string): number {
  const bytes = readFileSync(path);
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`${path} is not a WAV file`);
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataSize = 0;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (chunkId === "fmt ") {
      channels = bytes.readUInt16LE(body + 2);
      sampleRate = bytes.readUInt32LE(body + 4);
      bitsPerSample = bytes.readUInt16LE(body + 14);
    } else if (chunkId === "data") {
      dataSize = chunkSize;
      break;
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  if (sampleRate === 0 || channels === 0 || bitsPerSample === 0) {
    throw new Error(`${path} has no readable format chunk`);
  }
  return dataSize / (sampleRate * channels * (bitsPerSample / 8));
}

function verifyPinnedAssets(): ManifestAsset[] {
  if (!existsSync(join(appData, "piper-plus", "open_jtalk_dic_utf_8-1.11", "sys.dic"))) {
    throw new Error('missing Open JTalk dictionary; run "bun run fetch:voice-assets"');
  }
  const assets: ManifestAsset[] = [];
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    for (const asset of manifest.assets) {
      const path = join(downloads, fileNameFor(asset));
      if (!existsSync(path)) {
        throw new Error(`missing voice asset ${path}; run "bun run fetch:voice-assets"`);
      }
      if (statSync(path).size !== asset.size) {
        throw new Error(`size mismatch for ${path}: ${statSync(path).size} != ${asset.size}`);
      }
      const digest = sha256(path);
      if (digest !== asset.sha256) {
        throw new Error(`checksum mismatch for ${path}: ${digest}`);
      }
      assets.push(asset);
    }
  }
  console.log(`asset checksums verified (${assets.length} pinned assets)`);
  return assets;
}

function assetPath(assets: ManifestAsset[], id: string): string {
  const asset = assets.find((entry) => entry.id === id);
  if (asset === undefined) {
    throw new Error(`manifest asset is missing: ${id}`);
  }
  return join(downloads, fileNameFor(asset));
}

function synthesizeJapanese(
  piperCli: string,
  piperEnv: Record<string, string | undefined>,
  model: string,
  config: string,
  output: string,
): number {
  const text = "止めてください、お願いします、今すぐやめてください";
  const durations: number[] = [];
  for (let index = 0; index < SAMPLE_COUNT; index += 1) {
    const startedAt = performance.now();
    run(piperCli, ["-m", model, "-c", config, "-f", output, "-t", text, "-l", "ja"], piperEnv);
    durations.push(performance.now() - startedAt);
  }
  return median(durations);
}

async function synthesizeEnglishWarm(
  piperCli: string,
  piperEnv: Record<string, string | undefined>,
  model: string,
  config: string,
  output: string,
): Promise<number> {
  const text = "Please stop the operation right now, I need you to stop immediately";
  const child = spawn(
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- local verification script runs a fixed TTS CLI
    piperCli,
    ["-m", model, "-c", config, "--json-input", "--language", "en", "-s", "0"],
    {
      cwd: assetRoot,
      env: piperEnv,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`piper C# CLI did not load the model: ${stderr.slice(-500)}`));
    }, 15_000);
    child.stderr.on("data", () => {
      if (stderr.includes("Model loaded")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("error", rejectReady);
  });
  const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
  try {
    await ready;
    await sleep(300);
    const durations: number[] = [];
    let lastSample: string | null = null;
    for (let index = 0; index < SAMPLE_COUNT; index += 1) {
      const relativeOutput = `out/en-timing-${index}.wav`;
      const fullOutput = join(assetRoot, relativeOutput);
      if (existsSync(fullOutput)) {
        unlinkSync(fullOutput);
      }
      const startedAt = performance.now();
      child.stdin.write(
        `${JSON.stringify({ text, language: "en", output_file: relativeOutput })}\n`,
      );
      const deadline = Date.now() + 10_000;
      let produced = false;
      while (Date.now() < deadline) {
        if (isCompleteWav(fullOutput)) {
          produced = true;
          break;
        }
        await sleep(5);
      }
      if (!produced) {
        throw new Error(
          `piper C# CLI produced no complete audio for sample ${index}: ${stderr.slice(-500)}`,
        );
      }
      durations.push(performance.now() - startedAt);
      const sampleDuration = wavDurationSeconds(fullOutput);
      if (sampleDuration < 2.8 || sampleDuration > 4.5) {
        throw new Error(
          `en timing sample ${index} duration ${sampleDuration} s is not about 3 seconds`,
        );
      }
      lastSample = fullOutput;
    }
    if (lastSample === null) {
      throw new Error("piper C# CLI produced no samples");
    }
    if (existsSync(output)) {
      unlinkSync(output);
    }
    copyFileSync(lastSample, output);
    return median(durations);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

async function main(): Promise<number> {
  const assets = verifyPinnedAssets();
  mkdirSync(outDir, { recursive: true });

  const whisperCli = findFile(join(binRoot, "whisper"), (path) => path.endsWith("whisper-cli.exe"));
  const piperRsCli = findFile(join(binRoot, "piper-rs"), (path) =>
    path.endsWith("piper-plus-cli.exe"),
  );
  const piperCsharpCli = findFile(join(binRoot, "piper"), (path) =>
    path.endsWith("PiperPlus.Cli.exe"),
  );
  const whisperModel = assetPath(assets, "ggml-base-multilingual");
  const sileroModel = assetPath(assets, "silero-vad-onnx");
  const jaModel = assetPath(assets, "piper-plus-css10-ja-6lang");
  const jaConfig = assetPath(assets, "piper-plus-css10-config");
  const enModel = assetPath(assets, "piper-en-libritts-r-medium");
  const enConfig = assetPath(assets, "piper-en-libritts-r-config");
  const piperEnv = { ...process.env, APPDATA: appData };

  const jaWav = join(outDir, "ja.wav");
  const jaTtsMedian = synthesizeJapanese(piperRsCli, piperEnv, jaModel, jaConfig, jaWav);
  console.log(`ja TTS median ${jaTtsMedian.toFixed(0)} ms (${SAMPLE_COUNT} samples)`);
  if (jaTtsMedian > 1000) {
    throw new Error(`ja TTS median ${jaTtsMedian} ms exceeds 1000 ms`);
  }

  const enWav = join(outDir, "en.wav");
  const enTtsMedian = await synthesizeEnglishWarm(
    piperCsharpCli,
    piperEnv,
    enModel,
    enConfig,
    enWav,
  );
  console.log(
    `en TTS median ${enTtsMedian.toFixed(0)} ms (${SAMPLE_COUNT} samples, model resident)`,
  );
  if (enTtsMedian > 1000) {
    throw new Error(`en TTS median ${enTtsMedian} ms exceeds 1000 ms`);
  }

  for (const [label, wavPath] of [
    ["ja", jaWav],
    ["en", enWav],
  ] as const) {
    const duration = wavDurationSeconds(wavPath);
    console.log(`${label} fixture duration ${duration.toFixed(2)} s`);
    if (duration < 2.8 || duration > 4.5) {
      throw new Error(`${label} fixture duration ${duration} s is not about 3 seconds`);
    }
  }

  for (const [label, wavPath, expected] of [
    ["ja", jaWav, ["お願い", "止め", "留め"]],
    ["en", enWav, ["stop"]],
  ] as const) {
    const durations: number[] = [];
    let text = "";
    for (let index = 0; index < SAMPLE_COUNT; index += 1) {
      const startedAt = performance.now();
      const result = run(whisperCli, ["-m", whisperModel, "-f", wavPath, "-l", "auto", "-nt"]);
      durations.push(performance.now() - startedAt);
      text = result.stdout.trim();
    }
    const asrMedian = median(durations);
    console.log(`${label} ASR (auto language) median ${asrMedian.toFixed(0)} ms: ${text}`);
    if (asrMedian > 2000) {
      throw new Error(`${label} ASR median ${asrMedian} ms exceeds 2000 ms`);
    }
    const normalized = label === "en" ? text.toLowerCase() : text;
    if (!expected.some((token) => normalized.includes(token))) {
      throw new Error(`${label} ASR text did not match the spoken phrase: ${text}`);
    }
  }

  const silero = run(
    "uv",
    [
      "run",
      "--offline",
      "--no-project",
      "--with",
      "onnxruntime==1.32.0",
      "--with",
      "numpy==2.5.5",
      "python",
      join(repoRoot, "scripts", "verify_silero_vad.py"),
      sileroModel,
      jaWav,
      enWav,
    ],
    process.env,
  );
  console.log(silero.stdout.trim());

  console.log(`OK offline voice verification completed under ${outDir}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  },
);
