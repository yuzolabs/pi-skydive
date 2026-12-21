import { Type } from "typebox";
import type { DesktopToolRuntime, ShowHudOptions } from "../runtime/skydive";
import { formatObservation, formatWindows, type ToolTextResult, toolFailure } from "./format";
import type { DesktopToolSpec } from "./register";

function parseTargetHwnd(targetId: string): number | undefined {
  if (!targetId.startsWith("window:")) {
    return undefined;
  }
  const hwnd = Number.parseInt(targetId.slice("window:".length), 10);
  return Number.isSafeInteger(hwnd) && hwnd > 0 ? hwnd : undefined;
}

const WindowsParams = Type.Object({});
const ObserveParams = Type.Object({
  hwnd: Type.Optional(Type.Integer({ minimum: 1 })),
  target_id: Type.Optional(Type.String({ minLength: 1 })),
  query: Type.Optional(Type.String()),
});
const ShowHudParams = Type.Object({
  element_id: Type.Optional(Type.String({ minLength: 1 })),
  selector: Type.Optional(Type.String({ minLength: 1 })),
  label: Type.Optional(Type.String()),
});
const ClearHudParams = Type.Object({});

export function createDesktopToolSpecs(runtime: DesktopToolRuntime) {
  const windows: DesktopToolSpec<typeof WindowsParams> = {
    name: "skydive_windows",
    label: "Skydive windows",
    description:
      "List the visible top-level windows on this Windows desktop with target_id, hwnd, pid, title, and bounds. Use a window's target_id or hwnd with skydive_observe.",
    promptSnippet: "skydive_windows: list visible desktop windows for local UI guidance",
    parameters: WindowsParams,
    async run() {
      try {
        const data = await runtime.listWindows();
        return {
          content: [{ type: "text", text: formatWindows(data) }],
          details: { ok: true, windows: data.windows, displays: data.displays },
        };
      } catch (error) {
        return toolFailure("skydive_windows", error);
      }
    },
  };

  const observe: DesktopToolSpec<typeof ObserveParams> = {
    name: "skydive_observe",
    label: "Skydive observe",
    description:
      "Observe one Windows window and list its UI Automation elements (element_id, role, name, value, bounds, actionable). Returns no screenshot and performs no input.",
    promptSnippet: "skydive_observe: read a window's UI Automation elements to guide the user",
    parameters: ObserveParams,
    async run(params) {
      const hwnd =
        params.hwnd ??
        (params.target_id === undefined ? undefined : parseTargetHwnd(params.target_id));
      if (hwnd === undefined) {
        return toolFailure(
          "skydive_observe",
          new Error("provide hwnd or a window target_id from skydive_windows"),
        );
      }
      try {
        const observation = await runtime.observeWindow(
          hwnd,
          params.query === undefined
            ? { includeImage: false }
            : { query: params.query, includeImage: false },
        );
        return {
          content: [{ type: "text", text: formatObservation(observation) }],
          details: {
            ok: true,
            observation_id: observation.observation_id,
            target_id: observation.target_id,
            target_version: observation.target_version,
            uia_source: observation.uia_source,
            window: observation.window,
            elements: observation.elements,
          },
        };
      } catch (error) {
        return toolFailure("skydive_observe", error);
      }
    },
  };

  const showHud: DesktopToolSpec<typeof ShowHudParams> = {
    name: "skydive_show_hud",
    label: "Skydive show HUD",
    description:
      "Draw the non-interactive Skydive HUD (box, arrow, and label) on an element from the current observation. Performs no click or keyboard input.",
    promptSnippet: "skydive_show_hud: point at an observed element with an arrow, box, and label",
    parameters: ShowHudParams,
    async run(params) {
      if (params.element_id === undefined && params.selector === undefined) {
        return toolFailure(
          "skydive_show_hud",
          new Error("provide element_id or selector from skydive_observe"),
        );
      }
      try {
        const options: ShowHudOptions = {};
        if (params.element_id !== undefined) {
          options.elementId = params.element_id;
        }
        if (params.selector !== undefined) {
          options.selector = params.selector;
        }
        if (params.label !== undefined) {
          options.label = params.label;
        }
        await runtime.showHud(options);
        return {
          content: [{ type: "text", text: "Skydive HUD is shown on the target element." }],
          details: { ok: true, shown: true },
        };
      } catch (error) {
        return toolFailure("skydive_show_hud", error);
      }
    },
  };

  const clearHud: DesktopToolSpec<typeof ClearHudParams> = {
    name: "skydive_clear_hud",
    label: "Skydive clear HUD",
    description: "Remove the Skydive HUD from the desktop.",
    promptSnippet: "skydive_clear_hud: remove the Skydive HUD",
    parameters: ClearHudParams,
    async run() {
      try {
        await runtime.clearHud();
        return {
          content: [{ type: "text", text: "Skydive HUD cleared." }],
          details: { ok: true, cleared: true },
        };
      } catch (error) {
        return toolFailure("skydive_clear_hud", error);
      }
    },
  };

  return { windows, observe, showHud, clearHud };
}
