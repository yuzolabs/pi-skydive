import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { ApprovalController } from "../approval/controller";
import type { TargetDescriptor } from "../approval/types";
import { type BrowserDriver, BrowserSession } from "../browser/session";
import type {
  BrowserProfile,
  DownloadRecord,
  ElementClickRequest,
  FileUploadRequest,
  FormCheckRequest,
  FormField,
  FormFillRequest,
  FormSelectRequest,
  PageSnapshot,
  TabInfo,
} from "../browser/types";
import type { DesktopInputTransport } from "../desktop/input";
import { desktopOperationRequest } from "../desktop/operation";
import type { DesktopAction } from "../desktop/types";
import type { ObservationData } from "../ipc/protocol";
import type { StopController } from "../operation/stop";
import {
  type BrowserActInput,
  type BrowserObserveInput,
  type BrowserTabsInput,
  type DesktopToolRuntime,
  SkydiveRuntime,
  type SkydiveToolRuntime,
} from "../runtime/skydive";
import { createDesktopToolSpecs } from "../tools/desktop";
import { createOperationToolSpecs } from "../tools/operation";
import { type DesktopToolRegistrar, registerDesktopTools } from "../tools/register";
import { reportSettings } from "./report";

const windowInfo = {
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
};

const observation: ObservationData = {
  observation_id: "obs-1",
  target_id: "window:10",
  target_version: 1,
  captured_at_ms: 1700000000000,
  uia_source: "cua-driver",
  window: windowInfo,
  elements: [
    {
      element_id: "s00000001:2",
      role: "button",
      name: "保存",
      bounds: { x: 10, y: 10, width: 80, height: 30 },
      enabled: true,
      actionable: true,
    },
  ],
  image: { width: 400, height: 300, format: "bmp", byte_length: 480000, data_base64: "Qk0=" },
};

interface StubRuntime {
  runtime: SkydiveToolRuntime;
  calls: Array<{ method: string; args: unknown[] }>;
}

function createStubRuntime(): StubRuntime {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const runtime: SkydiveToolRuntime = {
    async listWindows() {
      calls.push({ method: "listWindows", args: [] });
      return { windows: [windowInfo], displays: [] };
    },
    async observeWindow(hwnd, options) {
      calls.push({ method: "observeWindow", args: [hwnd, options] });
      return observation;
    },
    async showHud(options) {
      calls.push({ method: "showHud", args: [options] });
    },
    async clearHud() {
      calls.push({ method: "clearHud", args: [] });
    },
    async act(action: DesktopAction) {
      calls.push({ method: "act", args: [action] });
    },
    async browserTabs(input: BrowserTabsInput) {
      calls.push({ method: "browserTabs", args: [input] });
      if (input.action === "open") {
        return {
          tab: {
            tabId: "tab-1",
            url: input.url,
            title: "Opened",
            openedByTask: true,
          },
        };
      }
      return { tabs: [] };
    },
    async browserObserve(input: BrowserObserveInput) {
      calls.push({ method: "browserObserve", args: [input] });
      return { kind: "list_downloads", downloads: [] };
    },
    async browserAct(input: BrowserActInput) {
      calls.push({ method: "browserAct", args: [input] });
    },
    async stopOperations() {
      calls.push({ method: "stopOperations", args: [] });
    },
  };
  return { runtime, calls };
}

class FakeBrowserDriver implements BrowserDriver {
  readonly calls: string[] = [];
  readonly navigated: Array<{ tabId: string; url: string }> = [];
  tabs: TabInfo[] = [];

