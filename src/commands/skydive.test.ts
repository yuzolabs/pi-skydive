import { describe, expect, test } from "bun:test";
import type { TargetDescriptor } from "../approval/types";
import type { ObservationData } from "../ipc/protocol";
import {
  createDesktopToolSpecs,
  type DesktopToolRegistrar,
  type DesktopToolRuntime,
  registerDesktopTools,
  SkydiveRuntime,
} from "./skydive";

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
  runtime: DesktopToolRuntime;
  calls: Array<{ method: string; args: unknown[] }>;
}

function createStubRuntime(): StubRuntime {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const runtime: DesktopToolRuntime = {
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
  };
  return { runtime, calls };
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

  test("registers all four desktop tools with sequential execution", () => {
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
    runtime.settings();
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
