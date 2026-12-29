import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalController } from "../src/approval/controller";
import type { OperationRequest, SendDestination, TargetDescriptor } from "../src/approval/types";
import { type BrowserDriver, BrowserSession } from "../src/browser/session";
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
} from "../src/browser/types";
import { DesktopInputBackend, type DesktopInputTransport } from "../src/desktop/input";
import { desktopOperationRequest } from "../src/desktop/operation";
import type { DesktopAction } from "../src/desktop/types";
import type { ObservationData } from "../src/ipc/protocol";
import { OperationGate } from "../src/operation/gate";
import { StopController } from "../src/operation/stop";
import type {
  BackendResult,
  ExecutionContext,
  OperationBackend,
  OperationCommand,
  OperationResult,
} from "../src/operation/types";
import { SkydiveRuntime } from "../src/runtime/skydive";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

const windowTarget: TargetDescriptor = {
  kind: "window",
  targetId: "window:10",
  openedByTask: false,
};
const destination: SendDestination = { providerId: "openai", modelId: "gpt-test" };
const otherDestination: SendDestination = { providerId: "anthropic", modelId: "claude-test" };

function operationRequest(overrides: Partial<OperationRequest> = {}): OperationRequest {
  return {
    kind: overrides.kind ?? "send",
    target: overrides.target ?? windowTarget,
    origin: overrides.origin ?? "user",
    withinRequestScope: overrides.withinRequestScope ?? true,
    draft: overrides.draft ?? false,
    guidanceOnly: overrides.guidanceOnly ?? false,
    observationId: "obs-1",
    elementId: "el-1",
  };
}

function expectation(): OperationCommand<DesktopAction>["expectation"] {
  return {
    sessionId: "session-1",
    targetId: "window:10",
    targetVersion: 1,
    observationId: "obs-1",
    permissionGeneration: 0,
    interruptGeneration: 0,
  };
}

class RecordingBackend implements OperationBackend<DesktopAction, string> {
  readonly calls: DesktopAction[] = [];
  handler: (action: DesktopAction) => Promise<BackendResult<string>> = async (action) => ({
    kind: "completed",
    value: action.kind,
  });

  async execute(command: OperationCommand<DesktopAction>): Promise<BackendResult<string>> {
    this.calls.push(command.action);
    return this.handler(command.action);
  }
}

function setupGate() {
  const approvals = new ApprovalController();
  approvals.beginSession({ sessionId: "session-1", target: windowTarget });
  const stop = new StopController();
  const context: ExecutionContext = {
    sessionId: "session-1",
    targetId: "window:10",
    targetVersion: 1,
    observationId: "obs-1",
    permissionGeneration: 0,
    interruptGeneration: 0,
    stopped: false,
  };
  const gate = new OperationGate({ approvals, stop, context: () => context });
  return { approvals, stop, gate };
}

async function verifyFinalModeApproval(): Promise<void> {
  const { approvals, gate } = setupGate();
  const backend = new RecordingBackend();
  const request = operationRequest();
  const command = (operationId: string, grant?: OperationCommand<DesktopAction>["grant"]) => ({
    operationId,
    request,
    expectation: expectation(),
    action: { kind: "window_focus" } as DesktopAction,
    ...(grant === undefined ? {} : { grant }),
  });
  const pending = await gate.submit(command("op-1"), backend);
  assert(
    pending.kind === "blocked" && pending.reason === "approval_required",
    "final mode must require approval before a send",
  );
  assert(backend.calls.length === 0, "no input may run before approval");
  const approval = approvals.approveOperation(request, "user_key");
  assert(approval.kind === "granted", "user approval must produce a grant");
  if (approval.kind !== "granted") {
    return;
  }
  const approved = await gate.submit(command("op-2", approval.grant), backend);
  assert(approved.kind === "ok", "approved send must execute");
  assert(backend.calls.length === 1, "approved send must run exactly once");

  const declined = await gate.submit(command("op-3"), backend);
  assert(
    declined.kind === "blocked" && declined.reason === "approval_required",
    "declined send must not execute",
  );
  assert(backend.calls.length === 1, "declined send must not reach the backend");
}

