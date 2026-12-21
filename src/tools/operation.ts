import { type Static, Type } from "typebox";
import type { DesktopAction } from "../desktop/types";
import type {
  BrowserActInput,
  BrowserObserveInput,
  BrowserObserveResult,
  BrowserTabsInput,
  SkydiveToolRuntime,
} from "../runtime/skydive";
import {
  formatBrowserObserve,
  formatTabLine,
  formatTabs,
  type ToolTextResult,
  toolFailure,
} from "./format";
import type { DesktopToolSpec } from "./register";

const MouseButtonSchema = Type.Union([
  Type.Literal("left"),
  Type.Literal("right"),
  Type.Literal("middle"),
]);
const ClickCountSchema = Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]);
const ScrollDirectionSchema = Type.Union([Type.Literal("vertical"), Type.Literal("horizontal")]);

const ActAuthFields = {
  draft: Type.Optional(Type.Boolean()),
  guidance_only: Type.Optional(Type.Boolean()),
};

const ActParams = Type.Union([
  Type.Object({
    action: Type.Literal("mouse_move"),
    x: Type.Integer(),
    y: Type.Integer(),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("mouse_move"),
    element_id: Type.String({ minLength: 1 }),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("click"),
    x: Type.Integer(),
    y: Type.Integer(),
    button: Type.Optional(MouseButtonSchema),
    count: Type.Optional(ClickCountSchema),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("click"),
    element_id: Type.String({ minLength: 1 }),
    button: Type.Optional(MouseButtonSchema),
    count: Type.Optional(ClickCountSchema),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("element_click"),
    element_id: Type.String({ minLength: 1 }),
    button: Type.Optional(MouseButtonSchema),
    count: Type.Optional(ClickCountSchema),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("drag"),
    from_x: Type.Integer(),
    from_y: Type.Integer(),
    to_x: Type.Integer(),
    to_y: Type.Integer(),
    button: Type.Optional(MouseButtonSchema),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("scroll"),
    x: Type.Integer(),
    y: Type.Integer(),
    direction: Type.Optional(ScrollDirectionSchema),
    amount: Type.Integer(),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("scroll"),
    element_id: Type.String({ minLength: 1 }),
    direction: Type.Optional(ScrollDirectionSchema),
    amount: Type.Integer(),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("scroll"),
    direction: Type.Optional(ScrollDirectionSchema),
    amount: Type.Integer(),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("text"),
    text: Type.String({ minLength: 1 }),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("key"),
    keys: Type.Array(Type.String({ minLength: 1 })),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("window_focus"),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("window_move"),
    x: Type.Integer(),
    y: Type.Integer(),
    ...ActAuthFields,
  }),
  Type.Object({
    action: Type.Literal("window_resize"),
    width: Type.Integer({ minimum: 1 }),
    height: Type.Integer({ minimum: 1 }),
    ...ActAuthFields,
  }),
]);

const BrowserTabsParams = Type.Object({
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("open"),
    Type.Literal("close"),
    Type.Literal("activate"),
  ]),
  url: Type.Optional(Type.String({ minLength: 1 })),
  tab_id: Type.Optional(Type.String({ minLength: 1 })),
});

const BrowserObserveParams = Type.Object({
  action: Type.Union([
    Type.Literal("snapshot"),
    Type.Literal("list_fields"),
    Type.Literal("list_downloads"),
  ]),
  tab_id: Type.Optional(Type.String({ minLength: 1 })),
});

const BrowserAuthFields = {
  draft: Type.Optional(Type.Boolean()),
  guidance_only: Type.Optional(Type.Boolean()),
  important: Type.Optional(Type.Boolean()),
};

const BrowserActParams = Type.Union([
  Type.Object({
    action: Type.Literal("navigate"),
    tab_id: Type.String({ minLength: 1 }),
    url: Type.String({ minLength: 1 }),
    ...BrowserAuthFields,
  }),
  Type.Object({
    action: Type.Literal("click"),
    tab_id: Type.String({ minLength: 1 }),
    node_id: Type.String({ minLength: 1 }),
    scene_revision: Type.Integer({ minimum: 0 }),
    button: Type.Optional(MouseButtonSchema),
    count: Type.Optional(ClickCountSchema),
    ...BrowserAuthFields,
  }),
  Type.Object({
    action: Type.Literal("fill"),
    tab_id: Type.String({ minLength: 1 }),
    field_id: Type.String({ minLength: 1 }),
    value: Type.String(),
    scene_revision: Type.Integer({ minimum: 0 }),
    ...BrowserAuthFields,
  }),
  Type.Object({
    action: Type.Literal("check"),
    tab_id: Type.String({ minLength: 1 }),
    field_id: Type.String({ minLength: 1 }),
    checked: Type.Boolean(),
    scene_revision: Type.Integer({ minimum: 0 }),
    ...BrowserAuthFields,
  }),
  Type.Object({
    action: Type.Literal("select"),
    tab_id: Type.String({ minLength: 1 }),
    field_id: Type.String({ minLength: 1 }),
    value: Type.String(),
    scene_revision: Type.Integer({ minimum: 0 }),
    ...BrowserAuthFields,
  }),
  Type.Object({
    action: Type.Literal("upload"),
    tab_id: Type.String({ minLength: 1 }),
    field_id: Type.String({ minLength: 1 }),
    file_path: Type.String({ minLength: 1 }),
    scene_revision: Type.Integer({ minimum: 0 }),
    ...BrowserAuthFields,
  }),
  Type.Object({
    action: Type.Literal("cancel_download"),
    download_id: Type.String({ minLength: 1 }),
    ...BrowserAuthFields,
  }),
]);

