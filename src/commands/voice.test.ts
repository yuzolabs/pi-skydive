import { describe, expect, test } from "bun:test";
import type { DesktopInputTransport } from "../desktop/input";
import { SkydiveRuntime } from "../runtime/skydive";
import { reportSettings } from "./report";
import { handleSkydiveCommand } from "./skydive";

function createTransport(): DesktopInputTransport {
  return {
    async execute() {},
    async emergencyStop() {},
    async interrupt() {
      return undefined;
    },
    async resume() {},
  };
}

interface FakeSessionState {
  active: boolean;
  deviceId: string | null;
  deviceName: string;
  aecActive: boolean;
  outputLanguage: "ja" | "en";
  playbackActive: boolean;
  commands: Array<{ kind: string; params?: Record<string, unknown> }>;
}

function voiceStatus(state: FakeSessionState) {
  return {
    active: state.active,
    speaking: false,
    ...(state.active && state.deviceId !== null
      ? { device_id: state.deviceId, device_name: state.deviceName }
      : {}),
    aec_active: state.aecActive,
    barge_in: state.aecActive,
  };
}

function speechStatus(state: FakeSessionState) {
  return {
    recognition_ready: true,
    synthesis_ready: true,
    output_language: state.outputLanguage,
    playback_active: state.playbackActive,
  };
}

function createFakeSession(state: FakeSessionState) {
  return {
    state: "ready",
    sendCommand: async (input: {
      commandId: string;
      kind: string;
      params?: Record<string, unknown>;
    }) => {
      state.commands.push({
        kind: input.kind,
        ...(input.params === undefined ? {} : { params: input.params }),
      });
      switch (input.kind) {
        case "speech_configure": {
          const output = input.params?.output_language;
          if (output === "ja" || output === "en") {
            state.outputLanguage = output;
          }
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "speech_configure",
            data: speechStatus(state),
          };
        }
        case "speech_status":
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "speech_status",
            data: speechStatus(state),
          };
        case "voice_start": {
          state.active = true;
          const device = input.params?.device_id;
          state.deviceId = typeof device === "string" ? device : "input:0";
          state.deviceName = state.deviceId === "input:1" ? "USB Mic" : "Mic";
          state.aecActive = input.params?.aec_enabled !== false;
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "voice_start",
            data: voiceStatus(state),
          };
        }
        case "voice_stop":
          state.active = false;
          state.playbackActive = false;
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "voice_stop",
            data: voiceStatus(state),
          };
        case "voice_status":
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "voice_status",
            data: voiceStatus(state),
          };
        case "audio_devices":
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "audio_devices",
            data: {
              inputs: [
                { id: "input:0", name: "Mic", is_default: true },
                { id: "input:1", name: "USB Mic", is_default: false },
              ],
            },
          };
        default:
          return { commandId: input.commandId, status: "ok", kind: input.kind };
      }
    },
  };
}

async function setup() {
  const state: FakeSessionState = {
    active: false,
    deviceId: null,
    deviceName: "",
    aecActive: true,
    outputLanguage: "ja",
    playbackActive: false,
    commands: [],
  };
  const notifications: Array<{ message: string; level: string }> = [];
  const runtime = new SkydiveRuntime((notification) => notifications.push(notification), {
    desktopTransport: createTransport(),
  });
  await runtime.resetApprovalForSessionChange("pi-session-1");
  (runtime as unknown as { session: unknown }).session = createFakeSession(state);
  return { state, notifications, runtime };
}

