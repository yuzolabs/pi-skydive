import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripDisallowedImages } from "../approval/context";
import { ApprovalController } from "../approval/controller";
import {
  type ApprovalPromptUi,
  promptModeChange,
  promptModeSelect,
  promptOperationApproval,
  promptSendPermission,
} from "../approval/prompt";
import type {
  ApprovalMode,
  OperationGrant,
  OperationKind,
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "../approval/types";
import { PlaywrightBrowserDriver } from "../browser/playwright-driver";
import { BrowserSession } from "../browser/session";
import { evaluateLocalTarget, siteForUrl } from "../browser/targets";
import type {
  BrowserOutcome,
  DownloadRecord,
  FormField,
  PageSnapshot,
  TabInfo,
} from "../browser/types";
import {
  DesktopInputBackend,
  type DesktopInputTransport,
  IpcDesktopInputTransport,
} from "../desktop/input";
import { type DesktopOperationOptions, desktopOperationRequest } from "../desktop/operation";
import type { DesktopAction } from "../desktop/types";
import type { ListWindowsData, ObservationData } from "../ipc/protocol";
import { IpcError, IpcSession } from "../ipc/session";
import { executionContextFromSession, operationExpectationFromSession } from "../operation/context";
import { OperationGate } from "../operation/gate";
import { StopController, type StopReason, StopRequestedError } from "../operation/stop";
import {
  type ExecutionContext,
  type OperationBackend,
  type OperationExpectation,
  OperationFailedError,
  type OperationResult,
} from "../operation/types";
import { formatElementLine, formatObservation, formatWindows } from "../tools/format";
import { errorMessage } from "./errors";
import {
  type NativeProcess,
  resolveNativeBinaryInfo,
  spawnNativeProcess,
  terminateProcess,
} from "./native-process";

const EXTENSION_VERSION = "0.1.0";

export interface SkydiveStatus {
  state: string;
  sessionId: string | null;
  nativeVersion: string | null;
  interruptGeneration: number;
  lastStop: string | null;
  protocolErrors: readonly string[];
  approvalMode: ApprovalMode;
}

export interface SkydiveNotification {
  message: string;
  level: "info" | "warning" | "error";
}

export type Notify = (notification: SkydiveNotification) => void;

export interface ObserveOptions {
  query?: string;
  includeImage?: boolean;
}

export interface ShowHudOptions {
  elementId?: string;
  selector?: string;
  label?: string;
}

export type BrowserTabsInput =
  | { readonly action: "list" }
  | { readonly action: "open"; readonly url: string }
  | { readonly action: "close"; readonly tabId: string }
  | { readonly action: "activate"; readonly tabId: string };

export type BrowserObserveInput =
  | { readonly action: "snapshot"; readonly tabId: string }
  | { readonly action: "list_fields"; readonly tabId: string }
  | { readonly action: "list_downloads" };

export interface BrowserActBase {
  readonly draft?: boolean;
  readonly guidanceOnly?: boolean;
  readonly important?: boolean;
  readonly detail?: string;
}

export type BrowserActInput = BrowserActBase &
  (
    | { readonly action: "navigate"; readonly tabId: string; readonly url: string }
    | {
        readonly action: "click";
        readonly tabId: string;
        readonly nodeId: string;
        readonly sceneRevision: number;
        readonly button?: "left" | "right" | "middle";
        readonly count?: 1 | 2 | 3;
      }
    | {
        readonly action: "fill";
        readonly tabId: string;
        readonly fieldId: string;
        readonly value: string;
        readonly sceneRevision: number;
      }
    | {
        readonly action: "check";
        readonly tabId: string;
        readonly fieldId: string;
        readonly checked: boolean;
        readonly sceneRevision: number;
      }
    | {
        readonly action: "select";
        readonly tabId: string;
        readonly fieldId: string;
        readonly value: string;
        readonly sceneRevision: number;
      }
    | {
        readonly action: "upload";
        readonly tabId: string;
        readonly fieldId: string;
        readonly filePath: string;
        readonly sceneRevision: number;
      }
    | { readonly action: "cancel_download"; readonly downloadId: string }
  );

export type BrowserTabsResult = {
  readonly tabs?: readonly TabInfo[];
  readonly tab?: TabInfo;
};

export type BrowserObserveResult =
  | { readonly kind: "snapshot"; readonly snapshot: PageSnapshot; readonly tab: TabInfo }
  | { readonly kind: "list_fields"; readonly fields: readonly FormField[]; readonly tab: TabInfo }
  | { readonly kind: "list_downloads"; readonly downloads: readonly DownloadRecord[] };

export interface SkydiveRuntimeOptions {
  readonly browserFactory?: () => BrowserSession;
  readonly desktopTransport?: DesktopInputTransport;
  readonly browserProfileBaseDir?: string;
}

export interface DesktopToolRuntime {
  listWindows(): Promise<ListWindowsData>;
  observeWindow(hwnd: number, options?: ObserveOptions): Promise<ObservationData>;
  showHud(options: ShowHudOptions): Promise<void>;
  clearHud(): Promise<void>;
}

export interface SkydiveToolRuntime extends DesktopToolRuntime {
  act(action: DesktopAction, options?: DesktopOperationOptions): Promise<void>;
  browserTabs(input: BrowserTabsInput): Promise<BrowserTabsResult>;
  browserObserve(input: BrowserObserveInput): Promise<BrowserObserveResult>;
  browserAct(input: BrowserActInput): Promise<void>;
  stopOperations(): Promise<void>;
}

function browserBlockedError(reason: string, message?: string): IpcError {
  return new IpcError(
    "operation_denied",
    message === undefined ? `browser blocked: ${reason}` : `browser blocked: ${reason}: ${message}`,
  );
}

function normalizeStopReason(reason: string): StopReason {
  switch (reason) {
    case "speech_started":
    case "physical_takeover":
    case "emergency_stop":
    case "transport_closed":
    case "user_stop":
      return reason;
    default:
      return "emergency_stop";
  }
}

function tabTargetDescriptor(tab: TabInfo): TargetDescriptor {
  return {
    kind: "tab",
    targetId: tab.tabId,
    site: siteForUrl(tab.url),
    openedByTask: tab.openedByTask,
  };
}

function imageHash(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function windowTargetDescriptor(targetId: string): TargetDescriptor {
  return { kind: "window", targetId, openedByTask: false };
}

export class SkydiveRuntime implements SkydiveToolRuntime {
  private session: IpcSession | null = null;
  private nativeProcess: NativeProcess | null = null;
  private nativeVersion: string | null = null;
  private sessionId: string | null = null;
  private stopping: Promise<void> | null = null;
  private readonly targetVersions = new Map<string, number>();
  private lastObservation: ObservationData | null = null;
  private destination: SendDestination | null = null;
  private approvalPrompt: ApprovalPromptUi | null = null;
  private piSessionId: string | null = null;
  private readonly stopController = new StopController();
  private readonly gate: OperationGate;
  private readonly browserGate: OperationGate;
  private readonly desktopTransport: DesktopInputTransport;
  private readonly desktopBackend: DesktopInputBackend;
  private browserSession: BrowserSession | null = null;
  private browserStarting: Promise<BrowserSession> | null = null;
  private browserGateTargetId = "browser";
  readonly approvals = new ApprovalController();

  constructor(
    private notify: Notify = () => {},
    private readonly runtimeOptions: SkydiveRuntimeOptions = {},
  ) {
    this.gate = new OperationGate({
      approvals: this.approvals,
      stop: this.stopController,
      context: () => executionContextFromSession(this.session, this.stopController),
      verifySendPermission: (request) => this.sendPermissionAllowed(request),
    });
    this.browserGate = new OperationGate({
      approvals: this.approvals,
      stop: this.stopController,
      context: () => this.browserExecutionContext(),
      verifySendPermission: (request) => this.sendPermissionAllowed(request),
    });
    this.desktopTransport =
      runtimeOptions.desktopTransport ??
      new IpcDesktopInputTransport(
        () => this.session,
        () => this.ensureSession(),
      );
    this.desktopBackend = new DesktopInputBackend(this.desktopTransport, () => this.gate.isStopped);
    this.stopController.onStop((reason) => {
      void this.desktopTransport.emergencyStop(reason);
      void this.browserSession?.stop();
    });
  }

  setNotify(notify: Notify): void {
    this.notify = notify;
  }

  setDestination(destination: SendDestination | null): void {
    this.destination = destination;
  }

  setApprovalPrompt(prompt: ApprovalPromptUi | null): void {
    this.approvalPrompt = prompt;
  }

  status(): SkydiveStatus {
    return {
      state: this.session?.state ?? "idle",
      sessionId: this.sessionId,
      nativeVersion: this.nativeVersion,
      interruptGeneration: this.session?.currentInterruptGeneration ?? 0,
      lastStop: this.session?.lastStop?.reason ?? null,
      protocolErrors: this.session?.collectedProtocolErrors ?? [],
      approvalMode: this.approvals.currentMode,
    };
  }

  async start(): Promise<SkydiveStatus> {
    await this.stop();
    this.beginApprovalSession();
    return this.launchNative();
  }

  private async launchNative(): Promise<SkydiveStatus> {
    this.sessionId = randomUUID();
    const native = spawnNativeProcess();
    this.nativeProcess = native;
    const session = new IpcSession(native.transport, {
      sessionId: this.sessionId,
      extensionVersion: EXTENSION_VERSION,
      onStop: (state) => {
        this.lastObservation = null;
        this.targetVersions.clear();
        this.stopController.stop(normalizeStopReason(state.reason));
        void this.releaseNativeProcess();
      },
    });
    this.session = session;
    try {
      const ack = await session.connect();
      this.nativeVersion = ack.native_version;
      this.notify({
        message: `Skydive started (native ${ack.native_version}, protocol ${ack.protocol_version})`,
        level: "info",
      });
    } catch (error) {
      const message = errorMessage(error);
      this.notify({ message: `Skydive failed to start: ${message}`, level: "error" });
      await this.stop();
    }
    return this.status();
  }

  async stop(): Promise<void> {
    if (this.stopping !== null) {
      await this.stopping;
      return;
    }
    this.stopping = this.performStop();
    try {
      await this.stopping;
    } finally {
      this.stopping = null;
    }
  }

  async ping(): Promise<boolean> {
    const session = this.session;
    if (session === null) {
      this.notify({ message: "Skydive is not running", level: "warning" });
      return false;
    }
    try {
      await session.sendCommand({ commandId: randomUUID(), kind: "ping" });
      return true;
    } catch (error) {
      this.notify({ message: `Skydive ping failed: ${errorMessage(error)}`, level: "error" });
      return false;
    }
  }

  async listWindows(): Promise<ListWindowsData> {
    const session = await this.ensureSession();
    const result = await session.sendCommand({ commandId: randomUUID(), kind: "list_windows" });
    if (result.kind !== "list_windows") {
      throw new IpcError("invalid_response", "native returned an unexpected list_windows response");
    }
    return result.data;
  }

  async observeWindow(hwnd: number, options: ObserveOptions = {}): Promise<ObservationData> {
    const session = await this.ensureSession();
    const targetId = `window:${hwnd}`;
    const previousVersion = this.targetVersions.get(targetId) ?? 0;
    const targetVersion = previousVersion + 1;
    const observationId = randomUUID();
    const approved = await this.requestTargetApproval(windowTargetDescriptor(targetId));
    if (!approved) {
      throw new IpcError("target_mismatch", "target change was not approved");
    }
    if (session.currentTarget.targetId !== targetId) {
      session.advancePermissionGeneration();
    }
    session.updateTarget({ targetId, targetVersion, observationId });
    this.lastObservation = null;
    const params: Record<string, unknown> = { include_image: options.includeImage ?? false };
    if (options.query !== undefined && options.query.trim().length > 0) {
      params.query = options.query;
    }
    const result = await session.sendCommand({ commandId: randomUUID(), kind: "observe", params });
    if (result.kind !== "observe") {
      throw new IpcError("invalid_response", "native returned an unexpected observe response");
    }
    this.targetVersions.set(targetId, targetVersion);
    this.lastObservation = result.data;
    if (result.data.image?.data_base64 !== undefined && this.destination !== null) {
      this.approvals.registerCapturedImage({
        imageId: imageHash(result.data.image.data_base64),
        destination: this.destination,
      });
    }
    return result.data;
  }

  async showHud(options: ShowHudOptions): Promise<void> {
    const session = await this.ensureSession();
    const observation = this.lastObservation;
    if (observation === null) {
      throw new IpcError("stale_observation", "no current observation; observe a window first");
    }
    const target = session.currentTarget;
    if (
      target.targetId !== observation.target_id ||
      target.observationId !== observation.observation_id
    ) {
      throw new IpcError(
        "stale_observation",
        "the current observation is no longer the session target",
      );
    }
    if (options.elementId === undefined && options.selector === undefined) {
      throw new IpcError("invalid_message", "elementId or selector is required");
    }
    const params: Record<string, unknown> = {};
    if (options.elementId !== undefined) {
      params.element_id = options.elementId;
    }
    if (options.selector !== undefined) {
      params.selector = options.selector;
    }
    if (options.label !== undefined) {
      params.label = options.label;
    }
    await session.sendCommand({ commandId: randomUUID(), kind: "show_hud", params });
  }

  async clearHud(): Promise<void> {
    const session = this.session;
    if (session === null || session.state !== "ready") {
      return;
    }
    await session.sendCommand({ commandId: randomUUID(), kind: "clear_hud" });
  }

  async doctor(): Promise<SkydiveStatus> {
    const status = this.status();
    const binary = resolveNativeBinaryInfo();
    this.notify({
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
        `protocol_errors=${status.protocolErrors.length}`,
      ].join(" "),
      level: "info",
    });
    return status;
  }

  settings(): void {
    const snapshot = this.approvals.snapshot();
    const mode = snapshot.mode === "final" ? "final_approval" : "full_operation";
    const sendPermission =
      snapshot.sendPermission === null
        ? "none"
        : `${snapshot.sendPermission.destination.providerId}/${snapshot.sendPermission.destination.modelId}`;
    const destination =
      this.destination === null
        ? "none"
        : `${this.destination.providerId}/${this.destination.modelId}`;
    this.notify({
      message: `Skydive settings: approval_mode=${mode} voice=off send_permission=${sendPermission} destination=${destination}`,
      level: "info",
    });
  }

  async reportWindows(): Promise<void> {
    try {
      const data = await this.listWindows();
      this.notify({
        message: `Skydive windows (${data.windows.length}):\n${formatWindows(data)}`,
        level: "info",
      });
    } catch (error) {
      this.notify({ message: `Skydive windows failed: ${errorMessage(error)}`, level: "error" });
    }
  }

  async reportObserve(args: readonly string[]): Promise<void> {
    const hwnd = Number.parseInt(args[0] ?? "", 10);
    if (!Number.isSafeInteger(hwnd) || hwnd <= 0) {
      this.notify({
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
      const observation = await this.observeWindow(
        hwnd,
        query.length > 0 ? { query, includeImage } : { includeImage },
      );
      const image = observation.image;
      const imageLine =
        image === undefined
          ? " image=none"
          : ` image=${image.width}x${image.height} ${image.format} bytes=${image.byte_length}`;
      this.notify({
        message: `Skydive observe:\n${formatObservation(observation)}\n${imageLine}`,
        level: "info",
      });
    } catch (error) {
      this.notify({ message: `Skydive observe failed: ${errorMessage(error)}`, level: "error" });
    }
  }

  async reportShow(args: readonly string[]): Promise<void> {
    const selector = args[0];
    if (selector === undefined || selector.length === 0) {
      this.notify({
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
      await this.showHud(options);
      this.notify({ message: `Skydive HUD shown for ${selector}`, level: "info" });
    } catch (error) {
      this.notify({ message: `Skydive show failed: ${errorMessage(error)}`, level: "error" });
    }
  }

  async reportHide(): Promise<void> {
    try {
      await this.clearHud();
      this.notify({ message: "Skydive HUD cleared", level: "info" });
    } catch (error) {
      this.notify({ message: `Skydive hide failed: ${errorMessage(error)}`, level: "error" });
    }
  }

  async reportGuide(args: readonly string[]): Promise<void> {
    const hwnd = Number.parseInt(args[0] ?? "", 10);
    const query = args.slice(1).join(" ").trim();
    if (!Number.isSafeInteger(hwnd) || hwnd <= 0 || query.length === 0) {
      this.notify({ message: "usage: /skydive guide <hwnd> <query>", level: "warning" });
      return;
    }
    try {
      const observation = await this.observeWindow(hwnd, { query });
      const element = observation.elements[0];
      if (element === undefined) {
        this.notify({
          message: `Skydive guide found no element matching "${query}" in "${observation.window.title}"`,
          level: "warning",
        });
        return;
      }
      await this.showHud({ elementId: element.element_id });
      this.notify({
        message: `Skydive guide: ${formatElementLine(element)}`,
        level: "info",
      });
    } catch (error) {
      this.notify({ message: `Skydive guide failed: ${errorMessage(error)}`, level: "error" });
    }
  }

  private beginApprovalSession(): void {
    const sessionId = this.piSessionId ?? this.sessionId ?? randomUUID();
    this.stopController.reset();
    this.approvals.beginSession({ sessionId });
  }

  private ensureApprovalSession(): void {
    if (this.stopController.isStopped) {
      return;
    }
    const snapshot = this.approvals.snapshot();
    if (snapshot.sessionId === null || snapshot.stopped) {
      this.beginApprovalSession();
    }
  }

  private async ensureSession(): Promise<IpcSession> {
    if (this.stopController.isStopped) {
      throw new IpcError("stopped", "operations are stopped; run /skydive start to resume");
    }
    const current = this.session;
    if (current !== null && current.state === "ready") {
      return current;
    }
    this.ensureApprovalSession();
    await this.launchNative();
    const session = this.session;
    if (session === null || session.state !== "ready") {
      throw new IpcError("not_ready", "Skydive native helper is not running");
    }
    return session;
  }

  async resetApprovalForSessionChange(sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      this.piSessionId = sessionId;
    }
    await this.stop();
    this.beginApprovalSession();
  }

  filterContextMessages<T extends object>(
    messages: readonly T[],
  ): { readonly messages: readonly T[] } | undefined {
    const destination = this.destination;
    const filtered = stripDisallowedImages(messages, (data) => {
      const imageId = imageHash(data);
      if (destination === null) {
        return this.approvals.isTrackedImage(imageId);
      }
      const decision = this.approvals.evaluateImageResend({ imageId, destination });
      if (decision.kind === "allow") {
        return false;
      }
      if (decision.kind === "deny" && decision.reason === "unknown_image") {
        return false;
      }
      return true;
    });
    return filtered === undefined ? undefined : { messages: filtered };
  }

  async reportMode(args: readonly string[]): Promise<void> {
    if (this.approvalPrompt === null) {
      this.notify({ message: "Skydive approval UI is not available", level: "warning" });
      return;
    }
    const requested = args[0];
    const outcome =
      requested === "final" || requested === "full"
        ? await promptModeChange(this.approvalPrompt, this.approvals, requested)
        : await promptModeSelect(this.approvalPrompt, this.approvals);
    if (outcome.kind === "granted") {
      this.notify({
        message: `Skydive approval mode: ${this.approvals.currentMode}`,
        level: "info",
      });
    } else {
      this.notify({
        message: `Skydive approval mode change rejected: ${outcome.reason}`,
        level: "warning",
      });
    }
  }

  async reportApproveSend(): Promise<void> {
    if (this.approvalPrompt === null) {
      this.notify({ message: "Skydive approval UI is not available", level: "warning" });
      return;
    }
    if (this.destination === null) {
      this.notify({ message: "Skydive send destination is not available", level: "warning" });
      return;
    }
    const observation = this.lastObservation;
    if (observation === null) {
      this.notify({ message: "Skydive has no current observation", level: "warning" });
      return;
    }
    const target = windowTargetDescriptor(observation.target_id);
    const outcome = await promptSendPermission(this.approvalPrompt, this.approvals, {
      destination: this.destination,
      target,
    });
    if (outcome.kind === "granted") {
      this.notify({
        message: `Skydive send permission granted for ${target.targetId} to ${this.destination.providerId}/${this.destination.modelId}`,
        level: "info",
      });
    } else {
      this.notify({
        message: `Skydive send permission rejected: ${outcome.reason}`,
        level: "warning",
      });
    }
  }

  async act(action: DesktopAction, options: DesktopOperationOptions = {}): Promise<void> {
    const observation = this.lastObservation;
    if (observation === null) {
      throw new IpcError("stale_observation", "no current observation; observe a window first");
    }
    const session = await this.ensureSession();
    const target = session.currentTarget;
    if (
      target.targetId !== observation.target_id ||
      target.observationId !== observation.observation_id
    ) {
      throw new IpcError(
        "stale_observation",
        "the current observation is no longer the session target",
      );
    }
    const expectation = operationExpectationFromSession(session, this.stopController);
    if (expectation === null) {
      throw new IpcError("not_ready", "Skydive native helper is not ready");
    }
    const request = desktopOperationRequest(action, observation, options);
    const resolved = await this.resolveOperationGrant(request);
    if (resolved.kind === "deny") {
      throw new IpcError("operation_denied", resolved.reason);
    }
    const result = await this.gate.submit(
      {
        operationId: randomUUID(),
        request,
        expectation,
        action,
        ...(resolved.grant === undefined ? {} : { grant: resolved.grant }),
      },
      this.desktopBackend,
    );
    this.throwOnOperationResult(result);
  }

  private sendPermissionAllowed(request: OperationRequest): boolean {
    const destination = this.destination;
    if (destination === null) {
      return true;
    }
    return this.approvals.evaluateSend({ destination, target: request.target }).kind === "allow";
  }

  private browserExecutionContext(): ExecutionContext {
    return {
      sessionId: this.piSessionId ?? "browser-session",
      targetId: this.browserGateTargetId,
      targetVersion: 1,
      observationId: "browser",
      permissionGeneration: this.approvals.currentGeneration,
      interruptGeneration: this.stopController.interruptGeneration,
      stopped: this.stopController.isStopped || this.approvals.snapshot().stopped,
    };
  }

  private browserExpectation(): OperationExpectation {
    const context = this.browserExecutionContext();
    return {
      sessionId: context.sessionId ?? "browser-session",
      targetId: context.targetId,
      targetVersion: context.targetVersion,
      observationId: context.observationId,
      permissionGeneration: context.permissionGeneration,
      interruptGeneration: context.interruptGeneration,
    };
  }

  private browserTargetFor(tab: TabInfo | null, url?: string): TargetDescriptor {
    const effectiveUrl = url ?? tab?.url ?? "";
    const site = siteForUrl(effectiveUrl);
    if (tab !== null) {
      return { kind: "tab", targetId: tab.tabId, site, openedByTask: tab.openedByTask };
    }
    return {
      kind: "tab",
      targetId: `browser:${site.length > 0 ? site : "new"}`,
      site,
      openedByTask: true,
    };
  }

  private browserOperationRequest(input: {
    readonly kind: OperationKind;
    readonly target: TargetDescriptor;
    readonly withinRequestScope: boolean;
    readonly draft?: boolean;
    readonly guidanceOnly?: boolean;
    readonly detail?: string;
  }): OperationRequest {
    return {
      kind: input.kind,
      target: input.target,
      origin: "user",
      withinRequestScope: input.withinRequestScope,
      draft: input.draft === true,
      guidanceOnly: input.guidanceOnly === true,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    };
  }

  private async runBrowserOperation(
    request: OperationRequest,
    execute: () => Promise<void>,
  ): Promise<void> {
    const resolved = await this.resolveOperationGrant(request);
    if (resolved.kind === "deny") {
      throw new IpcError("operation_denied", resolved.reason);
    }
    const backend: OperationBackend<void, void> = {
      execute: async () => {
        try {
          await execute();
          return { kind: "completed", value: undefined };
        } catch (error) {
          if (error instanceof StopRequestedError) {
            throw error;
          }
          if (error instanceof OperationFailedError) {
            throw error;
          }
          throw new OperationFailedError(error instanceof Error ? error.message : String(error));
        }
      },
    };
    this.browserGateTargetId = request.target.targetId;
    const result = await this.browserGate.submit(
      {
        operationId: randomUUID(),
        request,
        expectation: this.browserExpectation(),
        action: undefined,
        ...(resolved.grant === undefined ? {} : { grant: resolved.grant }),
      },
      backend,
    );
    this.throwOnOperationResult(result);
  }

  async browserTabs(input: BrowserTabsInput): Promise<BrowserTabsResult> {
    const session = await this.ensureBrowserSession();
    switch (input.action) {
      case "list": {
        const request = this.browserOperationRequest({
          kind: "normal",
          target: this.browserTargetFor(null),
          withinRequestScope: true,
        });
        let tabs: readonly TabInfo[] = [];
        await this.runBrowserOperation(request, async () => {
          const result = await session.listTabs();
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
          tabs = result.value;
        });
        return { tabs };
      }
      case "open": {
        const external = evaluateLocalTarget(input.url).kind !== "allow";
        const request = this.browserOperationRequest({
          kind: external ? "unknown" : "normal",
          target: this.browserTargetFor(null, input.url),
          withinRequestScope: !external,
          ...(external ? { detail: input.url } : {}),
        });
        let tab: TabInfo | null = null;
        await this.runBrowserOperation(request, async () => {
          const result = await session.openTab(input.url);
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
          tab = result.value;
        });
        return tab === null ? {} : { tab };
      }
      case "close": {
        const tab = await this.findBrowserTab(session, input.tabId);
        const request = this.browserOperationRequest({
          kind: "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
        });
        await this.runBrowserOperation(request, async () => {
          const result = await session.closeTab(input.tabId);
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
        });
        return {};
      }
      case "activate": {
        const tab = await this.findBrowserTab(session, input.tabId);
        const request = this.browserOperationRequest({
          kind: "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
        });
        await this.runBrowserOperation(request, async () => {
          const result = await session.activateTab(input.tabId);
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
        });
        return {};
      }
    }
  }

  async browserObserve(input: BrowserObserveInput): Promise<BrowserObserveResult> {
    const session = await this.ensureBrowserSession();
    if (input.action === "list_downloads") {
      const request = this.browserOperationRequest({
        kind: "normal",
        target: this.browserTargetFor(null),
        withinRequestScope: true,
      });
      let downloads: readonly DownloadRecord[] = [];
      await this.runBrowserOperation(request, async () => {
        const listed = await session.listDownloads();
        if (listed.kind !== "ok") {
          throw browserBlockedError(listed.reason, listed.message);
        }
        downloads = listed.value;
      });
      return { kind: "list_downloads", downloads };
    }
    const tab = await this.findBrowserTab(session, input.tabId);
    const approved = await this.requestTargetApproval(tabTargetDescriptor(tab));
    if (!approved) {
      throw new IpcError("target_mismatch", "target change was not approved");
    }
    const request = this.browserOperationRequest({
      kind: "normal",
      target: tabTargetDescriptor(tab),
      withinRequestScope: true,
    });
    if (input.action === "snapshot") {
      let snapshot: PageSnapshot | null = null;
      await this.runBrowserOperation(request, async () => {
        const result = await session.snapshot(input.tabId);
        if (result.kind !== "ok") {
          throw browserBlockedError(result.reason, result.message);
        }
        snapshot = result.value;
      });
      if (snapshot === null) {
        throw new IpcError("native_error", "browser snapshot was not produced");
      }
      return { kind: "snapshot", snapshot, tab };
    }
    let fields: readonly FormField[] = [];
    await this.runBrowserOperation(request, async () => {
      const result = await session.listFields(input.tabId);
      if (result.kind !== "ok") {
        throw browserBlockedError(result.reason, result.message);
      }
      fields = result.value;
    });
    return { kind: "list_fields", fields, tab };
  }

  async browserAct(input: BrowserActInput): Promise<void> {
    const session = await this.ensureBrowserSession();
    const common = {
      ...(input.draft === true ? { draft: true } : {}),
      ...(input.guidanceOnly === true ? { guidanceOnly: true } : {}),
    };
    if (input.action === "cancel_download") {
      const request = this.browserOperationRequest({
        kind: input.important === true ? "unknown" : "normal",
        target: this.browserTargetFor(null),
        withinRequestScope: true,
        ...common,
      });
      await this.runBrowserOperation(request, async () => {
        const outcome = await session.cancelDownload(input.downloadId);
        if (outcome.kind !== "ok") {
          throw browserBlockedError(outcome.reason, outcome.message);
        }
      });
      return;
    }
    const tab = await this.findBrowserTab(session, input.tabId);
    const approved = await this.requestTargetApproval(tabTargetDescriptor(tab));
    if (!approved) {
      throw new IpcError("target_mismatch", "target change was not approved");
    }
    switch (input.action) {
      case "navigate": {
        const external = evaluateLocalTarget(input.url).kind !== "allow";
        const request = this.browserOperationRequest({
          kind: external ? "unknown" : "normal",
          target: this.browserTargetFor(tab, input.url),
          withinRequestScope: !external,
          ...common,
          ...(external ? { detail: input.url } : {}),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.navigate(input.tabId, input.url);
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "click": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.clickElement({
            tabId: input.tabId,
            nodeId: input.nodeId,
            sceneRevision: input.sceneRevision,
            ...(input.button === undefined ? {} : { button: input.button }),
            ...(input.count === undefined ? {} : { count: input.count }),
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "fill": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.fillField({
            tabId: input.tabId,
            fieldId: input.fieldId,
            value: input.value,
            sceneRevision: input.sceneRevision,
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "check": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.setChecked({
            tabId: input.tabId,
            fieldId: input.fieldId,
            checked: input.checked,
            sceneRevision: input.sceneRevision,
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "select": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.selectOption({
            tabId: input.tabId,
            fieldId: input.fieldId,
            value: input.value,
            sceneRevision: input.sceneRevision,
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "upload": {
        const request = this.browserOperationRequest({
          kind: "unknown",
          target: tabTargetDescriptor(tab),
          withinRequestScope: false,
          ...common,
          detail: input.detail ?? input.filePath,
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.uploadFile({
            tabId: input.tabId,
            fieldId: input.fieldId,
            filePath: input.filePath,
            sceneRevision: input.sceneRevision,
            important: true,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
    }
  }

  async stopOperations(): Promise<void> {
    this.stopController.stop("emergency_stop");
    this.approvals.stop();
    await this.desktopTransport.emergencyStop("emergency_stop");
    await this.stopBrowserSession();
  }

  private async resolveOperationGrant(
    request: OperationRequest,
  ): Promise<
    | { readonly kind: "allow"; readonly grant?: OperationGrant }
    | { readonly kind: "deny"; readonly reason: string }
  > {
    const decision = this.approvals.evaluateOperation(request);
    if (decision.kind === "deny") {
      return { kind: "deny", reason: decision.reason };
    }
    if (decision.kind === "allow") {
      return { kind: "allow" };
    }
    if (this.approvalPrompt === null) {
      return { kind: "deny", reason: "approval_ui_unavailable" };
    }
    const outcome = await promptOperationApproval(this.approvalPrompt, this.approvals, request);
    if (outcome.kind !== "granted") {
      return { kind: "deny", reason: outcome.reason };
    }
    return { kind: "allow", grant: outcome.grant };
  }

  private throwOnOperationResult(result: OperationResult<unknown>): void {
    if (result.kind === "ok") {
      return;
    }
    if (result.kind === "unknown") {
      throw new IpcError("native_error", result.message ?? "operation result is unknown");
    }
    const detail = result.message ?? result.detail ?? result.reason;
    switch (result.reason) {
      case "stopped":
      case "no_active_session":
      case "session_stopped":
        throw new IpcError("stopped", detail);
      case "stale_observation":
        throw new IpcError("stale_observation", detail);
      case "stale_target":
        throw new IpcError("stale_target", detail);
      case "target_mismatch":
      case "session_mismatch":
        throw new IpcError("target_mismatch", detail);
      case "duplicate_operation":
        throw new IpcError("duplicate_command", detail);
      default:
        throw new IpcError("operation_denied", detail);
    }
  }

  private async ensureBrowserSession(): Promise<BrowserSession> {
    if (this.stopController.isStopped || this.approvals.snapshot().stopped) {
      throw new IpcError("stopped", "operations are stopped; run /skydive start to resume");
    }
    const existing = this.browserSession;
    if (existing !== null && existing.currentState === "running") {
      return existing;
    }
    if (existing !== null && existing.currentState === "stopped") {
      this.browserSession = null;
    }
    if (this.browserStarting !== null) {
      return this.browserStarting;
    }
    const session = this.createBrowserSession();
    this.browserSession = session;
    const starting = (async () => {
      const outcome = await session.start();
      if (outcome.kind !== "ok") {
        this.browserSession = null;
        throw browserBlockedError(
          outcome.reason,
          outcome.message === undefined
            ? "browser failed to start"
            : `browser failed to start: ${outcome.message}`,
        );
      }
      return session;
    })();
    this.browserStarting = starting;
    try {
      return await starting;
    } finally {
      this.browserStarting = null;
    }
  }

  private createBrowserSession(): BrowserSession {
    if (this.runtimeOptions.browserFactory !== undefined) {
      return this.runtimeOptions.browserFactory();
    }
    const baseDir =
      this.runtimeOptions.browserProfileBaseDir ??
      join(homedir(), ".pi-skydive", "browser-profiles");
    return new BrowserSession({
      driver: new PlaywrightBrowserDriver(),
      profileBaseDir: baseDir,
      profileId: "default",
      inputEnabled: true,
      stop: this.stopController,
      authorizer: async () => ({ kind: "allow" }),
    });
  }

  private async findBrowserTab(session: BrowserSession, tabId: string): Promise<TabInfo> {
    const listed = await session.listTabs();
    if (listed.kind !== "ok") {
      throw browserBlockedError(listed.reason, listed.message);
    }
    const tab = listed.value.find((entry) => entry.tabId === tabId);
    if (tab === undefined) {
      throw new IpcError("target_mismatch", `browser tab ${tabId} was not found`);
    }
    return tab;
  }

  private async requestTargetApproval(target: TargetDescriptor): Promise<boolean> {
    const request: OperationRequest = {
      kind: "normal",
      target,
      origin: "user",
      withinRequestScope: true,
      draft: false,
      guidanceOnly: false,
    };
    const decision = this.approvals.evaluateOperation(request);
    if (decision.kind === "deny") {
      return false;
    }
    if (decision.kind !== "allow") {
      if (this.approvalPrompt === null) {
        return false;
      }
      const outcome = await promptOperationApproval(this.approvalPrompt, this.approvals, request);
      if (outcome.kind !== "granted") {
        return false;
      }
      if (!this.approvals.authorizeOperation(request, outcome.grant)) {
        return false;
      }
    }
    const destination = this.destination;
    if (destination === null) {
      return true;
    }
    const sendDecision = this.approvals.evaluateSend({ destination, target });
    if (sendDecision.kind === "allow") {
      return true;
    }
    if (sendDecision.kind === "deny") {
      return false;
    }
    if (this.approvalPrompt === null) {
      return false;
    }
    const sendOutcome = await promptSendPermission(this.approvalPrompt, this.approvals, {
      destination,
      target,
    });
    return sendOutcome.kind === "granted";
  }

  private async performStop(): Promise<void> {
    const session = this.session;
    if (session !== null && session.state === "ready") {
      try {
        await session.sendCommand({ commandId: randomUUID(), kind: "shutdown" });
      } catch {
        // The helper may already be gone; process cleanup below still runs.
      }
    }
    session?.stop("extension_stop");
    this.session = null;
    this.lastObservation = null;
    this.targetVersions.clear();
    this.stopController.stop("user_stop");
    this.approvals.stop();
    await this.stopBrowserSession();
    await this.releaseNativeProcess();
  }

  private async stopBrowserSession(): Promise<void> {
    const browser = this.browserSession;
    this.browserSession = null;
    this.browserStarting = null;
    if (browser !== null) {
      await browser.stop();
    }
  }

  private async releaseNativeProcess(): Promise<void> {
    const native = this.nativeProcess;
    this.nativeProcess = null;
    if (native === null) {
      return;
    }
    await terminateProcess(native.child);
  }
}
