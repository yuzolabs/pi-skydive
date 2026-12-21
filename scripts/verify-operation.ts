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
import type { DesktopAction } from "../src/desktop/types";
import { OperationGate } from "../src/operation/gate";
import { StopController } from "../src/operation/stop";
import type {
  BackendResult,
  ExecutionContext,
  OperationBackend,
  OperationCommand,
  OperationResult,
} from "../src/operation/types";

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
  const durations: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    const startedAt = performance.now();
    gate.emergencyStop("emergency_stop");
    durations.push(performance.now() - startedAt);
  }
  const stopMedian = median(durations);
  assert(stopMedian < 100, `stop latency median ${stopMedian} ms exceeds 100 ms`);
  const firstResult = await first;
  const secondResult = await second;
  assert(firstResult.kind === "blocked" && firstResult.reason === "stopped", "in-flight stop");
  assert(secondResult.kind === "blocked" && secondResult.reason === "stopped", "queued discard");
  assert(events.length === 1 && events[0] === "emergency_stop:1", "stop handler notified once");
  assert(approvals.snapshot().stopped, "approval session stopped");
  const afterStop = await gate.submit(makeCommand("op-3"), queued);
  assert(afterStop.kind === "blocked" && afterStop.reason === "stopped", "post-stop input blocked");
  assert(inFlight.calls.length === 1, "in-flight backend called once");
  assert(queued.calls.length === 0, "no new input after stop");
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

async function main(): Promise<number> {
  await verifyFinalModeApproval();
  await verifyFullModeAndDraft();
  await verifyStopControl();
  await verifyDesktopStopTransport();
  await verifyBrowserStopDuringWait();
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
