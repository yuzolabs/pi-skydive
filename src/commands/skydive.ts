import type { SkydiveRuntime } from "../runtime/skydive";
import {
  reportApproveSend,
  reportDoctor,
  reportGuide,
  reportHide,
  reportMode,
  reportObserve,
  reportSettings,
  reportShow,
  reportVoice,
  reportWindows,
} from "./report";

export async function handleSkydiveCommand(args: string, runtime: SkydiveRuntime): Promise<void> {
  const parts = args
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  const [subcommand, ...rest] = parts;
  switch (subcommand) {
    case "start":
      await runtime.start();
      return;
    case "stop":
      await runtime.stop();
      return;
    case "ping":
      await runtime.ping();
      return;
    case "doctor":
      await reportDoctor(runtime);
      return;
    case "windows":
      await reportWindows(runtime);
      return;
    case "observe":
      await reportObserve(runtime, rest);
      return;
    case "show":
      await reportShow(runtime, rest);
      return;
    case "hide":
      await reportHide(runtime);
      return;
    case "guide":
      await reportGuide(runtime, rest);
      return;
    case "mode":
      await reportMode(runtime, rest);
      return;
    case "send":
      await reportApproveSend(runtime);
      return;
    case "settings":
      reportSettings(runtime);
      return;
    case "voice":
      await reportVoice(runtime, rest);
      return;
    default:
      reportSettings(runtime);
      return;
  }
}