  async launch(_profile: BrowserProfile): Promise<void> {}
  async close(): Promise<void> {}
  async setNavigationGuard(_guard: (url: string) => boolean): Promise<void> {}
  async listTabs(): Promise<TabInfo[]> {
    return this.tabs;
  }
  async openTab(url: string, options: { readonly openedByTask: boolean }): Promise<TabInfo> {
    const tab: TabInfo = {
      tabId: `tab-${this.tabs.length + 1}`,
      url,
      title: "Opened",
      openedByTask: options.openedByTask,
    };
    this.tabs.push(tab);
    return tab;
  }
  async closeTab(tabId: string): Promise<void> {
    this.tabs = this.tabs.filter((tab) => tab.tabId !== tabId);
  }
  async activateTab(_tabId: string): Promise<void> {}
  async navigate(tabId: string, url: string): Promise<void> {
    this.calls.push(`navigate:${url}`);
    this.navigated.push({ tabId, url });
    this.tabs = this.tabs.map((tab) => (tab.tabId === tabId ? { ...tab, url } : tab));
  }
  async snapshot(tabId: string): Promise<PageSnapshot> {
    return {
      tabId,
      url: "http://localhost:3000/",
      title: "Local",
      sceneRevision: 1,
      dom: { nodeId: "dom-0", tagName: "body", attributes: {}, children: [] },
      accessibility: { nodeId: "a11y-0", role: "WebArea", name: "Local", children: [] },
    };
  }
  async listFields(_tabId: string): Promise<FormField[]> {
    return [];
  }
  async fillField(_request: FormFillRequest): Promise<void> {}
  async uploadFile(_request: FileUploadRequest): Promise<void> {}
  async setChecked(_request: FormCheckRequest): Promise<void> {}
  async selectOption(_request: FormSelectRequest): Promise<void> {}
  async clickElement(_request: ElementClickRequest): Promise<void> {}
  async listDownloads(): Promise<DownloadRecord[]> {
    return [];
  }
  async cancelDownload(_downloadId: string): Promise<void> {}
}

function createRuntimeWithBrowser() {
  const driver = new FakeBrowserDriver();
  const stops: string[] = [];
  const transport: DesktopInputTransport = {
    async execute() {},
    async emergencyStop(reason) {
      stops.push(reason);
    },
    async interrupt() {
      return undefined;
    },
    async resume() {},
  };
  let runtimeRef: SkydiveRuntime | null = null;
  let factoryCalls = 0;
  const runtime = new SkydiveRuntime(() => {}, {
    desktopTransport: transport,
    browserFactory: () => {
      factoryCalls += 1;
      const stop = (runtimeRef as unknown as { stopController: StopController }).stopController;
      return new BrowserSession({
        driver,
        profileBaseDir: join(tmpdir(), "skydive-test-browser"),
        profileId: "test",
        inputEnabled: true,
        stop,
        authorizer: async () => ({ kind: "allow" }),
      });
    },
  });
  runtimeRef = runtime;
  return { runtime, driver, stops, getFactoryCalls: () => factoryCalls };
}

function requestTargetApproval(
  runtime: SkydiveRuntime,
  target: TargetDescriptor,
): Promise<boolean> {
  return (
    runtime as unknown as { requestTargetApproval(target: TargetDescriptor): Promise<boolean> }
  ).requestTargetApproval(target);
}

describe("desktop tool specs", () => {
  test("observes a window by hwnd without requesting an image", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createDesktopToolSpecs(runtime);
    const result = await specs.observe.run({ hwnd: 10, query: "保存" });
    expect(calls[0]).toEqual({
      method: "observeWindow",
      args: [10, { query: "保存", includeImage: false }],
    });
    expect(result.isError).toBeUndefined();
    expect(result.details.ok).toBe(true);
    expect("image" in result.details).toBe(false);
    expect(result.content[0]?.text).toContain("保存");
  });

  test("resolves a window target_id to its hwnd", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createDesktopToolSpecs(runtime);
    const result = await specs.observe.run({ target_id: "window:10" });
    expect(calls[0]).toEqual({
      method: "observeWindow",
      args: [10, { includeImage: false }],
    });
    expect(result.isError).toBeUndefined();
  });

  test("reports an error when observe has no window identifier", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createDesktopToolSpecs(runtime);
    const result = await specs.observe.run({});
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("shows the HUD for an element and rejects an empty request", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createDesktopToolSpecs(runtime);
    const shown = await specs.showHud.run({ element_id: "s00000001:2", label: "ここです" });
    expect(shown.isError).toBeUndefined();
    expect(calls[0]).toEqual({
      method: "showHud",
      args: [{ elementId: "s00000001:2", label: "ここです" }],
    });
    const missing = await specs.showHud.run({});
    expect(missing.isError).toBe(true);
  });

  test("lists windows and clears the HUD through the runtime", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createDesktopToolSpecs(runtime);
    const listed = await specs.windows.run({});
    expect(listed.content[0]?.text).toContain("window:10");
    const cleared = await specs.clearHud.run({});
    expect(cleared.isError).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["listWindows", "clearHud"]);
  });

  test("registers all skydive tools with sequential execution", () => {
    const { runtime } = createStubRuntime();
    const registered: Array<{
      name: string;
      executionMode: string | undefined;
      defaultActive: boolean | undefined;
    }> = [];
    const registrar: DesktopToolRegistrar = {
      registerTool(tool) {
        registered.push({
          name: tool.name,
          executionMode: tool.executionMode,
          defaultActive: tool.defaultActive,
        });
      },
    };
    registerDesktopTools(registrar, runtime);
    expect(registered.map((entry) => entry.name)).toEqual([
      "skydive_windows",
      "skydive_observe",
      "skydive_show_hud",
      "skydive_clear_hud",
      "skydive_act",
      "skydive_browser_tabs",
      "skydive_browser_observe",
      "skydive_browser_act",
      "skydive_stop",
    ]);
    expect(registered.every((entry) => entry.executionMode === "sequential")).toBe(true);
    expect(registered.every((entry) => entry.defaultActive === false)).toBe(true);
  });
});

