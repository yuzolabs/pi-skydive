import { describe, expect, test } from "bun:test";
import {
  classifyUtterance,
  isStandaloneStopCommand,
  VoiceInterruptionController,
  VoiceUtteranceGenerations,
} from "./interruption";

describe("utterance classification", () => {
  test("recognizes Japanese and English corrections", () => {
    expect(classifyUtterance("違う、左のボタン")).toBe("correction");
    expect(classifyUtterance("右じゃなくて左")).toBe("correction");
    expect(classifyUtterance("No, the left one")).toBe("correction");
    expect(classifyUtterance("Open Notepad instead of Calculator")).toBe("correction");
  });

  test("stop requests take priority over corrections", () => {
    expect(classifyUtterance("止めて")).toBe("stop_request");
    expect(classifyUtterance("ちょっと待って")).toBe("stop_request");
    expect(classifyUtterance("Stop")).toBe("stop_request");
    expect(classifyUtterance("stop now")).toBe("stop_request");
    expect(classifyUtterance("No, stop!")).toBe("stop_request");
    expect(classifyUtterance("違う、止めて")).toBe("stop_request");
    expect(classifyUtterance("ちょっと待って、Bluetoothの方")).toBe("stop_request");
    expect(classifyUtterance("No")).toBe("stop_request");
    expect(classifyUtterance("違う")).toBe("stop_request");
  });

  test("recognizes standalone stop commands", () => {
    expect(isStandaloneStopCommand("止めて")).toBe(true);
    expect(isStandaloneStopCommand("Stop")).toBe(true);
    expect(isStandaloneStopCommand("キャンセルボタンを探して")).toBe(false);
    expect(isStandaloneStopCommand("Wait for the dialog")).toBe(false);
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

  test("speech final during listening treats general speech as instructions", () => {
    for (const text of [
      "メモ帳を開いて",
      "右の方のボタンを押して",
      "Check that there are no errors",
      "Open Notepad instead of Calculator",
      "キャンセルボタンを探して",
      "Wait for the dialog",
    ]) {
      const controller = new VoiceInterruptionController();
      controller.start();
      const started = controller.speechStarted();
      const outcome = controller.speechFinal({ text, generation: started.generation });
      expect(outcome).toMatchObject({ kind: "instruction", text });
      expect(controller.state).toBe("listening");
    }
  });

  test("standalone stop commands during listening pause and empty results stay listening", () => {
    const stopController = new VoiceInterruptionController();
    stopController.start();
    const stopStarted = stopController.speechStarted();
    const stopOutcome = stopController.speechFinal({
      text: "止めて",
      generation: stopStarted.generation,
    });
    expect(stopOutcome.kind).toBe("stop_request");
    expect(stopController.state).toBe("paused");
    const emptyController = new VoiceInterruptionController();
    emptyController.start();
    const emptyStarted = emptyController.speechStarted();
    const emptyOutcome = emptyController.speechFinal({
      text: "",
      generation: emptyStarted.generation,
    });
    expect(emptyOutcome).toMatchObject({ kind: "instruction", text: "" });
    expect(emptyController.state).toBe("listening");
  });

  test("turn completion and recognition failure recover listening states", () => {
    const executing = new VoiceInterruptionController();
    executing.start();
    executing.instructionConfirmed();
    executing.turnCompleted();
    expect(executing.state).toBe("listening");
    const failed = new VoiceInterruptionController();
    failed.start();
    failed.instructionConfirmed();
    failed.responseFailed();
    expect(failed.state).toBe("listening");
    const recognizing = new VoiceInterruptionController();
    recognizing.start();
    recognizing.speechStarted();
    recognizing.recognitionFailed();
    expect(recognizing.state).toBe("listening");
    const interrupted = new VoiceInterruptionController();
    interrupted.start();
    interrupted.instructionConfirmed();
    interrupted.speechStarted();
    interrupted.recognitionFailed();
    expect(interrupted.state).toBe("paused");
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

describe("VoiceUtteranceGenerations", () => {
  test("maps utterance ids to their speech-start generation once", () => {
    const generations = new VoiceUtteranceGenerations();
    generations.record(1, 4);
    generations.record(2, 7);
    expect(generations.take(1)).toBe(4);
    expect(generations.take(1)).toBeUndefined();
    expect(generations.take(2)).toBe(7);
    generations.record(3, 9);
    generations.clear();
    expect(generations.take(3)).toBeUndefined();
  });
});
