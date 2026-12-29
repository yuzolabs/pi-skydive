import { promptModeChange, promptModeSelect, promptSendPermission } from "../approval/prompt";
import { errorMessage } from "../runtime/errors";
import { resolveNativeBinaryInfo } from "../runtime/native-process";
import type { ShowHudOptions, SkydiveRuntime, SkydiveStatus } from "../runtime/skydive";
import { formatElementLine, formatObservation, formatWindows } from "../tools/format";

export async function reportDoctor(runtime: SkydiveRuntime): Promise<SkydiveStatus> {
  const status = runtime.status();
  const binary = resolveNativeBinaryInfo();
  runtime.notifyUser({
    message: [
      `Skydive doctor`,
      `state=${status.state}`,
      `session=${status.sessionId ?? "none"}`,
      `native=${status.nativeVersion ?? "not connected"}`,
      `binary=${binary.path}`,
      `binary_source=${binary.source}`,
      `binary_verified=${binary.verified}`,
      `interrupt_generation=${status.interruptGeneration}`,
      `last_stop=${status.lastStop ?? "none"}`,
      `approval_mode=${status.approvalMode}`,
      `voice_state=${status.voiceState}`,
      `voice_generation=${status.voiceGeneration}`,
      `protocol_errors=${status.protocolErrors.length}`,
    ].join(" "),
    level: "info",
  });
  return status;
}

export function reportSettings(runtime: SkydiveRuntime): void {
  const snapshot = runtime.approvals.snapshot();
  const mode = snapshot.mode === "final" ? "final_approval" : "full_operation";
  const sendPermission =
    snapshot.sendPermission === null
      ? "none"
      : `${snapshot.sendPermission.destination.providerId}/${snapshot.sendPermission.destination.modelId}`;
  const destination =
    runtime.sendDestination === null
      ? "none"
      : `${runtime.sendDestination.providerId}/${runtime.sendDestination.modelId}`;
  runtime.notifyUser({
    message: `Skydive settings: approval_mode=${mode} voice=off send_permission=${sendPermission} destination=${destination}`,
    level: "info",
  });
}

export async function reportWindows(runtime: SkydiveRuntime): Promise<void> {
  try {
    const data = await runtime.listWindows();
    runtime.notifyUser({
      message: `Skydive windows (${data.windows.length}):\n${formatWindows(data)}`,
      level: "info",
    });
  } catch (error) {
    runtime.notifyUser({
      message: `Skydive windows failed: ${errorMessage(error)}`,
      level: "error",
    });
  }
}

export async function reportObserve(
  runtime: SkydiveRuntime,
  args: readonly string[],
): Promise<void> {
  const hwnd = Number.parseInt(args[0] ?? "", 10);
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) {
    runtime.notifyUser({
      message: "usage: /skydive observe <hwnd> [query] [--image]",
      level: "warning",
    });
    return;
  }
  const includeImage = args.includes("--image");
  const query = args
    .slice(1)
    .filter((token) => token !== "--image")
    .join(" ")
    .trim();
  try {
    const observation = await runtime.observeWindow(
      hwnd,
      query.length > 0 ? { query, includeImage } : { includeImage },
    );
    const image = observation.image;
    const imageLine =
      image === undefined
        ? " image=none"
        : ` image=${image.width}x${image.height} ${image.format} bytes=${image.byte_length}`;
    runtime.notifyUser({
      message: `Skydive observe:\n${formatObservation(observation)}\n${imageLine}`,
      level: "info",
    });
  } catch (error) {
    runtime.notifyUser({
      message: `Skydive observe failed: ${errorMessage(error)}`,
      level: "error",
    });
  }
}

