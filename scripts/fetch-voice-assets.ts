import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const assetRoot = join(repoRoot, "native", "target", "voice-assets");
const downloads = join(assetRoot, "downloads");
const binRoot = join(assetRoot, "bin");
const appData = join(assetRoot, "appdata");

interface ManifestAsset {
  id: string;
  kind: string;
  url: string;
  sha256: string;
  size: number;
}

interface Manifest {
  package: { name: string };
  assets: ManifestAsset[];
}

const manifestPaths = [
  join(repoRoot, "packages", "voice-whisper-base", "manifest.json"),
  join(repoRoot, "packages", "voice-silero-vad", "manifest.json"),
  join(repoRoot, "packages", "voice-piper-plus", "manifest.json"),
  join(repoRoot, "packages", "voice-piper-en", "manifest.json"),
];

function assetById(assets: ManifestAsset[], id: string): ManifestAsset {
  const asset = assets.find((entry) => entry.id === id);
  if (asset === undefined) {
    throw new Error(`manifest asset is missing: ${id}`);
  }
  return asset;
}

function fileNameFor(asset: ManifestAsset): string {
  const url = new URL(asset.url);
  const baseName = decodeURIComponent(url.pathname.split("/").at(-1) ?? asset.id);
  return `${asset.id}-${baseName}`;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function download(url: string, destination: string): void {
  const result = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", destination, url], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`download failed for ${url}: ${result.stderr}`);
  }
}

function extract(archive: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  const archiveRelative = relative(assetRoot, archive).split(sep).join("/");
  const destinationRelative = relative(assetRoot, destination).split(sep).join("/");
  const result = archive.endsWith(".zip")
    ? spawnSync("unzip", ["-o", "-q", archiveRelative, "-d", destinationRelative], {
        cwd: assetRoot,
        encoding: "utf8",
      })
    : spawnSync("tar", ["-xzf", archiveRelative, "-C", destinationRelative], {
        cwd: assetRoot,
        encoding: "utf8",
      });
  if (result.status !== 0) {
    throw new Error(`extract failed for ${archive}: ${result.stderr}`);
  }
}

function main(): number {
  mkdirSync(downloads, { recursive: true });
  mkdirSync(binRoot, { recursive: true });
  mkdirSync(appData, { recursive: true });

  const assets: ManifestAsset[] = [];
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    for (const asset of manifest.assets) {
      assets.push(asset);
      const destination = join(downloads, fileNameFor(asset));
      const valid = existsSync(destination) && sha256(destination) === asset.sha256;
      if (!valid) {
        console.log(`fetching ${asset.id}`);
        download(asset.url, destination);
        const digest = sha256(destination);
        if (digest !== asset.sha256) {
          throw new Error(
            `checksum mismatch for ${asset.id}: expected ${asset.sha256}, got ${digest}`,
          );
        }
      }
      console.log(`verified ${asset.id} (${asset.size} bytes)`);
    }
  }

  const whisperArchive = join(downloads, fileNameFor(assetById(assets, "whisper-cli-win-x64")));
  const piperArchive = join(downloads, fileNameFor(assetById(assets, "piper-plus-rs-cli-win-x64")));
  const piperCsharpArchive = join(
    downloads,
    fileNameFor(assetById(assets, "piper-plus-cli-win-x64")),
  );
  const dictionaryArchive = join(
    downloads,
    fileNameFor(assetById(assets, "open-jtalk-dictionary-1.11")),
  );

  extract(whisperArchive, join(binRoot, "whisper"));
  extract(piperArchive, join(binRoot, "piper-rs"));
  extract(piperCsharpArchive, join(binRoot, "piper"));
  extract(dictionaryArchive, join(appData, "piper-plus"));

  const dictionaryEntries = readdirSync(join(appData, "piper-plus"));
  if (!dictionaryEntries.some((entry) => entry.startsWith("open_jtalk_dic_utf_8-1.11"))) {
    throw new Error("Open JTalk dictionary was not extracted");
  }
  const uvCache = spawnSync(
    "uv",
    [
      "run",
      "--no-project",
      "--with",
      "onnxruntime==1.32.0",
      "--with",
      "numpy==2.5.5",
      "python",
      "-c",
      "import onnxruntime, numpy",
    ],
    { encoding: "utf8" },
  );
  if (uvCache.status !== 0) {
    throw new Error(`failed to cache Python verification dependencies: ${uvCache.stderr}`);
  }
  console.log("python verification dependencies cached for offline runs");
  console.log(`voice assets ready under ${assetRoot}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
