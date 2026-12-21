import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const MAX_PACKAGE_BYTES = 500 * 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MINIMUM_RELEASE_AGE_SECONDS = 604800;

function directorySize(path: string): number {
  const stats = statSync(path);
  if (!stats.isDirectory()) {
    return stats.size;
  }
  let total = 0;
  for (const entry of readdirSync(path)) {
    total += directorySize(join(path, entry));
  }
  return total;
}

function packageSize(packageDirectory: string, files: string[]): number {
  let total = statSync(join(packageDirectory, "package.json")).size;
  for (const entry of files) {
    const path = join(packageDirectory, entry);
    if (existsSync(path)) {
      total += directorySize(path);
    }
  }
  return total;
}

function checkCooldown(): void {
  const bunfig = readFileSync(join(repoRoot, "bunfig.toml"), "utf8");
  const match = bunfig.match(/minimumReleaseAge\s*=\s*(\d+)/);
  if (match === null || Number(match[1]) !== MINIMUM_RELEASE_AGE_SECONDS) {
    throw new Error(
      `bunfig.toml minimumReleaseAge must be ${MINIMUM_RELEASE_AGE_SECONDS} seconds (7 days)`,
    );
  }
  console.log("cooldown: bunfig.toml minimumReleaseAge = 604800 seconds (7 days)");
}

function checkPinnedDependencies(): void {
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    files?: string[];
  };
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(`dependency ${name} must be pinned to an exact version, found ${version}`);
    }
  }
  const files = manifest.files ?? [];
  if (files.some((entry) => entry.includes(".agents"))) {
    throw new Error("package files must not include .agents");
  }
  console.log(
    `dependencies pinned: ${Object.keys(manifest.dependencies ?? {}).join(", ") || "none"}`,
  );
}

function checkCapacity(): void {
  const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    files?: string[];
  };
  const assetManifest = JSON.parse(
    readFileSync(join(repoRoot, "packages", "win32-x64", "package.json"), "utf8"),
  ) as { files?: string[] };
  const browserManifest = JSON.parse(
    readFileSync(join(repoRoot, "packages", "browser-win32-x64", "package.json"), "utf8"),
  ) as { files?: string[] };
  const packages = [
    { name: "pi-skydive", directory: repoRoot, files: rootManifest.files ?? [] },
    {
      name: "pi-skydive-win32-x64",
      directory: join(repoRoot, "packages", "win32-x64"),
      files: assetManifest.files ?? [],
    },
    {
      name: "pi-skydive-browser-win32-x64",
      directory: join(repoRoot, "packages", "browser-win32-x64"),
      files: browserManifest.files ?? [],
    },
  ];
  let total = 0;
  for (const entry of packages) {
    const bytes = packageSize(entry.directory, entry.files);
    total += bytes;
    console.log(`capacity: ${entry.name} ${(bytes / (1024 * 1024)).toFixed(2)} MiB`);
    if (bytes > MAX_PACKAGE_BYTES) {
      throw new Error(`${entry.name} exceeds the 500 MiB package limit (${bytes} bytes)`);
    }
  }
  if (total > MAX_TOTAL_BYTES) {
    throw new Error(`total distribution size exceeds the 2 GiB limit (${total} bytes)`);
  }
  console.log(`capacity: total ${(total / (1024 * 1024)).toFixed(2)} MiB (limit 2 GiB)`);
}

function checkPolicyDocument(): void {
  const path = join(repoRoot, "docs", "distribution-policy.md");
  if (!existsSync(path)) {
    throw new Error("docs/distribution-policy.md is missing");
  }
  const text = readFileSync(path, "utf8");
  for (const keyword of ["7 日", "500 MiB", "2 GiB", "Dependabot"]) {
    if (!text.includes(keyword)) {
      throw new Error(`docs/distribution-policy.md does not document: ${keyword}`);
    }
  }
  console.log(
    "policy document: docs/distribution-policy.md covers cooldown, capacity, and updates",
  );
}

function main(): number {
  checkCooldown();
  checkPinnedDependencies();
  checkCapacity();
  checkPolicyDocument();
  console.log("OK release policy verified");
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
