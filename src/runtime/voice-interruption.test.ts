import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserDriver, BrowserSession } from "../browser/session";
import type { PageSnapshot, TabInfo } from "../browser/types";
import type { DesktopInputTransport } from "../desktop/input";
import type { ObservationData } from "../ipc/protocol";
import type { StopController } from "../operation/stop";
import { SkydiveRuntime } from "./skydive";

const observation: ObservationData = {
  observation_id: "obs-1",
  target_id: "window:10",
  target_version: 1,
  captured_at_ms: 1700000000000,
  uia_source: "cua-driver",
  window: {
    target_id: "window:10",
    hwnd: 10,
    pid: 20,
    title: "Test window",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    logical_bounds: { x: 0, y: 0, width: 400, height: 300 },
    dpi: 96,
    scale_percent: 100,
    visible: true,
    minimized: false,
  },
  elements: [],
};

interface Harness {
  runtime: SkydiveRuntime;
  interrupts: string[];
  emergencies: string[];
  resumes: number;
  reobserved: number[];
  stopController(): StopController;
  setObservation(value: ObservationData | null): void;
}

function createHarness(): Harness {
  const interrupts: string[] = [];
  const emergencies: string[] = [];
  const reobserved: number[] = [];
  let resumes = 0;
  const transport: DesktopInputTransport = {
    async execute() {},
    async emergencyStop(reason) {
      emergencies.push(reason);
    },
    async interrupt(reason) {
      interrupts.push(reason);
      return 1;
    },
    async resume() {
      resumes += 1;
    },
  };
  const runtime = new SkydiveRuntime(() => {}, {
    desktopTransport: transport,
    reobserveWindow: async (hwnd) => {
      reobserved.push(hwnd);
    },
  });
  return {
    runtime,
    interrupts,
    emergencies,
    get resumes() {
      return resumes;
    },
    reobserved,
    stopController: () => (runtime as unknown as { stopController: StopController }).stopController,
    setObservation: (value) => {
      (runtime as unknown as { lastObservation: ObservationData | null }).lastObservation = value;
    },
  };
}

async function beginExecuting(
  harness: Harness,
  observationValue?: ObservationData,
): Promise<number> {
  await harness.runtime.resetApprovalForSessionChange("pi-session-1");
  harness.emergencies.length = 0;
  if (observationValue !== undefined) {
    harness.setObservation(observationValue);
  }
  harness.runtime.startVoiceSession();
  harness.runtime.notifyVoiceExecuting();
  const started = await harness.runtime.handleVoiceSpeechStarted();
  expect(started.interrupted).toBe(true);
  return started.generation;
}

