import type { OperationKind, OperationRequest, TargetDescriptor } from "../approval/types";
import type { ObservationData } from "../ipc/protocol";
import type { DesktopAction } from "./types";

export interface DesktopOperationOptions {
  readonly draft?: boolean;
  readonly guidanceOnly?: boolean;
}

function windowTarget(targetId: string): TargetDescriptor {
  return { kind: "window", targetId, openedByTask: false };
}

function classifyElement(observation: ObservationData, elementId: string): OperationKind {
  const element = observation.elements.find((entry) => entry.element_id === elementId);
  if (element === undefined) {
    return "unknown";
  }
  const haystack = `${element.name} ${element.role} ${element.automation_id ?? ""}`.toLowerCase();
  if (/(delete|remove|clear|trash|削除|消去|ゴミ箱)/.test(haystack)) {
    return "delete";
  }
  if (/(buy|purchase|order|pay|checkout|購入|注文|支払)/.test(haystack)) {
    return "purchase";
  }
  if (/(send|submit|post|publish|confirm|save|送信|投稿|確定|保存)/.test(haystack)) {
    return "send";
  }
  const role = element.role.toLowerCase();
  if (role === "button" || role === "link" || role === "menuitem" || role === "splitbutton") {
    return "unknown";
  }
  return "normal";
}

function classifyKeys(keys: readonly string[]): OperationKind {
  const normalized = keys.map((key) => key.trim().toUpperCase());
  const has = (name: string): boolean => normalized.includes(name);
  if (has("DELETE") || has("DEL")) {
    return "delete";
  }
  if (has("ENTER") || has("RETURN")) {
    return "send";
  }
  if (has("CTRL") || has("CONTROL") || has("ALT")) {
    return "unknown";
  }
  return "normal";
}

export function desktopOperationRequest(
  action: DesktopAction,
  observation: ObservationData,
  options: DesktopOperationOptions = {},
): OperationRequest {
  const elementId = "elementId" in action ? action.elementId : undefined;
  let kind: OperationKind = "normal";
  switch (action.kind) {
    case "click":
    case "drag":
      kind = elementId === undefined ? "unknown" : classifyElement(observation, elementId);
      break;
    case "key":
      kind = classifyKeys(action.keys);
      break;
    case "text":
      kind = /[\r\n]/.test(action.text) ? "send" : "normal";
      break;
    case "mouse_move":
    case "scroll":
    case "window_focus":
    case "window_move":
    case "window_resize":
      kind = "normal";
      break;
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
  return {
    kind,
    target: windowTarget(observation.target_id),
    origin: "user",
    withinRequestScope: true,
    draft: options.draft === true,
    guidanceOnly: options.guidanceOnly === true,
    observationId: observation.observation_id,
    ...(elementId === undefined ? {} : { elementId }),
  };
}