describe("SkydiveRuntime approval wiring", () => {
  test("reports the approval mode and destination in settings", () => {
    const messages: string[] = [];
    const runtime = new SkydiveRuntime((notification) => messages.push(notification.message));
    runtime.setDestination({ providerId: "openai", modelId: "gpt-test" });
    reportSettings(runtime);
    const message = messages.at(-1) ?? "";
    expect(message).toContain("approval_mode=final_approval");
    expect(message).toContain("send_permission=none");
    expect(message).toContain("destination=openai/gpt-test");
  });

  test("begins an approval session on session start before the helper runs", async () => {
    const runtime = new SkydiveRuntime();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    expect(runtime.approvals.snapshot().sessionId).toBe("pi-session-1");
    expect(runtime.approvals.snapshot().stopped).toBe(false);
    expect(runtime.approvals.setMode("full", "user_key")).toEqual({ kind: "granted" });
  });

  test("returns to final approval mode and clears grants on session change", async () => {
    const runtime = new SkydiveRuntime();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    expect(runtime.approvals.setMode("full", "user_key")).toEqual({ kind: "granted" });
    runtime.approvals.grantSendPermission({
      source: "user_button",
      destination: { providerId: "openai", modelId: "gpt-test" },
      target: { kind: "window", targetId: "window:10", openedByTask: false },
    });
    await runtime.resetApprovalForSessionChange("pi-session-2");
    expect(runtime.approvals.snapshot().sessionId).toBe("pi-session-2");
    expect(runtime.approvals.currentMode).toBe("final");
    expect(runtime.approvals.snapshot().sendPermission).toBeNull();
  });

  test("asks for send permission again when the destination changes", async () => {
    const runtime = new SkydiveRuntime();
    const target: TargetDescriptor = { kind: "window", targetId: "window:10", openedByTask: false };
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setDestination({ providerId: "openai", modelId: "gpt-1" });
    const prompts: string[] = [];
    runtime.setApprovalPrompt({
      async confirm(title) {
        prompts.push(title);
        return true;
      },
      async select() {
        return undefined;
      },
    });
    expect(await requestTargetApproval(runtime, target)).toBe(true);
    expect(prompts).toEqual(["操作の承認", "送信許可"]);
    prompts.length = 0;
    runtime.setDestination({ providerId: "anthropic", modelId: "claude-1" });
    expect(await requestTargetApproval(runtime, target)).toBe(true);
    expect(prompts).toEqual(["送信許可"]);
  });

  test("asks for send permission again after it was declined", async () => {
    const runtime = new SkydiveRuntime();
    const target: TargetDescriptor = { kind: "window", targetId: "window:10", openedByTask: false };
    await runtime.resetApprovalForSessionChange("pi-session-1");
    const destination = { providerId: "openai", modelId: "gpt-1" };
    runtime.setDestination(destination);
    let allowSend = false;
    const prompts: string[] = [];
    runtime.setApprovalPrompt({
      async confirm(title) {
        prompts.push(title);
        return title !== "送信許可" || allowSend;
      },
      async select() {
        return undefined;
      },
    });
    expect(await requestTargetApproval(runtime, target)).toBe(false);
    expect(runtime.approvals.snapshot().sendPermission).toBeNull();
    prompts.length = 0;
    allowSend = true;
    expect(await requestTargetApproval(runtime, target)).toBe(true);
    expect(prompts).toEqual(["送信許可"]);
    expect(runtime.approvals.evaluateSend({ destination, target })).toEqual({ kind: "allow" });
  });

  test("resets full operation mode back to final approval mode on stop", async () => {
    const runtime = new SkydiveRuntime();
    runtime.approvals.beginSession({ sessionId: "session-1" });
    expect(runtime.approvals.setMode("full", "user_button")).toEqual({ kind: "granted" });
    expect(runtime.status().approvalMode).toBe("full");
    await runtime.stop();
    expect(runtime.status().approvalMode).toBe("final");
    expect(runtime.approvals.snapshot().stopped).toBe(true);
  });
});

