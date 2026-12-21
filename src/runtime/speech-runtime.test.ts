import { describe, expect, test } from "bun:test";
import type { DesktopInputTransport } from "../desktop/input";
import { SkydiveRuntime } from "./skydive";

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

describe("SkydiveRuntime speech wiring", () => {
  test("sends speech configuration, speak and cancel commands", async () => {
    const commands: Array<{ kind: string; params?: Record<string, unknown> }> = [];
    const runtime = new SkydiveRuntime(() => {}, { desktopTransport: createTransport() });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    const fakeSession = {
      state: "ready",
      sendCommand: async (input: {
        commandId: string;
        kind: string;
        params?: Record<string, unknown>;
      }) => {
        commands.push({
          kind: input.kind,
          ...(input.params === undefined ? {} : { params: input.params }),
        });
        if (input.kind === "speech_status" || input.kind === "speech_configure") {
          return {
            commandId: input.commandId,
            status: "ok",
            kind: input.kind,
            data: {
              recognition_ready: true,
              synthesis_ready: true,
              output_language: "ja",
              playback_active: false,
            },
          };
        }
        if (input.kind === "speak") {
          return {
            commandId: input.commandId,
            status: "ok",
            kind: "speak",
            data: { playback_id: 1 },
          };
        }
        return { commandId: input.commandId, status: "ok", kind: "cancel_speech" };
      },
    };
    (runtime as unknown as { session: unknown }).session = fakeSession;
    const status = await runtime.speechStatus();
    expect(status.recognition_ready).toBe(true);
    const configured = await runtime.configureSpeech({
      whisperBin: "w",
      whisperModel: "m",
      piperJaBin: "p",
      outputLanguage: "en",
    });
    expect(configured.synthesis_ready).toBe(true);
    const spoken = await runtime.speak("こんにちは", "ja");
    expect(spoken.playback_id).toBe(1);
    await runtime.cancelSpeech();
    expect(commands.map((command) => command.kind)).toEqual([
      "speech_status",
      "speech_configure",
      "speak",
      "cancel_speech",
    ]);
    expect(commands[1]?.params).toMatchObject({
      whisper_bin: "w",
      whisper_model: "m",
      piper_ja_bin: "p",
      output_language: "en",
    });
    expect(commands[2]?.params).toEqual({ text: "こんにちは", language: "ja" });
  });

  test("notifies when speech playback fails", () => {
    const notifications: Array<{ message: string; level: string }> = [];
    const runtime = new SkydiveRuntime((notification) => notifications.push(notification), {
      desktopTransport: createTransport(),
    });
    runtime.handleVoicePlaybackError("device missing");
    expect(notifications[0]?.level).toBe("warning");
    expect(notifications[0]?.message).toContain("device missing");
  });

  test("passes device and AEC options to voice_start", async () => {
    const commands: Array<{ kind: string; params?: Record<string, unknown> }> = [];
    const runtime = new SkydiveRuntime(() => {}, { desktopTransport: createTransport() });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    const fakeSession = {
      state: "ready",
      sendCommand: async (input: {
        commandId: string;
        kind: string;
        params?: Record<string, unknown>;
      }) => {
        commands.push({
          kind: input.kind,
          ...(input.params === undefined ? {} : { params: input.params }),
        });
        return {
          commandId: input.commandId,
          status: "ok",
          kind: "voice_start",
          data: {
            active: true,
            speaking: false,
            device_id: "input:0",
            device_name: "Mic",
            aec_active: false,
            barge_in: false,
          },
        };
      },
    };
    (runtime as unknown as { session: unknown }).session = fakeSession;
    const status = await runtime.startVoiceCapture({ deviceId: "input:0", aecEnabled: false });
    expect(status.active).toBe(true);
    expect(status.aec_active).toBe(false);
    expect(commands).toEqual([
      { kind: "voice_start", params: { device_id: "input:0", aec_enabled: false } },
    ]);
  });
});