describe("/skydive voice commands", () => {
  test("starts and stops voice mode", async () => {
    const { state, notifications, runtime } = await setup();
    await handleSkydiveCommand("voice start", runtime);
    expect(notifications.at(-1)?.message).toContain("Skydive voice started");
    expect(notifications.at(-1)?.message).toContain("active=true");
    expect(runtime.voiceState).toBe("listening");
    const kinds = state.commands.map((command) => command.kind);
    expect(kinds).toContain("speech_configure");
    expect(kinds).toContain("voice_start");
    expect(kinds).toContain("speech_status");
    const voiceStart = state.commands.find((command) => command.kind === "voice_start");
    expect(voiceStart?.params).toMatchObject({ aec_enabled: true });
    await handleSkydiveCommand("voice stop", runtime);
    expect(state.active).toBe(false);
    expect(notifications.at(-1)?.message).toContain("Skydive voice stopped");
  });

  test("reports voice status and changes the output language", async () => {
    const { state, notifications, runtime } = await setup();
    await handleSkydiveCommand("voice language en", runtime);
    expect(state.outputLanguage).toBe("en");
    expect(notifications.at(-1)?.message).toContain("Skydive voice output language: en");
    await handleSkydiveCommand("voice status", runtime);
    expect(notifications.at(-1)?.message).toContain("Skydive voice: state=");
    expect(notifications.at(-1)?.message).toContain("output_language=en");
    reportSettings(runtime);
    expect(notifications.at(-1)?.message).toContain("voice_state=");
    expect(notifications.at(-1)?.message).toContain("voice_output_language=en");
  });

  test("lists and switches voice devices", async () => {
    const { state, notifications, runtime } = await setup();
    await handleSkydiveCommand("voice device", runtime);
    expect(notifications.at(-1)?.message).toContain("input:0");
    expect(notifications.at(-1)?.message).toContain("USB Mic");
    await handleSkydiveCommand("voice start", runtime);
    await handleSkydiveCommand("voice device input:1", runtime);
    expect(notifications.at(-1)?.message).toContain("Skydive voice device set: input:1");
    const voiceStarts = state.commands.filter((command) => command.kind === "voice_start");
    expect(voiceStarts.at(-1)?.params).toMatchObject({
      device_id: "input:1",
      aec_enabled: true,
    });
  });

  test("resumes voice operations after an interruption", async () => {
    const { notifications, runtime } = await setup();
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    await runtime.handleVoiceSpeechStarted();
    expect(runtime.voiceState).toBe("interrupted");
    await handleSkydiveCommand("voice resume", runtime);
    expect(runtime.voiceState).toBe("listening");
    expect(notifications.at(-1)?.message).toContain("Skydive voice resumed");
  });

  test("delivers recognized instructions and ignores stale generations", async () => {
    const { runtime } = await setup();
    const instructions: Array<{ text: string; generation: number }> = [];
    runtime.setVoiceInstructionHandler((text, generation) => {
      instructions.push({ text, generation });
      return true;
    });
    runtime.startVoiceSession();
    const started = await runtime.handleVoiceSpeechStarted();
    expect(started.interrupted).toBe(false);
    const stale = await runtime.handleVoiceSpeechFinal({
      text: "メモ帳を開いて",
      generation: started.generation - 1,
    });
    expect(stale.kind).toBe("ignored_stale");
    const outcome = await runtime.handleVoiceSpeechFinal({
      text: "メモ帳を開いて",
      generation: started.generation,
    });
    expect(outcome.kind).toBe("instruction");
    expect(instructions).toEqual([{ text: "メモ帳を開いて", generation: started.generation }]);
    expect(runtime.voiceState).toBe("executing");
  });

  test("delivers correction utterances to Pi after reobservation", async () => {
    const instructions: Array<{ text: string; generation: number }> = [];
    const reobserved: number[] = [];
    const runtime = new SkydiveRuntime(() => {}, {
      desktopTransport: createTransport(),
      reobserveWindow: async (hwnd) => {
        reobserved.push(hwnd);
      },
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    (runtime as unknown as { lastObservation: unknown }).lastObservation = {
      window: { hwnd: 10 },
    };
    runtime.setVoiceInstructionHandler((text, generation) => {
      instructions.push({ text, generation });
      return true;
    });
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    const started = await runtime.handleVoiceSpeechStarted();
    expect(started.interrupted).toBe(true);
    const outcome = await runtime.handleVoiceSpeechFinal({
      text: "違う、左のボタン",
      generation: started.generation,
    });
    expect(outcome.kind).toBe("correction");
    expect(outcome.reobserved).toBe(true);
    expect(reobserved).toEqual([10]);
    expect(instructions).toEqual([{ text: "違う、左のボタン", generation: started.generation }]);
    expect(runtime.voiceState).toBe("executing");
  });

  test("a rejected correction keeps operations paused", async () => {
    const reobserved: number[] = [];
    const runtime = new SkydiveRuntime(() => {}, {
      desktopTransport: createTransport(),
      reobserveWindow: async (hwnd) => {
        reobserved.push(hwnd);
      },
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    (runtime as unknown as { lastObservation: unknown }).lastObservation = {
      window: { hwnd: 10 },
    };
    runtime.setVoiceInstructionHandler(() => false);
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    const started = await runtime.handleVoiceSpeechStarted();
    const outcome = await runtime.handleVoiceSpeechFinal({
      text: "違う、左のボタン",
      generation: started.generation,
    });
    expect(outcome.reobserved).toBe(true);
    expect(reobserved).toEqual([10]);
    expect(runtime.voiceState).toBe("paused");
    const stopController = (runtime as unknown as { stopController: { isInterrupted: boolean } })
      .stopController;
    expect(stopController.isInterrupted).toBe(true);
  });

  test("rejects an unknown voice device without stopping capture", async () => {
    const { state, notifications, runtime } = await setup();
    await handleSkydiveCommand("voice start", runtime);
    const startsBefore = state.commands.filter((command) => command.kind === "voice_start").length;
    const stopsBefore = state.commands.filter((command) => command.kind === "voice_stop").length;
    await handleSkydiveCommand("voice device input:9", runtime);
    expect(notifications.at(-1)?.message).toContain("Skydive voice device failed");
    expect(state.commands.filter((command) => command.kind === "voice_start").length).toBe(
      startsBefore,
    );
    expect(state.commands.filter((command) => command.kind === "voice_stop").length).toBe(
      stopsBefore,
    );
    expect(state.active).toBe(true);
    expect(runtime.voiceSettings().deviceId).toBeNull();
  });

  test("reports usage for unknown voice subcommands", async () => {
    const { notifications, runtime } = await setup();
    await handleSkydiveVoiceUnknown(notifications, runtime);
  });
});

async function handleSkydiveVoiceUnknown(
  notifications: Array<{ message: string; level: string }>,
  runtime: SkydiveRuntime,
): Promise<void> {
  await handleSkydiveCommand("voice unknown", runtime);
  expect(notifications.at(-1)?.level).toBe("warning");
  expect(notifications.at(-1)?.message).toContain("usage: /skydive voice");
}