async function verifyFullModeAndDraft(): Promise<void> {
  const { approvals, gate } = setupGate();
  assert(approvals.setMode("full", "user_key").kind === "granted", "full mode switch");
  const backend = new RecordingBackend();
  const command = (operationId: string, request: OperationRequest) => ({
    operationId,
    request,
    expectation: expectation(),
    action: { kind: "window_focus" } as DesktopAction,
  });
  const scoped = await gate.submit(command("op-1", operationRequest()), backend);
  assert(scoped.kind === "ok", "full mode must allow in-scope sends without a prompt");
  const draft = await gate.submit(command("op-2", operationRequest({ draft: true })), backend);
  assert(
    draft.kind === "blocked" && draft.reason === "operation_denied",
    "draft-only request must never send",
  );
  assert(backend.calls.length === 1, "draft send must not reach the backend");
}

async function measureStopLatency(): Promise<number> {
  const durations: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    const { gate } = setupGate();
    const backend = new RecordingBackend();
    backend.handler = () => new Promise<BackendResult<string>>(() => {});
    const pending = gate.submit(
      {
        operationId: `latency-${index}`,
        request: operationRequest({ kind: "normal" }),
        expectation: expectation(),
        action: { kind: "window_focus" } as DesktopAction,
      },
      backend,
    );
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 1);
    });
    const startedAt = performance.now();
    gate.emergencyStop("emergency_stop");
    await pending;
    durations.push(performance.now() - startedAt);
  }
  return median(durations);
}

async function verifyStopControl(): Promise<void> {
  const { approvals, gate } = setupGate();
  const events: string[] = [];
  gate.registerStopHandler((reason, generation) => {
    events.push(`${reason}:${generation}`);
  });
  const inFlight = new RecordingBackend();
  inFlight.handler = () => new Promise<BackendResult<string>>(() => {});
  const queued = new RecordingBackend();
  const makeCommand = (operationId: string) => ({
    operationId,
    request: operationRequest({ kind: "normal" }),
    expectation: expectation(),
    action: { kind: "window_focus" } as DesktopAction,
  });
  const first = gate.submit(makeCommand("op-1"), inFlight);
  const second = gate.submit(makeCommand("op-2"), queued);
  await new Promise((resolveDelay) => {
    setTimeout(resolveDelay, 5);
  });
  const startedAt = performance.now();
  gate.emergencyStop("emergency_stop");
  const stopDuration = performance.now() - startedAt;
  assert(stopDuration < 100, `stop call ${stopDuration} ms exceeds 100 ms`);
  const firstResult = await first;
  const secondResult = await second;
  assert(
    firstResult.kind === "unknown" && firstResult.reason === "result_unknown",
    "dispatched in-flight operation must report an unknown result",
  );
  assert(secondResult.kind === "blocked" && secondResult.reason === "stopped", "queued discard");
  assert(events.length === 1 && events[0] === "emergency_stop:1", "stop handler notified once");
  assert(approvals.snapshot().stopped, "approval session stopped");
  const afterStop = await gate.submit(makeCommand("op-3"), queued);
  assert(afterStop.kind === "blocked" && afterStop.reason === "stopped", "post-stop input blocked");
  assert(inFlight.calls.length === 1, "in-flight backend called once");
  assert(queued.calls.length === 0, "no new input after stop");
  const stopMedian = await measureStopLatency();
  assert(stopMedian < 100, `stop latency median ${stopMedian} ms exceeds 100 ms`);
  console.log(`stop latency median ${stopMedian.toFixed(2)} ms (20 fresh gates)`);
}

async function verifyDesktopStopTransport(): Promise<void> {
  const stops: string[] = [];
  const executed: DesktopAction[] = [];
  const transport: DesktopInputTransport = {
    async execute(action) {
      executed.push(action);
    },
    async emergencyStop(reason) {
      stops.push(reason);
    },
    async interrupt() {
      return undefined;
    },
    async resume() {},
  };
  const backend = new DesktopInputBackend(transport);
  const result = await backend.execute({
    operationId: "op-1",
    request: operationRequest({ kind: "normal" }),
    expectation: expectation(),
    action: { kind: "text", text: "こんにちは" },
  });
  assert(result.kind === "completed", "desktop backend completes");
  assert(executed.length === 1, "desktop transport executed once");
  await transport.emergencyStop("emergency_stop");
  assert(stops.length === 1, "desktop transport emergency stop");
}

class WaitingBrowserDriver implements BrowserDriver {
  readonly calls: string[] = [];
  delayMs = 0;

