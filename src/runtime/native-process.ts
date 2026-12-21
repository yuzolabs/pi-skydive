import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultAssetRoot, IntegrityError } from "../integrity/startup";
import { TRUSTED_KEYS } from "../integrity/trusted-keys";
import { type TrustedKeyMap, verifyInstallation } from "../integrity/verify";
import { StreamTransport } from "../ipc/transport";

export const PACKAGED_NATIVE_ASSET_ID = "native-helper";

export type NativeBinarySource = "override" | "packaged" | "development";

export interface NativeBinaryInfo {
  path: string;
  source: NativeBinarySource;
  verified: boolean;
}

export interface ResolveNativeBinaryOptions {
  assetRoot?: string;
  trustedKeys?: TrustedKeyMap;
  configuredPath?: string;
  developmentRoot?: string;
}

export interface NativeProcess {
  child: ChildProcessWithoutNullStreams;
  transport: StreamTransport;
}

export function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function packagedAssetRoot(options: ResolveNativeBinaryOptions): string | null {
  if (options.assetRoot !== undefined) {
    return options.assetRoot;
  }
  try {
    return defaultAssetRoot();
  } catch {
    return null;
  }
}

function resolvePackagedNativeBinary(
  assetRoot: string,
  trustedKeys: TrustedKeyMap,
): NativeBinaryInfo | null {
  const result = verifyInstallation({ assetRoot, trustedKeys });
  if (!result.ok) {
    throw new IntegrityError(result.issues);
  }
  const asset = result.manifest.assets.find((entry) => entry.id === PACKAGED_NATIVE_ASSET_ID);
  if (asset === undefined) {
    return null;
  }
  return { path: resolve(assetRoot, asset.path), source: "packaged", verified: true };
}

export function resolveNativeBinaryInfo(
  options: ResolveNativeBinaryOptions = {},
): NativeBinaryInfo {
  const configured = options.configuredPath ?? process.env.SKYDIVE_NATIVE_BIN;
  if (configured !== undefined && configured.length > 0) {
    return { path: resolve(configured), source: "override", verified: false };
  }
  const assetRoot = packagedAssetRoot(options);
  if (assetRoot !== null) {
    const packaged = resolvePackagedNativeBinary(assetRoot, options.trustedKeys ?? TRUSTED_KEYS);
    if (packaged !== null) {
      return packaged;
    }
  }
  const executable = process.platform === "win32" ? "pi-skydive-native.exe" : "pi-skydive-native";
  const targetRoot = options.developmentRoot ?? join(repositoryRoot(), "native", "target");
  const candidates = [
    join(targetRoot, "release", executable),
    join(targetRoot, "debug", executable),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { path: candidate, source: "development", verified: false };
    }
  }
  return { path: candidates[0] ?? executable, source: "development", verified: false };
}

export function resolveNativeBinary(): string {
  return resolveNativeBinaryInfo().path;
}

export function spawnNativeProcess(binaryPath: string = resolveNativeBinary()): NativeProcess {
  if (!existsSync(binaryPath)) {
    throw new Error(
      `native helper binary is missing at ${binaryPath}; run "cargo build --locked" in native/`,
    );
  }
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- the helper path comes from a fixed list or the local SKYDIVE_NATIVE_BIN override
  const child = spawn(binaryPath, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const pidFile = process.env.SKYDIVE_PID_FILE;
  if (pidFile !== undefined && pidFile.length > 0 && child.pid !== undefined) {
    appendFileSync(pidFile, `${child.pid}\n`);
  }
  return { child, transport: new StreamTransport(child) };
}

export function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      resolveExit(false);
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit(true);
    });
  });
}

export async function terminateProcess(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 2000,
): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  try {
    child.stdin.end();
  } catch {
    // The stream may already be closed.
  }
  if (await waitForExit(child, timeoutMs)) {
    return;
  }
  child.kill();
  if (await waitForExit(child, timeoutMs)) {
    return;
  }
  child.kill("SIGKILL");
  await waitForExit(child, timeoutMs);
}
