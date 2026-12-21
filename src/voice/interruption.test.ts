import { describe, expect, test } from "bun:test";
import { classifyUtterance, VoiceInterruptionController } from "./interruption";

describe("utterance classification", () => {
  test("recognizes Japanese and English corrections", () => {
    expect(classifyUtterance("違う、左のボタン")).toBe("correction");
    expect(classifyUtterance("右じゃなくて左")).toBe("correction");
    expect(classifyUtterance("ちょっと待って、Bluetoothの方")).toBe("correction");
    expect(classifyUtterance("No, the left one")).toBe("correction");
  });

  test("recognizes Japanese and English stop requests", () => {
    expect(classifyUtterance("止めて")).toBe("stop_request");
    expect(classifyUtterance("ちょっと待って")).toBe("stop_request");
    expect(classifyUtterance("Stop")).toBe("stop_request");
    expect(classifyUtterance("stop now")).toBe("stop_request");
  });

  test("treats other text as unknown", () => {
    expect(classifyUtterance("こんにちは")).toBe("unknown");
    expect(classifyUtterance("   ")).toBe("unknown");
  });
});

describe("VoiceInterruptionController", () => {
  test("interrupts executing work on speech start and advances the generation", () => {
    const controller = new VoiceInterruptionController();
    controller.start();
    expect(controller.state).toBe("listening");
    controller.instructionConfirmed();
    expect(controller.state).toBe("executing");
    const started = controller.speechStarted();
    expect(started).toEqual({ interrupted: true, generation: 1 });
    expect(controller.state).toBe("interrupted");
  });

  test("interrupts speaking on speech start", () => {
    const controller = new VoiceInterruptionController();
    controller.start();
    controller.responseStarted();
    expect(controller.state).toBe("speaking");
    expect(controller.speechStarted().interrupted).toBe(true);
    expect(controller.state).toBe("interrupted");
  });

  test("speech during listening begins an utterance without interrupting", () => {
    const controller = new VoiceInterruptionController();
    controller.start();
    const started = controller.speechStarted();
    expect(started.interrupted).toBe(false);
    expect(controller.state).toBe("recognizing");
  });

  test("a correction moves to reobserving and rejects stale final results", () => {
    const controller = new VoiceInterruptionController();
    controller.start();
    controller.instructionConfirmed();
    const started = controller.speechStarted();
    expect(
      controller.speechFinal({ text: "違う、左のボタン", generation: started.generation - 1 }),
    ).toEqual({ kind: "ignored_stale", generation: started.generation });
    const outcome = controller.speechFinal({
      text: "違う、左のボタン",
      generation: started.generation,
    });
    expect(outcome).toMatchObject({ kind: "correction", text: "違う、左のボタン" });
    expect(controller.state).toBe("reobserving");
    controller.instructionValidated();
    expect(controller.state).toBe("executing");
  });

  test("stop requests and unknown speech stay paused until the user resumes", () => {
    for (const text of ["止めて", "Stop", "よく分からない"]) {
      const controller = new VoiceInterruptionController();
      controller.start();
      controller.instructionConfirmed();
      const started = controller.speechStarted();
      const outcome = controller.speechFinal({ text, generation: started.generation });
      expect(outcome.kind === "stop_request" || outcome.kind === "unknown").toBe(true);
      expect(controller.state).toBe("paused");
      controller.resume();
      expect(controller.state).toBe("listening");
    }
  });

  test("speech final during listening returns an instruction and stays listening", () => {
    const controller = new VoiceInterruptionController();
    controller.start();
    const started = controller.speechStarted();
    const outcome = controller.speechFinal({
      text: "メモ帳を開いて",
      generation: started.generation,
    });
    expect(outcome).toMatchObject({ kind: "instruction", text: "メモ帳を開いて" });
    expect(controller.state).toBe("listening");
  });

  test("stopping ends the session and ignores further speech events", () => {
    const controller = new VoiceInterruptionController();
    controller.start();
    controller.stop();
    expect(controller.state).toBe("stopped");
    expect(controller.active).toBe(false);
    expect(controller.generation).toBe(1);
    expect(controller.speechStarted()).toEqual({ interrupted: false, generation: 1 });
    expect(controller.speechFinal({ text: "止めて", generation: 1 })).toEqual({
      kind: "ignored_inactive",
      generation: 1,
    });
  });
});