  async launch(_profile: BrowserProfile): Promise<void> {}
  async close(): Promise<void> {}
  async setNavigationGuard(_guard: (url: string) => boolean): Promise<void> {}
  async listTabs(): Promise<TabInfo[]> {
    return [{ tabId: "tab-1", url: "http://localhost:3000/", title: "Local", openedByTask: true }];
  }
  async openTab(url: string, options: { readonly openedByTask: boolean }): Promise<TabInfo> {
    this.calls.push("openTab");
    if (this.delayMs > 0) {
      await new Promise((resolveDelay) => {
        setTimeout(resolveDelay, this.delayMs);
      });
    }
    return { tabId: "tab-1", url, title: "Opened", openedByTask: options.openedByTask };
  }
  async closeTab(_tabId: string): Promise<void> {}
  async activateTab(_tabId: string): Promise<void> {}
  async navigate(_tabId: string, _url: string): Promise<void> {}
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

async function verifyBrowserStopDuringWait(): Promise<void> {
  const driver = new WaitingBrowserDriver();
  const session = new BrowserSession({
    driver,
    profileBaseDir: `${process.env.TEMP ?? process.env.TMP ?? "."}/skydive-verify-operation`,
    profileId: "verify",
    inputEnabled: true,
    retry: { attempts: 3, delayMs: 60_000 },
  });
  const started = await session.start();
  assert(started.kind === "ok", "browser session starts");
  driver.delayMs = 200;
  const pending = session.openLocalTab("http://localhost:3000/");
  await new Promise((resolveDelay) => {
    setTimeout(resolveDelay, 10);
  });
  await session.stop();
  const result = await pending;
  assert(result.kind === "blocked" && result.reason === "stopped", "browser stop during wait");
  assert(
    driver.calls.filter((call) => call === "openTab").length === 1,
    "browser operation is not retried after stop",
  );
}

function verifySessionAndModelChange(): void {
  const approvals = new ApprovalController();
  approvals.beginSession({ sessionId: "session-1", target: windowTarget });
  assert(approvals.setMode("full", "user_key").kind === "granted", "full mode");
  assert(
    approvals.grantSendPermission({
      source: "user_key",
      destination,
      target: windowTarget,
    }).kind === "granted",
    "send permission",
  );
  approvals.resetForSessionChange();
  assert(approvals.currentMode === "final", "session change resets full mode");
  assert(approvals.snapshot().sendPermission === null, "session change clears send permission");

  approvals.beginSession({ sessionId: "session-2", target: windowTarget });
  assert(
    approvals.grantSendPermission({
      source: "user_key",
      destination,
      target: windowTarget,
    }).kind === "granted",
    "send permission for new session",
  );
  assert(
    approvals.evaluateSend({ destination: otherDestination, target: windowTarget }).kind ===
      "require_send_permission",
    "model change requires send permission again",
  );
}

const classificationObservation: ObservationData = {
  observation_id: "obs-1",
  target_id: "window:10",
  target_version: 1,
  captured_at_ms: 1,
  uia_source: "cua-driver",
  window: {
    target_id: "window:10",
    hwnd: 10,
    pid: 20,
    title: "Test",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    logical_bounds: { x: 0, y: 0, width: 400, height: 300 },
    dpi: 96,
    scale_percent: 100,
    visible: true,
    minimized: false,
  },
  elements: [
    {
      element_id: "el-send",
      role: "button",
      name: "送信",
      bounds: { x: 10, y: 10, width: 80, height: 30 },
      enabled: true,
      actionable: true,
    },
  ],
};

async function verifyDesktopClassificationApproval(): Promise<void> {
  const { approvals, gate } = setupGate();
  const backend = new RecordingBackend();
  const request = desktopOperationRequest(
    { kind: "click", elementId: "el-send" },
    classificationObservation,
  );
  assert(request.kind === "send", "send button must be classified as send");
  const blocked = await gate.submit(
    {
      operationId: "classify-1",
      request,
      expectation: expectation(),
      action: { kind: "window_focus" } as DesktopAction,
    },
    backend,
  );
  assert(
    blocked.kind === "blocked" && blocked.reason === "approval_required",
    "final mode must require approval for a classified send",
  );
  assert(backend.calls.length === 0, "classified send must not run without approval");
  const approval = approvals.approveOperation(request, "user_key");
  assert(approval.kind === "granted", "classified send approval grant");
  if (approval.kind !== "granted") {
    return;
  }
  const allowed = await gate.submit(
    {
      operationId: "classify-2",
      request,
      expectation: expectation(),
      action: { kind: "window_focus" } as DesktopAction,
      grant: approval.grant,
    },
    backend,
  );
  assert(allowed.kind === "ok", "approved classified send must execute");
  assert(backend.calls.length === 1, "approved classified send runs once");
}

class RuntimeBrowserDriver implements BrowserDriver {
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
      accessibility: { nodeId: "a0", role: "WebArea", name: "Local", children: [] },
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

function createRuntimeHarness() {
  const driver = new RuntimeBrowserDriver();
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
        profileBaseDir: join(tmpdir(), "skydive-verify-operation"),
        profileId: "verify",
        inputEnabled: true,
        stop,
        authorizer: async () => ({ kind: "allow" }),
      });
    },
  });
  runtimeRef = runtime;
  return { runtime, driver, stops, getFactoryCalls: () => factoryCalls };
}

