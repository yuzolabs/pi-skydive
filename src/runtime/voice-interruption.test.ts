import { describe, expect, test } from "bun:test";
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
});
