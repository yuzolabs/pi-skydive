import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { IpcSession } from "../src/ipc/session";
import {
  repositoryRoot,
  resolveNativeBinary,
  spawnNativeProcess,
  terminateProcess,
} from "../src/runtime/native-process";

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

async function main(): Promise<number> {
  const binary = resolveNativeBinary();
  if (!existsSync(binary)) {
    console.error(
      `native helper binary is missing at ${binary}; run "cargo build --locked" in native/`,
    );
    return 1;
  }
  const native = spawnNativeProcess(binary);
  const session = new IpcSession(native.transport, {
    sessionId: "verification-session",
    extensionVersion: "0.1.0",
    commandTimeoutMs: 5000,
  });
  try {
    const ack = await session.connect();
    console.log(`handshake ok: native=${ack.native_version} protocol=${ack.protocol_version}`);
    for (let index = 0; index < 5; index += 1) {
      await session.sendCommand({ commandId: randomUUID(), kind: "ping" });
    }
    const durations: number[] = [];
    for (let index = 0; index < 40; index += 1) {
      const startedAt = performance.now();
      await session.sendCommand({ commandId: randomUUID(), kind: "ping" });
      durations.push(performance.now() - startedAt);
    }
    const roundTrip = median(durations);
    console.log(`ipc round trip median ${roundTrip.toFixed(2)} ms (40 samples)`);
    if (roundTrip > 50) {
      console.error(`ipc round trip median ${roundTrip} ms exceeds the 50 ms limit`);
      return 1;
    }
    await session.sendCommand({ commandId: randomUUID(), kind: "emergency_stop" });
    console.log(
      `stop applied: reason=${session.lastStop?.reason} generation=${session.currentInterruptGeneration}`,
    );
    if (session.state !== "stopped") {
      console.error("session did not stop after emergency_stop");
      return 1;
    }
    console.log(`OK ipc verified under ${repositoryRoot()}`);
    return 0;
  } finally {
    session.stop("verification_done");
    await terminateProcess(native.child);
  }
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