async function verifyRuntimeIntegration(): Promise<void> {
  const first = createRuntimeHarness();
  await first.runtime.resetApprovalForSessionChange("pi-session-1");
  assert(first.runtime.approvals.setMode("full", "user_key").kind === "granted", "full mode set");
  const stopController = (first.runtime as unknown as { stopController: StopController })
    .stopController;
  stopController.stop("physical_takeover");
  assert(first.runtime.approvals.currentMode === "final", "physical stop resets full mode");
  assert(first.runtime.approvals.snapshot().stopped, "physical stop stops approvals");
  assert(first.stops.includes("physical_takeover"), "physical stop reaches transport");
  await first.runtime.resetApprovalForSessionChange("pi-session-2");
  assert(
    first.runtime.approvals.setMode("full", "user_key").kind === "granted",
    "full mode set again",
  );
  stopController.stop("emergency_stop");
  assert(first.runtime.approvals.snapshot().stopped, "stop propagation survives reset");
  assert(first.stops.includes("emergency_stop"), "second stop reaches transport");

  const second = createRuntimeHarness();
  await second.runtime.resetApprovalForSessionChange("pi-session-1");
  second.runtime.setApprovalPrompt({
    async confirm() {
      return true;
    },
    async select() {
      return undefined;
    },
  });
  await second.runtime.browserTabs({ action: "list" });
  const factoryBefore = second.getFactoryCalls();
  await second.runtime.stopOperations();
  let rejected = false;
  try {
    await second.runtime.browserTabs({ action: "list" });
  } catch (error) {
    rejected = (error as { code?: string }).code === "stopped";
  }
  assert(rejected, "browser operations must be rejected after stop");
  assert(second.getFactoryCalls() === factoryBefore, "browser session must not restart after stop");

  const third = createRuntimeHarness();
  third.driver.tabs = [
    { tabId: "tab-1", url: "http://localhost:3000/", title: "Local", openedByTask: true },
  ];
  await third.runtime.resetApprovalForSessionChange("pi-session-1");
  third.runtime.setDestination({ providerId: "openai", modelId: "gpt-test" });
  const messages: string[] = [];
  third.runtime.setApprovalPrompt({
    async confirm(_title, message) {
      messages.push(message);
      return true;
    },
    async select() {
      return undefined;
    },
  });
  await third.runtime.browserAct({
    action: "navigate",
    tabId: "tab-1",
    url: "https://external.example/form",
  });
  assert(
    third.driver.navigated.some((entry) => entry.url === "https://external.example/form"),
    "external navigation executed",
  );
  assert(
    messages.some((message) => message.includes("https://external.example/form")),
    "prompt shows destination URL",
  );
  console.log(
    "runtime integration: stop propagation, browser stop refusal, external navigation prompt verified",
  );
}

async function main(): Promise<number> {
  await verifyFinalModeApproval();
  await verifyFullModeAndDraft();
  await verifyDesktopClassificationApproval();
  await verifyStopControl();
  await verifyDesktopStopTransport();
  await verifyBrowserStopDuringWait();
  await verifyRuntimeIntegration();
  verifySessionAndModelChange();
  console.log("OK operation execution and stop control verified");
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  },
);