export async function reportShow(runtime: SkydiveRuntime, args: readonly string[]): Promise<void> {
  const selector = args[0];
  if (selector === undefined || selector.length === 0) {
    runtime.notifyUser({
      message: "usage: /skydive show <element_id|selector> [label]",
      level: "warning",
    });
    return;
  }
  const label = args.slice(1).join(" ").trim();
  try {
    const options: ShowHudOptions = { selector };
    if (label.length > 0) {
      options.label = label;
    }
    await runtime.showHud(options);
    runtime.notifyUser({ message: `Skydive HUD shown for ${selector}`, level: "info" });
  } catch (error) {
    runtime.notifyUser({
      message: `Skydive show failed: ${errorMessage(error)}`,
      level: "error",
    });
  }
}

export async function reportHide(runtime: SkydiveRuntime): Promise<void> {
  try {
    await runtime.clearHud();
    runtime.notifyUser({ message: "Skydive HUD cleared", level: "info" });
  } catch (error) {
    runtime.notifyUser({
      message: `Skydive hide failed: ${errorMessage(error)}`,
      level: "error",
    });
  }
}

export async function reportGuide(runtime: SkydiveRuntime, args: readonly string[]): Promise<void> {
  const hwnd = Number.parseInt(args[0] ?? "", 10);
  const query = args.slice(1).join(" ").trim();
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0 || query.length === 0) {
    runtime.notifyUser({ message: "usage: /skydive guide <hwnd> <query>", level: "warning" });
    return;
  }
  try {
    const observation = await runtime.observeWindow(hwnd, { query });
    const element = observation.elements[0];
    if (element === undefined) {
      runtime.notifyUser({
        message: `Skydive guide found no element matching "${query}" in "${observation.window.title}"`,
        level: "warning",
      });
      return;
    }
    await runtime.showHud({ elementId: element.element_id });
    runtime.notifyUser({
      message: `Skydive guide: ${formatElementLine(element)}`,
      level: "info",
    });
  } catch (error) {
    runtime.notifyUser({
      message: `Skydive guide failed: ${errorMessage(error)}`,
      level: "error",
    });
  }
}

export async function reportMode(runtime: SkydiveRuntime, args: readonly string[]): Promise<void> {
  const prompt = runtime.approvalUi;
  if (prompt === null) {
    runtime.notifyUser({ message: "Skydive approval UI is not available", level: "warning" });
    return;
  }
  const requested = args[0];
  const outcome =
    requested === "final" || requested === "full"
      ? await promptModeChange(prompt, runtime.approvals, requested)
      : await promptModeSelect(prompt, runtime.approvals);
  if (outcome.kind === "granted") {
    runtime.notifyUser({
      message: `Skydive approval mode: ${runtime.approvals.currentMode}`,
      level: "info",
    });
  } else {
    runtime.notifyUser({
      message: `Skydive approval mode change rejected: ${outcome.reason}`,
      level: "warning",
    });
  }
}

export async function reportApproveSend(runtime: SkydiveRuntime): Promise<void> {
  const prompt = runtime.approvalUi;
  if (prompt === null) {
    runtime.notifyUser({ message: "Skydive approval UI is not available", level: "warning" });
    return;
  }
  const destination = runtime.sendDestination;
  if (destination === null) {
    runtime.notifyUser({ message: "Skydive send destination is not available", level: "warning" });
    return;
  }
  const observation = runtime.currentObservation;
  if (observation === null) {
    runtime.notifyUser({ message: "Skydive has no current observation", level: "warning" });
    return;
  }
  const target = {
    kind: "window" as const,
    targetId: observation.target_id,
    openedByTask: false,
  };
  const outcome = await promptSendPermission(prompt, runtime.approvals, {
    destination,
    target,
  });
  if (outcome.kind === "granted") {
    runtime.notifyUser({
      message: `Skydive send permission granted for ${target.targetId} to ${destination.providerId}/${destination.modelId}`,
      level: "info",
    });
  } else {
    runtime.notifyUser({
      message: `Skydive send permission rejected: ${outcome.reason}`,
      level: "warning",
    });
  }
}
