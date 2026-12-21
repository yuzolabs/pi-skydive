import type { SkydiveRuntime } from "../runtime/skydive";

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
      await runtime.doctor();
      return;
    case "windows":
      await runtime.reportWindows();
      return;
    case "observe":
      await runtime.reportObserve(rest);
      return;
    case "show":
      await runtime.reportShow(rest);
      return;
    case "hide":
      await runtime.reportHide();
      return;
    case "guide":
      await runtime.reportGuide(rest);
      return;
    case "mode":
      await runtime.reportMode(rest);
      return;
    case "send":
      await runtime.reportApproveSend();
      return;
    case "settings":
      runtime.settings();
      return;
    default:
      runtime.settings();
      return;
  }
}
