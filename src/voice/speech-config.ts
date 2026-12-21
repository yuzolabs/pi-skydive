import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot } from "../runtime/native-process";
import type { SpeechConfigureInput } from "../runtime/skydive";

interface ManifestAsset {
  id: string;
  url: string;
  sha256?: string;
  size?: number;
}

interface Manifest {
  assets?: ManifestAsset[];
}

const MANIFEST_PATHS = [
  "packages/voice-whisper-base/manifest.json",
  "packages/voice-piper-plus/manifest.json",
  "packages/voice-piper-en/manifest.json",
];

function fileNameFor(asset: ManifestAsset): string {
  const url = new URL(asset.url);
  const baseName = decodeURIComponent(url.pathname.split("/").at(-1) ?? asset.id);
  return `${asset.id}-${baseName}`;
}

function findAssetPath(
  root: string,
  repoRoot: string,
  assetId: string,
  verifyHashes: boolean,
): string | null {
  for (const manifestPath of MANIFEST_PATHS) {
    const fullPath = join(repoRoot, manifestPath);
    if (!existsSync(fullPath)) {
      continue;
    }
    let manifest: Manifest;
    try {
      manifest = JSON.parse(readFileSync(fullPath, "utf8")) as Manifest;
    } catch {
      continue;
    }
    for (const asset of manifest.assets ?? []) {
      if (asset.id !== assetId) {
        continue;
      }
      const candidate = join(root, "downloads", fileNameFor(asset));
      if (!existsSync(candidate)) {
        return null;
      }
      if (verifyHashes) {
        if (asset.size !== undefined && statSync(candidate).size !== asset.size) {
          return null;
        }
        if (asset.sha256 !== undefined) {
          const digest = createHash("sha256").update(readFileSync(candidate)).digest("hex");
          if (digest !== asset.sha256) {
            return null;
          }
        }
      }
      return candidate;
    }
  }
  return null;
}

function findFile(directory: string, suffix: string): string | null {
  if (!existsSync(directory)) {
    return null;
  }
  let entries: string[];
  try {
    entries = readdirSync(directory, { recursive: true }) as string[];
  } catch {
    return null;
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry);
    if (fullPath.endsWith(suffix) && existsSync(fullPath)) {
      return fullPath;
    }
  }
  return null;
}

function existingOverride(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return existsSync(value) ? value : undefined;
}

export interface SpeechConfigOptions {
  readonly repoRoot?: string;
  readonly assetRoot?: string;
  readonly verifyHashes?: boolean;
}

export function resolveSpeechConfigFromEnvironment(
  env: Record<string, string | undefined> = process.env,
  options: SpeechConfigOptions = {},
): SpeechConfigureInput | null {
  const repoRoot = options.repoRoot ?? repositoryRoot();
  const assetRoot =
    options.assetRoot ??
    existingOverride(env.SKYDIVE_VOICE_ASSET_ROOT) ??
    join(repoRoot, "native", "target", "voice-assets");
  const verifyHashes = options.verifyHashes ?? true;

  const whisperBin =
    existingOverride(env.SKYDIVE_WHISPER_BIN) ??
    findFile(join(assetRoot, "bin", "whisper"), "whisper-cli.exe");
  const whisperModel =
    existingOverride(env.SKYDIVE_WHISPER_MODEL) ??
    findAssetPath(assetRoot, repoRoot, "ggml-base-multilingual", verifyHashes);
  const piperJaBin =
    existingOverride(env.SKYDIVE_PIPER_JA_BIN) ??
    findFile(join(assetRoot, "bin", "piper-rs"), "piper-plus-cli.exe");
  const piperJaModel =
    existingOverride(env.SKYDIVE_PIPER_JA_MODEL) ??
    findAssetPath(assetRoot, repoRoot, "piper-plus-css10-ja-6lang", verifyHashes);
  const piperJaConfig =
    existingOverride(env.SKYDIVE_PIPER_JA_CONFIG) ??
    findAssetPath(assetRoot, repoRoot, "piper-plus-css10-config", verifyHashes);
  const piperEnBin =
    existingOverride(env.SKYDIVE_PIPER_EN_BIN) ??
    findFile(join(assetRoot, "bin", "piper"), "PiperPlus.Cli.exe");
  const piperEnModel =
    existingOverride(env.SKYDIVE_PIPER_EN_MODEL) ??
    findAssetPath(assetRoot, repoRoot, "piper-en-libritts-r-medium", verifyHashes);
  const piperEnConfig =
    existingOverride(env.SKYDIVE_PIPER_EN_CONFIG) ??
    findAssetPath(assetRoot, repoRoot, "piper-en-libritts-r-config", verifyHashes);
  const appdataDir =
    existingOverride(env.SKYDIVE_VOICE_APPDATA) ??
    (existsSync(join(assetRoot, "appdata")) ? join(assetRoot, "appdata") : null);

  const config: SpeechConfigureInput = {
    ...(whisperBin === null || whisperBin === undefined ? {} : { whisperBin }),
    ...(whisperModel === null || whisperModel === undefined ? {} : { whisperModel }),
    ...(piperJaBin === null || piperJaBin === undefined ? {} : { piperJaBin }),
    ...(piperJaModel === null || piperJaModel === undefined ? {} : { piperJaModel }),
    ...(piperJaConfig === null || piperJaConfig === undefined ? {} : { piperJaConfig }),
    ...(piperEnBin === null || piperEnBin === undefined ? {} : { piperEnBin }),
    ...(piperEnModel === null || piperEnModel === undefined ? {} : { piperEnModel }),
    ...(piperEnConfig === null || piperEnConfig === undefined ? {} : { piperEnConfig }),
    ...(appdataDir === null || appdataDir === undefined ? {} : { appdataDir }),
  };
  return Object.keys(config).length === 0 ? null : config;
}