describe("SkydiveRuntime voice interruption", () => {
  test("speech start pauses operations without terminating the session", async () => {
    const harness = createHarness();
    await beginExecuting(harness, observation);
    expect(harness.runtime.voiceState).toBe("interrupted");
    expect(harness.stopController().isInterrupted).toBe(true);
    expect(harness.stopController().isStopped).toBe(false);
    expect(harness.interrupts).toEqual(["speech_started"]);
    expect(harness.emergencies).toEqual([]);
    await expect(harness.runtime.act({ kind: "window_focus" })).rejects.toMatchObject({
      code: "interrupted",
    });
    await expect(
      harness.runtime.browserAct({ action: "cancel_download", downloadId: "download-1" }),
    ).rejects.toMatchObject({ code: "interrupted" });
  });

  test("stale speech final results are ignored", async () => {
    const harness = createHarness();
    const generation = await beginExecuting(harness);
    const outcome = await harness.runtime.handleVoiceSpeechFinal({
      text: "止めて",
      generation: generation - 1,
    });
    expect(outcome.kind).toBe("ignored_stale");
    expect(harness.runtime.voiceState).toBe("interrupted");
    expect(harness.stopController().isInterrupted).toBe(true);
  });

  test("a correction reobserves the target and still executes no new input", async () => {
    const harness = createHarness();
    const generation = await beginExecuting(harness, observation);
    const outcome = await harness.runtime.handleVoiceSpeechFinal({
      text: "違う、左のボタン",
      generation,
    });
    expect(outcome).toMatchObject({ kind: "correction", reobserved: true });
    expect(harness.reobserved).toEqual([10]);
    expect(harness.runtime.voiceState).toBe("reobserving");
    expect(harness.stopController().isInterrupted).toBe(false);
    const resumed = await harness.runtime.resumeVoiceInterruption();
    expect(resumed.state).toBe("executing");
    expect(harness.stopController().isInterrupted).toBe(false);
    expect(harness.resumes).toBe(2);
  });

  test("a browser tab correction reobserves the tab while operations are paused", async () => {
    const snapshots: string[] = [];
    const tab: TabInfo = {
      tabId: "tab-1",
      url: "http://localhost:3000/",
      title: "Local test",
      openedByTask: true,
    };
    const snapshot: PageSnapshot = {
      tabId: "tab-1",
      url: "http://localhost:3000/",
      title: "Local test",
      sceneRevision: 1,
      dom: { nodeId: "root", tagName: "body", attributes: {}, children: [] },
      accessibility: {
        nodeId: "a11y-root",
        role: "WebArea",
        name: "Local test",
        children: [],
      },
    };
    const driver: BrowserDriver = {
      async launch() {},
      async close() {},
      async setNavigationGuard() {},
      async listTabs() {
        return [tab];
      },
      async openTab() {
        return tab;
      },
      async closeTab() {},
      async activateTab() {},
      async navigate() {},
      async snapshot(tabId) {
        snapshots.push(tabId);
        return snapshot;
      },
      async listFields() {
        return [];
      },
      async fillField() {},
      async uploadFile() {},
      async setChecked() {},
      async selectOption() {},
      async clickElement() {},
      async listDownloads() {
        return [];
      },
      async cancelDownload() {},
    };
    let resumes = 0;
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop() {},
      async interrupt() {
        return 1;
      },
      async resume() {
        resumes += 1;
      },
    };
    const runtime = new SkydiveRuntime(() => {}, { desktopTransport: transport });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    const stopController = (runtime as unknown as { stopController: StopController })
      .stopController;
    const session = new BrowserSession({
      driver,
      profileBaseDir: join(tmpdir(), "skydive-voice-browser-correction"),
      profileId: "default",
      inputEnabled: true,
      stop: stopController,
      authorizer: async () => ({ kind: "allow" }),
    });
    await session.start();
    (
      runtime as unknown as { browserOperations: { browserSession: BrowserSession | null } }
    ).browserOperations.browserSession = session;
    (runtime as unknown as { lastBrowserTabId: string | null }).lastBrowserTabId = "tab-1";
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    const started = await runtime.handleVoiceSpeechStarted();
    expect(started.interrupted).toBe(true);
    expect(stopController.isInterrupted).toBe(true);
    const outcome = await runtime.handleVoiceSpeechFinal({
      text: "違う、右のボタン",
      generation: started.generation,
    });
    expect(outcome).toMatchObject({ kind: "correction", reobserved: true });
    expect(snapshots).toEqual(["tab-1"]);
    expect(runtime.voiceState).toBe("reobserving");
    expect(stopController.isInterrupted).toBe(false);
    expect(resumes).toBe(1);
  });

  test("stop requests keep operations paused until the user resumes", async () => {
    const harness = createHarness();
    const generation = await beginExecuting(harness);
    const outcome = await harness.runtime.handleVoiceSpeechFinal({ text: "止めて", generation });
    expect(outcome.kind).toBe("stop_request");
    expect(harness.runtime.voiceState).toBe("paused");
    expect(harness.stopController().isInterrupted).toBe(true);
    const resumed = await harness.runtime.resumeVoiceInterruption();
    expect(resumed.state).toBe("listening");
    expect(harness.stopController().isInterrupted).toBe(false);
  });

  test("emergency stop ends voice mode and returns to final approval mode", async () => {
    const harness = createHarness();
    await harness.runtime.resetApprovalForSessionChange("pi-session-1");
    harness.emergencies.length = 0;
    expect(harness.runtime.approvals.setMode("full", "user_key")).toEqual({ kind: "granted" });
    harness.runtime.startVoiceSession();
    harness.runtime.notifyVoiceExecuting();
    await harness.runtime.handleVoiceSpeechStarted();
    await harness.runtime.stopOperations();
    expect(harness.runtime.voiceState).toBe("stopped");
    expect(harness.stopController().isStopped).toBe(true);
    expect(harness.runtime.approvals.currentMode).toBe("final");
    expect(harness.emergencies).toContain("emergency_stop");
  });

  test("voice mode cannot start after operations are stopped", async () => {
    const harness = createHarness();
    await harness.runtime.stopOperations();
    expect(() => harness.runtime.startVoiceSession()).toThrow(/stopped/);
  });

  test("a failed reobservation keeps operations paused", async () => {
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop() {},
      async interrupt() {
        return undefined;
      },
      async resume() {},
    };
    const runtime = new SkydiveRuntime(() => {}, {
      desktopTransport: transport,
      reobserveWindow: async () => {
        throw new Error("observe failed");
      },
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    (runtime as unknown as { lastObservation: unknown }).lastObservation = {
      window: { hwnd: 10 },
    };
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    const started = await runtime.handleVoiceSpeechStarted();
    const outcome = await runtime.handleVoiceSpeechFinal({
      text: "違う、左のボタン",
      generation: started.generation,
    });
    expect(outcome).toMatchObject({ kind: "correction", reobserved: false });
    expect(runtime.voiceState).toBe("paused");
    const stopController = (runtime as unknown as { stopController: StopController })
      .stopController;
    expect(stopController.isInterrupted).toBe(true);
  });

  test("a new speech start during reobservation is not overridden", async () => {
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop() {},
      async interrupt() {
        return undefined;
      },
      async resume() {},
    };
    const release: { fn: (() => void) | null } = { fn: null };
    const runtime = new SkydiveRuntime(() => {}, {
      desktopTransport: transport,
      reobserveWindow: async () => {
        await new Promise<void>((resolve) => {
          release.fn = resolve;
        });
      },
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    (runtime as unknown as { lastObservation: unknown }).lastObservation = {
      window: { hwnd: 10 },
    };
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    const started = await runtime.handleVoiceSpeechStarted();
    const pending = runtime.handleVoiceSpeechFinal({
      text: "違う、左のボタン",
      generation: started.generation,
    });
    await runtime.handleVoiceSpeechStarted();
    expect(runtime.voiceState).toBe("interrupted");
    const stopController = (runtime as unknown as { stopController: StopController })
      .stopController;
    expect(stopController.isInterrupted).toBe(true);
    release.fn?.();
    const outcome = await pending;
    expect(outcome.reobserved).toBe(false);
    expect(runtime.voiceState).toBe("interrupted");
    expect(stopController.isInterrupted).toBe(true);
  });

  test("audio errors stop voice mode and notify the user", async () => {
    const notifications: Array<{ message: string; level: string }> = [];
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop() {},
      async interrupt() {
        return undefined;
      },
      async resume() {},
    };
    const runtime = new SkydiveRuntime((notification) => notifications.push(notification), {
      desktopTransport: transport,
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    await runtime.handleVoiceSpeechStarted();
    runtime.handleVoiceAudioError("capture_error", "device unplugged");
    expect(runtime.voiceState).toBe("stopped");
    expect(runtime.approvals.snapshot().stopped).toBe(true);
    expect(
      notifications.some(
        (notification) =>
          notification.level === "warning" && notification.message.includes("capture_error"),
      ),
    ).toBe(true);
  });

  test("recognition failures recover listening without stopping the session", async () => {
    const notifications: Array<{ message: string; level: string }> = [];
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop() {},
      async interrupt() {
        return undefined;
      },
      async resume() {},
    };
    const runtime = new SkydiveRuntime((notification) => notifications.push(notification), {
      desktopTransport: transport,
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.startVoiceSession();
    const started = await runtime.handleVoiceSpeechStarted();
    expect(started.interrupted).toBe(false);
    expect(runtime.voiceState).toBe("recognizing");
    runtime.handleVoiceAudioError("recognition_failed", "whisper failed");
    expect(runtime.voiceState).toBe("listening");
    expect(runtime.approvals.snapshot().stopped).toBe(false);
    const stopController = (runtime as unknown as { stopController: StopController })
      .stopController;
    expect(stopController.isStopped).toBe(false);
    expect(
      notifications.some((notification) => notification.message.includes("recognition failed")),
    ).toBe(true);
  });

  test("playback errors and turn completion return to listening", async () => {
    const notifications: Array<{ message: string; level: string }> = [];
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop() {},
      async interrupt() {
        return undefined;
      },
      async resume() {},
    };
    const runtime = new SkydiveRuntime((notification) => notifications.push(notification), {
      desktopTransport: transport,
    });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.startVoiceSession();
    runtime.notifyVoiceExecuting();
    runtime.handleVoicePlaybackError("tts missing");
    expect(runtime.voiceState).toBe("listening");
    runtime.notifyVoiceExecuting();
    runtime.notifyVoiceTurnCompleted();
    expect(runtime.voiceState).toBe("listening");
    expect(
      notifications.some((notification) => notification.message.includes("playback failed")),
    ).toBe(true);
  });
});
