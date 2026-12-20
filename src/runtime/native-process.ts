import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamTransport } from "../ipc/transport";

export interface NativeProcess {
  child: ChildProcessWithoutNullStreams;
  transport: StreamTransport;
}

export function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function resolveNativeBinary(): string {
  const configured = process.env.SKYDIVE_NATIVE_BIN;
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  const executable = process.platform === "win32" ? "pi-skydive-native.exe" : "pi-skydive-native";
  const candidates = [
    join(repositoryRoot(), "native", "target", "release", executable),
    join(repositoryRoot(), "native", "target", "debug", executable),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? executable;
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