const StopParams = Type.Object({});

function requiredString(value: string | undefined, name: string): string {
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function desktopActionFromParams(params: Static<typeof ActParams>): DesktopAction {
  switch (params.action) {
    case "mouse_move":
      if ("element_id" in params) {
        return { kind: "mouse_move", elementId: params.element_id };
      }
      return { kind: "mouse_move", x: params.x, y: params.y };
    case "click":
      if ("element_id" in params) {
        return {
          kind: "click",
          elementId: params.element_id,
          ...(params.button === undefined ? {} : { button: params.button }),
          ...(params.count === undefined ? {} : { count: params.count }),
        };
      }
      return {
        kind: "click",
        x: params.x,
        y: params.y,
        ...(params.button === undefined ? {} : { button: params.button }),
        ...(params.count === undefined ? {} : { count: params.count }),
      };
    case "element_click":
      return {
        kind: "click",
        elementId: params.element_id,
        ...(params.button === undefined ? {} : { button: params.button }),
        ...(params.count === undefined ? {} : { count: params.count }),
      };
    case "drag":
      return {
        kind: "drag",
        fromX: params.from_x,
        fromY: params.from_y,
        toX: params.to_x,
        toY: params.to_y,
        ...(params.button === undefined ? {} : { button: params.button }),
      };
    case "scroll": {
      const common = {
        direction: params.direction ?? "vertical",
        amount: params.amount,
      };
      if ("x" in params) {
        return { kind: "scroll", x: params.x, y: params.y, ...common };
      }
      if ("element_id" in params) {
        return { kind: "scroll", elementId: params.element_id, ...common };
      }
      return { kind: "scroll", ...common };
    }
    case "text":
      return { kind: "text", text: params.text };
    case "key":
      return { kind: "key", keys: params.keys };
    case "window_focus":
      return { kind: "window_focus" };
    case "window_move":
      return { kind: "window_move", x: params.x, y: params.y };
    case "window_resize":
      return { kind: "window_resize", width: params.width, height: params.height };
  }
}

function browserTabsInputFromParams(params: Static<typeof BrowserTabsParams>): BrowserTabsInput {
  switch (params.action) {
    case "list":
      return { action: "list" };
    case "open":
      return { action: "open", url: requiredString(params.url, "url") };
    case "close":
      return { action: "close", tabId: requiredString(params.tab_id, "tab_id") };
    case "activate":
      return { action: "activate", tabId: requiredString(params.tab_id, "tab_id") };
  }
}

function browserObserveInputFromParams(
  params: Static<typeof BrowserObserveParams>,
): BrowserObserveInput {
  switch (params.action) {
    case "snapshot":
      return { action: "snapshot", tabId: requiredString(params.tab_id, "tab_id") };
    case "list_fields":
      return { action: "list_fields", tabId: requiredString(params.tab_id, "tab_id") };
    case "list_downloads":
      return { action: "list_downloads" };
  }
}

function browserActInputFromParams(params: Static<typeof BrowserActParams>): BrowserActInput {
  const draftGuidance = {
    ...(params.draft === true ? { draft: true } : {}),
    ...(params.guidance_only === true ? { guidanceOnly: true } : {}),
  };
  const important = params.important === true ? { important: true } : {};
  switch (params.action) {
    case "navigate":
      return {
        action: "navigate",
        tabId: params.tab_id,
        url: params.url,
        ...draftGuidance,
        ...important,
      };
    case "click":
      return {
        action: "click",
        tabId: params.tab_id,
        nodeId: params.node_id,
        sceneRevision: params.scene_revision,
        ...(params.button === undefined ? {} : { button: params.button }),
        ...(params.count === undefined ? {} : { count: params.count }),
        ...draftGuidance,
        ...important,
      };
    case "fill":
      return {
        action: "fill",
        tabId: params.tab_id,
        fieldId: params.field_id,
        value: params.value,
        sceneRevision: params.scene_revision,
        ...draftGuidance,
        ...important,
      };
    case "check":
      return {
        action: "check",
        tabId: params.tab_id,
        fieldId: params.field_id,
        checked: params.checked,
        sceneRevision: params.scene_revision,
        ...draftGuidance,
        ...important,
      };
    case "select":
      return {
        action: "select",
        tabId: params.tab_id,
        fieldId: params.field_id,
        value: params.value,
        sceneRevision: params.scene_revision,
        ...draftGuidance,
        ...important,
      };
    case "upload":
      return {
        action: "upload",
        tabId: params.tab_id,
        fieldId: params.field_id,
        filePath: params.file_path,
        sceneRevision: params.scene_revision,
        ...draftGuidance,
        important: true,
      };
    case "cancel_download":
      return {
        action: "cancel_download",
        downloadId: params.download_id,
        ...draftGuidance,
        ...important,
      };
  }
}

export function createOperationToolSpecs(runtime: SkydiveToolRuntime) {
  const act: DesktopToolSpec<typeof ActParams> = {
    name: "skydive_act",
    label: "Skydive act",
    description:
      "Perform a desktop input action on the current observed window: mouse_move, click, element_click, drag, scroll, text, key, window_focus, window_move, or window_resize. Operations pass the shared approval and stop gate before input; important actions may require user approval.",
    promptSnippet:
      "skydive_act: move, click, drag, scroll, type, press keys, or manipulate the observed window",
    parameters: ActParams,
    async run(params) {
      try {
        const action = desktopActionFromParams(params);
        const options = {
          ...(params.draft === true ? { draft: true } : {}),
          ...(params.guidance_only === true ? { guidanceOnly: true } : {}),
        };
        if (Object.keys(options).length > 0) {
          await runtime.act(action, options);
        } else {
          await runtime.act(action);
        }
        return {
          content: [{ type: "text", text: `Skydive desktop action ${action.kind} completed.` }],
          details: { ok: true, action: action.kind },
        };
      } catch (error) {
        return toolFailure("skydive_act", error);
      }
    },
  };

  const browserTabs: DesktopToolSpec<typeof BrowserTabsParams> = {
    name: "skydive_browser_tabs",
    label: "Skydive browser tabs",
    description:
      "Manage tabs in the dedicated Skydive browser: list tabs, open a tab (local targets by default; external sites require user approval), close a tab, or activate a tab.",
    promptSnippet: "skydive_browser_tabs: list, open, close, or activate dedicated browser tabs",
    parameters: BrowserTabsParams,
    async run(params) {
      try {
        const input = browserTabsInputFromParams(params);
        const result = await runtime.browserTabs(input);
        if (result.tabs !== undefined) {
          return {
            content: [{ type: "text", text: formatTabs(result.tabs) }],
            details: { ok: true, tabs: result.tabs },
          };
        }
        if (result.tab !== undefined) {
          return {
            content: [{ type: "text", text: formatTabLine(result.tab) }],
            details: { ok: true, tab: result.tab },
          };
        }
        return {
          content: [{ type: "text", text: `Skydive browser tab ${input.action} completed.` }],
          details: { ok: true, action: input.action },
        };
      } catch (error) {
        return toolFailure("skydive_browser_tabs", error);
      }
    },
  };

  const browserObserve: DesktopToolSpec<typeof BrowserObserveParams> = {
    name: "skydive_browser_observe",
    label: "Skydive browser observe",
    description:
      "Read the dedicated browser page structure: snapshot the DOM and accessibility tree with a scene_revision, list form fields, or list downloads. Sending page content to the model requires send permission for the current destination.",
    promptSnippet: "skydive_browser_observe: inspect a browser tab DOM, form fields, or downloads",
    parameters: BrowserObserveParams,
    async run(params) {
      try {
        const input = browserObserveInputFromParams(params);
        const result = await runtime.browserObserve(input);
        return {
          content: [{ type: "text", text: formatBrowserObserve(result) }],
          details: { ok: true, result },
        };
      } catch (error) {
        return toolFailure("skydive_browser_observe", error);
      }
    },
  };

  const browserAct: DesktopToolSpec<typeof BrowserActParams> = {
    name: "skydive_browser_act",
    label: "Skydive browser act",
    description:
      "Act on a dedicated browser tab: navigate, click a DOM node by node_id and scene_revision, fill a field, check a checkbox, select an option, upload a file, or cancel a download. External navigation and important actions require approval; stale DOM references are rejected.",
    promptSnippet:
      "skydive_browser_act: navigate, click, fill, check, select, upload, or cancel downloads",
    parameters: BrowserActParams,
    async run(params) {
      try {
        const input = browserActInputFromParams(params);
        await runtime.browserAct(input);
        return {
          content: [{ type: "text", text: `Skydive browser action ${input.action} completed.` }],
          details: { ok: true, action: input.action },
        };
      } catch (error) {
        return toolFailure("skydive_browser_act", error);
      }
    },
  };

  const stop: DesktopToolSpec<typeof StopParams> = {
    name: "skydive_stop",
    label: "Skydive stop",
    description:
      "Immediately stop all Skydive desktop and browser operations, discard queued operations, release pressed keys and mouse buttons, and return to final approval mode. Use this emergency stop when automation must halt.",
    promptSnippet: "skydive_stop: emergency stop all desktop and browser operations",
    parameters: StopParams,
    async run() {
      try {
        await runtime.stopOperations();
        return {
          content: [{ type: "text", text: "Skydive operations stopped." }],
          details: { ok: true, stopped: true },
        };
      } catch (error) {
        return toolFailure("skydive_stop", error);
      }
    },
  };

  return { act, browserTabs, browserObserve, browserAct, stop };
}