describe("operation tool specs", () => {
  test("maps desktop act params to an action and rejects missing fields", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createOperationToolSpecs(runtime);
    const result = await specs.act.run({ action: "click", element_id: "el-1", count: 2 });
    expect(result.isError).toBeUndefined();
    expect(calls[0]).toEqual({
      method: "act",
      args: [{ kind: "click", elementId: "el-1", count: 2 }],
    });
    expect(Value.Check(specs.act.parameters, { action: "drag" })).toBe(false);
    expect(Value.Check(specs.act.parameters, { action: "text", text: "" })).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("maps text, key, scroll, and window actions", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createOperationToolSpecs(runtime);
    await specs.act.run({ action: "text", text: "こんにちは" });
    await specs.act.run({ action: "key", keys: ["CTRL", "S"] });
    await specs.act.run({ action: "scroll", x: 10, y: 20, direction: "horizontal", amount: 2 });
    await specs.act.run({ action: "window_resize", width: 640, height: 480 });
    expect(calls.map((call) => call.method)).toEqual(["act", "act", "act", "act"]);
    expect(calls.map((call) => (call.args[0] as DesktopAction).kind)).toEqual([
      "text",
      "key",
      "scroll",
      "window_resize",
    ]);
  });

  test("runs browser tab, observe, act, and stop tools", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createOperationToolSpecs(runtime);
    const listed = await specs.browserTabs.run({ action: "list" });
    expect(listed.content[0]?.text).toContain("No browser tabs");
    const opened = await specs.browserTabs.run({ action: "open", url: "http://localhost:3000/" });
    expect(opened.content[0]?.text).toContain("tab-1");
    const observed = await specs.browserObserve.run({ action: "list_downloads" });
    expect(observed.content[0]?.text).toContain("No downloads");
    const acted = await specs.browserAct.run({
      action: "click",
      tab_id: "tab-1",
      node_id: "dom-2",
      scene_revision: 3,
      important: true,
    });
    expect(acted.isError).toBeUndefined();
    const stopped = await specs.stop.run({});
    expect(stopped.isError).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual([
      "browserTabs",
      "browserTabs",
      "browserObserve",
      "browserAct",
      "stopOperations",
    ]);
    expect(calls[3]?.args[0]).toEqual({
      action: "click",
      tabId: "tab-1",
      nodeId: "dom-2",
      sceneRevision: 3,
      important: true,
    });
  });

  test("rejects browser act requests with missing required params", async () => {
    const { runtime, calls } = createStubRuntime();
    const specs = createOperationToolSpecs(runtime);
    expect(Value.Check(specs.browserAct.parameters, { action: "click", tab_id: "tab-1" })).toBe(
      false,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("SkydiveRuntime operation wiring", () => {
  test("requires an observation before a desktop action", async () => {
    const runtime = new SkydiveRuntime();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    await expect(runtime.act({ kind: "window_focus" })).rejects.toMatchObject({
      code: "stale_observation",
    });
  });

  test("asks for approval with the destination URL before external browser navigation", async () => {
    const { runtime, driver } = createRuntimeWithBrowser();
    driver.tabs = [
      { tabId: "tab-1", url: "http://localhost:3000/", title: "Local", openedByTask: true },
    ];
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setDestination({ providerId: "openai", modelId: "gpt-test" });
    const messages: string[] = [];
    runtime.setApprovalPrompt({
      async confirm(_title, message) {
        messages.push(message);
        return true;
      },
      async select() {
        return undefined;
      },
    });
    await runtime.browserAct({
      action: "navigate",
      tabId: "tab-1",
      url: "https://external.example/form",
    });
    expect(driver.navigated).toEqual([{ tabId: "tab-1", url: "https://external.example/form" }]);
    expect(messages.some((message) => message.includes("https://external.example/form"))).toBe(
      true,
    );
  });

  test("declines external browser navigation when the user rejects it", async () => {
    const { runtime, driver } = createRuntimeWithBrowser();
    driver.tabs = [
      { tabId: "tab-1", url: "http://localhost:3000/", title: "Local", openedByTask: true },
    ];
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setApprovalPrompt({
      async confirm() {
        return false;
      },
      async select() {
        return undefined;
      },
    });
    await expect(
      runtime.browserAct({
        action: "navigate",
        tabId: "tab-1",
        url: "https://external.example/",
      }),
    ).rejects.toMatchObject({ code: "target_mismatch" });
    expect(driver.navigated).toHaveLength(0);
  });

  test("rejects browser operations after emergency stop until /skydive start", async () => {
    const { runtime, getFactoryCalls } = createRuntimeWithBrowser();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setApprovalPrompt({
      async confirm() {
        return true;
      },
      async select() {
        return undefined;
      },
    });
    await runtime.browserTabs({ action: "list" });
    const before = getFactoryCalls();
    await runtime.stopOperations();
    await expect(runtime.browserTabs({ action: "list" })).rejects.toMatchObject({
      code: "stopped",
    });
    expect(getFactoryCalls()).toBe(before);
  });

  test("stop propagation survives session reset and start cycles", async () => {
    const { runtime, stops } = createRuntimeWithBrowser();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    expect(runtime.approvals.setMode("full", "user_key")).toEqual({ kind: "granted" });
    const stopController = (runtime as unknown as { stopController: StopController })
      .stopController;
    stopController.stop("physical_takeover");
    expect(runtime.approvals.currentMode).toBe("final");
    expect(runtime.approvals.snapshot().stopped).toBe(true);
    expect(stops).toContain("physical_takeover");
    await runtime.resetApprovalForSessionChange("pi-session-2");
    expect(runtime.approvals.setMode("full", "user_key")).toEqual({ kind: "granted" });
    stopController.stop("emergency_stop");
    expect(runtime.approvals.snapshot().stopped).toBe(true);
    expect(stops).toContain("emergency_stop");
  });

  test("lists tabs and downloads without an operation approval prompt", async () => {
    const { runtime } = createRuntimeWithBrowser();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setDestination({ providerId: "openai", modelId: "gpt-test" });
    const prompts: string[] = [];
    runtime.setApprovalPrompt({
      async confirm(title) {
        prompts.push(title);
        return true;
      },
      async select() {
        return undefined;
      },
    });
    await runtime.browserTabs({ action: "list" });
    await runtime.browserObserve({ action: "list_downloads" });
    expect(prompts).toEqual([]);
  });

  test("requires operation approval and send permission before opening an external tab", async () => {
    const { runtime, driver } = createRuntimeWithBrowser();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setDestination({ providerId: "openai", modelId: "gpt-test" });
    const titles: string[] = [];
    const messages: string[] = [];
    runtime.setApprovalPrompt({
      async confirm(title, message) {
        titles.push(title);
        messages.push(message);
        return true;
      },
      async select() {
        return undefined;
      },
    });
    await runtime.browserTabs({ action: "open", url: "https://external.example/page" });
    expect(driver.tabs).toHaveLength(1);
    expect(titles).toContain("操作の承認");
    expect(titles).toContain("送信許可");
    expect(messages.some((message) => message.includes("https://external.example"))).toBe(true);
  });

  test("blocks an external tab when send permission is declined", async () => {
    const { runtime, driver } = createRuntimeWithBrowser();
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setDestination({ providerId: "openai", modelId: "gpt-test" });
    runtime.setApprovalPrompt({
      async confirm(title) {
        return title !== "送信許可";
      },
      async select() {
        return undefined;
      },
    });
    await expect(
      runtime.browserTabs({ action: "open", url: "https://external.example/page" }),
    ).rejects.toMatchObject({ code: "operation_denied" });
    expect(driver.tabs).toHaveLength(0);
  });

  test("serializes browser operations on different tabs with per-command context", async () => {
    const { runtime, driver } = createRuntimeWithBrowser();
    driver.tabs = [
      { tabId: "tab-1", url: "http://localhost:3000/a", title: "A", openedByTask: true },
      { tabId: "tab-2", url: "http://localhost:3000/b", title: "B", openedByTask: true },
      { tabId: "tab-3", url: "http://localhost:3000/c", title: "C", openedByTask: true },
    ];
    await runtime.resetApprovalForSessionChange("pi-session-1");
    runtime.setApprovalPrompt({
      async confirm() {
        return true;
      },
      async select() {
        return undefined;
      },
    });
    const results = await Promise.all([
      runtime.browserObserve({ action: "snapshot", tabId: "tab-1" }),
      runtime.browserObserve({ action: "snapshot", tabId: "tab-2" }),
      runtime.browserObserve({ action: "snapshot", tabId: "tab-3" }),
    ]);
    expect(
      results.map((result) => (result.kind === "snapshot" ? result.snapshot.tabId : "")),
    ).toEqual(["tab-1", "tab-2", "tab-3"]);
  });

  test("stopOperations stops the transport, approvals, and further operations", async () => {
    const stops: string[] = [];
    const transport: DesktopInputTransport = {
      async execute() {},
      async emergencyStop(reason) {
        stops.push(reason);
      },
      async interrupt() {
        return undefined;
      },
      async resume() {},
    };
    const runtime = new SkydiveRuntime(() => {}, { desktopTransport: transport });
    await runtime.resetApprovalForSessionChange("pi-session-1");
    await runtime.stopOperations();
    expect(stops).toContain("emergency_stop");
    expect(runtime.approvals.snapshot().stopped).toBe(true);
    await expect(runtime.listWindows()).rejects.toMatchObject({ code: "stopped" });
  });
});

describe("desktop operation classification", () => {
  test("classifies dangerous keys, element names, and coordinate clicks conservatively", () => {
    expect(desktopOperationRequest({ kind: "key", keys: ["ENTER"] }, observation).kind).toBe(
      "send",
    );
    expect(desktopOperationRequest({ kind: "key", keys: ["DELETE"] }, observation).kind).toBe(
      "delete",
    );
    expect(desktopOperationRequest({ kind: "key", keys: ["CTRL", "S"] }, observation).kind).toBe(
      "unknown",
    );
    expect(desktopOperationRequest({ kind: "click", x: 1, y: 2 }, observation).kind).toBe(
      "unknown",
    );
    const element = observation.elements[0];
    if (element === undefined) {
      throw new Error("expected element");
    }
    const sendObservation: ObservationData = {
      ...observation,
      elements: [{ ...element, name: "送信", role: "button" }],
    };
    const unknownObservation: ObservationData = {
      ...observation,
      elements: [{ ...element, name: "その他", role: "button" }],
    };
    const benignObservation: ObservationData = {
      ...observation,
      elements: [{ ...element, name: "名前", role: "edit" }],
    };
    expect(
      desktopOperationRequest({ kind: "click", elementId: element.element_id }, sendObservation)
        .kind,
    ).toBe("send");
    expect(
      desktopOperationRequest({ kind: "click", elementId: element.element_id }, unknownObservation)
        .kind,
    ).toBe("unknown");
    expect(
      desktopOperationRequest({ kind: "click", elementId: element.element_id }, benignObservation)
        .kind,
    ).toBe("normal");
  });

  test("classifies text containing newlines as send and enforces draft denial", () => {
    const approvals = new ApprovalController();
    approvals.beginSession({
      sessionId: "session-1",
      target: { kind: "window", targetId: "window:10", openedByTask: false },
    });
    const lineBreak = desktopOperationRequest({ kind: "text", text: "hello\n" }, observation);
    expect(lineBreak.kind).toBe("send");
    expect(desktopOperationRequest({ kind: "text", text: "a\rb" }, observation).kind).toBe("send");
    expect(desktopOperationRequest({ kind: "text", text: "hello" }, observation).kind).toBe(
      "normal",
    );
    expect(approvals.evaluateOperation(lineBreak)).toEqual({
      kind: "require_operation_approval",
      reason: "important_operation",
    });
    expect(approvals.evaluateOperation({ ...lineBreak, draft: true })).toEqual({
      kind: "deny",
      reason: "draft_send_not_allowed",
    });
  });
});
