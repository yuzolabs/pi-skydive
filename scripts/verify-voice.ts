import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DesktopInputTransport } from "../src/desktop/input";
import { IpcSession } from "../src/ipc/session";
import {
  resolveNativeBinaryInfo,
  spawnNativeProcess,
  terminateProcess,
} from "../src/runtime/native-process";
import { SkydiveRuntime } from "../src/runtime/skydive";
import { extractAssistantText, sanitizeVoiceInstruction } from "../src/voice/instruction";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

function createTransport(stops: string[], interrupts: string[]): DesktopInputTransport {
  return {
    async execute() {},
    async emergencyStop(reason) {
      stops.push(reason);
    },
    async interrupt(reason) {
      interrupts.push(reason);
      return 1;
    },
    async resume() {},
  };
}

async function measureInterruptionLatency(): Promise<number> {
  const samples: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    const interrupts: string[] = [];
    const stops: string[] = [];
    const runtime = new SkydiveRuntime(() => {}, {
      desktopTransport: createTransport(stops, interrupts),
    });
    await runtime.resetApprovalForSessionChange("verify-session");
    const stopsBefore = stops.length;
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    const startedAt = performance.now();
    const outcome = await runtime.handleVoiceSpeechStarted();
    samples.push(performance.now() - startedAt);
    assert(outcome.interrupted, "speech start interrupts executing work");
    assert(interrupts.includes("speech_started"), "native interrupt command is sent");
    assert(stops.length === stopsBefore, "speech interruption does not send emergency stop");
    assert(runtime.voiceState === "interrupted", "voice state is interrupted");
  }
  return median(samples);
}

async function verifyConversationFlow(
  notifications: Array<{ message: string; level: string }>,
): Promise<void> {
  const runtime = new SkydiveRuntime((notification) => notifications.push(notification), {
    desktopTransport: createTransport([], []),
  });
  await runtime.resetApprovalForSessionChange("verify-session");
  const instructions: string[] = [];
  runtime.setVoiceInstructionHandler((text, generation) => {
    if (generation !== runtime.voiceGeneration) {
      return false;
    }
    const sanitized = sanitizeVoiceInstruction(text);
    if (sanitized === null) {
      return false;
    }
    instructions.push(sanitized);
    return true;
  });
  runtime.startVoiceSession();
  const started = await runtime.handleVoiceSpeechStarted();
  assert(!started.interrupted, "speech during listening starts recognition");
  const instruction = await runtime.handleVoiceSpeechFinal({
    text: "メモ帳を開いて、こんにちはと入力して",
    generation: started.generation,
  });
  assert(instruction.kind === "instruction", "utterance is delivered as instruction");
  assert(instructions.length === 1, "instruction handler received the text");
  assert(runtime.voiceState === "executing", "voice state moves to executing");

  let reobserved = 0;
  const correctionRuntime = new SkydiveRuntime(() => {}, {
    desktopTransport: createTransport([], []),
    reobserveWindow: async () => {
      reobserved += 1;
    },
  });
  await correctionRuntime.resetApprovalForSessionChange("verify-session");
  (correctionRuntime as unknown as { lastObservation: unknown }).lastObservation = {
    window: { hwnd: 10 },
  };
  correctionRuntime.startVoiceSession();
  correctionRuntime.notifyVoiceExecuting();
  const correctionStarted = await correctionRuntime.handleVoiceSpeechStarted();
  const correction = await correctionRuntime.handleVoiceSpeechFinal({
    text: "違う、左のボタン",
    generation: correctionStarted.generation,
  });
  assert(correction.kind === "correction", "correction is classified");
  assert(correction.reobserved === true, "correction triggers reobservation");
  assert(reobserved === 1, "reobserve callback called once");
  assert(correctionRuntime.voiceState === "reobserving", "state is reobserving");

  const pauseRuntime = new SkydiveRuntime(() => {}, {
    desktopTransport: createTransport([], []),
  });
  await pauseRuntime.resetApprovalForSessionChange("verify-session");
  pauseRuntime.startVoiceSession();
  pauseRuntime.notifyVoiceExecuting();
  const pauseStarted = await pauseRuntime.handleVoiceSpeechStarted();
  const stopOutcome = await pauseRuntime.handleVoiceSpeechFinal({
    text: "止めて",
    generation: pauseStarted.generation,
  });
  assert(stopOutcome.kind === "stop_request", "stop request is classified");
  assert(pauseRuntime.voiceState === "paused", "stop request stays paused");

  const errorRuntime = new SkydiveRuntime((notification) => notifications.push(notification), {
    desktopTransport: createTransport([], []),
  });
  await errorRuntime.resetApprovalForSessionChange("verify-session");
  errorRuntime.startVoiceSession();
  errorRuntime.handleVoiceAudioError("capture_error", "device unplugged");
  assert(errorRuntime.voiceState === "stopped", "audio error stops voice");
  assert(
    notifications.some((notification) => notification.message.includes("capture_error")),
    "audio error notifies the user",
  );

  assert(sanitizeVoiceInstruction("/skydive mode full") === null, "slash command rejected");
  const assistantText = extractAssistantText({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "internal" },
      { type: "text", text: "完了しました" },
    ],
  });
  assert(assistantText === "完了しました", "assistant text extracted without thinking");
  console.log(
    "conversation flow OK: instruction delivered, correction reobserved, audio error notified",
  );
}

async function measureNativeInterruptRoundtrip(): Promise<number | null> {
  const info = resolveNativeBinaryInfo();
  if (!existsSync(info.path)) {
    console.log(`native binary not found at ${info.path}; skipping real native IPC measurement`);
    return null;
  }
  const native = spawnNativeProcess(info.path);
  const session = new IpcSession(native.transport, {
    sessionId: `verify-voice-${randomUUID()}`,
    extensionVersion: "0.1.0",
    commandTimeoutMs: 2000,
  });
  try {
    await session.connect();
    const samples: number[] = [];
    for (let index = 0; index < 20; index += 1) {
      const startedAt = performance.now();
      const result = await session.sendCommand({
        commandId: randomUUID(),
        kind: "interrupt",
        params: { reason: "speech_started" },
      });
      samples.push(performance.now() - startedAt);
      assert(result.kind === "interrupt", "native interrupt returns interrupt data");
      session.adoptInterruptGeneration(result.data.interrupt_generation);
      await session.sendCommand({ commandId: randomUUID(), kind: "resume" });
    }
    await session.sendCommand({ commandId: randomUUID(), kind: "shutdown" });
    return median(samples);
  } finally {
    session.stop("extension_stop");
    await terminateProcess(native.child);
  }
}

async function main(): Promise<number> {
  const notifications: Array<{ message: string; level: string }> = [];
  const latency = await measureInterruptionLatency();
  console.log(
    `speech interruption stop latency median ${latency.toFixed(2)} ms (20 runs, mock transport)`,
  );
  assert(latency < 150, `speech interruption stop latency median ${latency} ms exceeds 150 ms`);
  const nativeLatency = await measureNativeInterruptRoundtrip();
  if (nativeLatency !== null) {
    console.log(
      `real native interrupt IPC roundtrip median ${nativeLatency.toFixed(2)} ms (20 runs, native helper; excludes VAD detection and audio hardware)`,
    );
    assert(
      nativeLatency < 150,
      `native interrupt roundtrip median ${nativeLatency} ms exceeds 150 ms`,
    );
  }
  await verifyConversationFlow(notifications);
  console.log(
    "OK voice conversation verification completed (mock runtime flow; real native IPC roundtrip measured when binary available; real audio hardware and downloaded assets not exercised)",
  );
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
