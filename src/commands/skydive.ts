import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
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
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "../approval/types";
import { PlaywrightBrowserDriver } from "../browser/playwright-driver";
import { BrowserSession } from "../browser/session";
import { siteForUrl } from "../browser/targets";
import type {
  BrowserAuthorizationDecision,
  BrowserAuthorizationRequest,
  BrowserOutcome,
  DomNode,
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
import type { DesktopAction } from "../desktop/types";
import type { ListWindowsData, ObservationData, UiElement } from "../ipc/protocol";
import { IpcError, IpcSession } from "../ipc/session";
import { executionContextFromSession, operationExpectationFromSession } from "../operation/context";
import { OperationGate } from "../operation/gate";
import { StopController, type StopReason } from "../operation/stop";
import type { OperationResult } from "../operation/types";
import {
  type NativeProcess,
  resolveNativeBinaryInfo,
  spawnNativeProcess,
  terminateProcess,
} from "../runtime/native-process";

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

export type BrowserActInput =
  | { readonly action: "navigate"; readonly tabId: string; readonly url: string }
  | {
      readonly action: "click";
      readonly tabId: string;
      readonly nodeId: string;
      readonly sceneRevision: number;
      readonly button?: "left" | "right" | "middle";
      readonly count?: 1 | 2 | 3;
      readonly important?: boolean;
    }
  | {
      readonly action: "fill";
      readonly tabId: string;
      readonly fieldId: string;
      readonly value: string;
      readonly sceneRevision?: number;
    }
  | {
      readonly action: "check";
      readonly tabId: string;
      readonly fieldId: string;
      readonly checked: boolean;
      readonly sceneRevision?: number;
    }
  | {
      readonly action: "select";
      readonly tabId: string;
      readonly fieldId: string;
      readonly value: string;
      readonly sceneRevision?: number;
    }
  | {
      readonly action: "upload";
      readonly tabId: string;
      readonly fieldId: string;
      readonly filePath: string;
      readonly sceneRevision?: number;
    }
  | { readonly action: "cancel_download"; readonly downloadId: string };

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
  act(action: DesktopAction): Promise<void>;
  browserTabs(input: BrowserTabsInput): Promise<BrowserTabsResult>;
  browserObserve(input: BrowserObserveInput): Promise<BrowserObserveResult>;
  browserAct(input: BrowserActInput): Promise<void>;
  stopOperations(): Promise<void>;
}

function errorMessage(error: unknown): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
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

function parseTargetHwnd(targetId: string): number | undefined {
  if (!targetId.startsWith("window:")) {
    return undefined;
  }
  const hwnd = Number.parseInt(targetId.slice("window:".length), 10);
  return Number.isSafeInteger(hwnd) && hwnd > 0 ? hwnd : undefined;
}

function imageHash(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function windowTargetDescriptor(targetId: string): TargetDescriptor {
  return { kind: "window", targetId, openedByTask: false };
}

function formatWindowLine(window: ListWindowsData["windows"][number]): string {
  return `${window.target_id} pid=${window.pid} "${window.title}" ${window.bounds.width}x${window.bounds.height}@${window.bounds.x},${window.bounds.y} scale=${window.scale_percent}%`;
}

function formatElementLine(element: UiElement): string {
  const flags = [element.actionable ? "actionable" : "static"];
  if (!element.enabled) {
    flags.push("disabled");
  }
  const value =
    element.value === undefined || element.value.length === 0 ? "" : ` value="${element.value}"`;
  return `${element.element_id} [${element.role}] "${element.name}"${value} ${element.bounds.width}x${element.bounds.height}@${element.bounds.x},${element.bounds.y} ${flags.join(" ")}`;
}

function formatWindows(data: ListWindowsData): string {
  if (data.windows.length === 0) {
    return "No visible top-level windows were found.";
  }
  return data.windows.map(formatWindowLine).join("\n");
}

function formatObservation(observation: ObservationData): string {
  const uiaError = observation.uia_error === undefined ? "" : ` uia_error=${observation.uia_error}`;
  const header = `Window "${observation.window.title}" (${observation.target_id}) observation_id=${observation.observation_id} uia_source=${observation.uia_source}${uiaError} elements=${observation.elements.length}`;
  if (observation.elements.length === 0) {
    return `${header}\nNo UI elements were observed.`;
  }
  return `${header}\n${observation.elements.map(formatElementLine).join("\n")}`;
}

function toolFailure(tool: string, error: unknown): ToolTextResult {
  const message = errorMessage(error);
  return {
    content: [{ type: "text", text: `${tool} failed: ${message}` }],
    details: { ok: false, tool, error: message },
    isError: true,
  };
}

interface ToolTextResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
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
  private readonly desktopTransport: DesktopInputTransport;
  private readonly desktopBackend: DesktopInputBackend;
  private browserSession: BrowserSession | null = null;
  private browserStarting: Promise<BrowserSession> | null = null;
  readonly approvals = new ApprovalController();

  constructor(
    private notify: Notify = () => {},
    private readonly runtimeOptions: SkydiveRuntimeOptions = {},
  ) {
    this.gate = new OperationGate({
      approvals: this.approvals,
      stop: this.stopController,
      context: () => executionContextFromSession(this.session, this.stopController),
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

  async act(action: DesktopAction): Promise<void> {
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
    const request = this.desktopOperationRequest(action, observation);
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

  async browserTabs(input: BrowserTabsInput): Promise<BrowserTabsResult> {
    const session = await this.ensureBrowserSession();
    switch (input.action) {
      case "list": {
        const result = await session.listTabs();
        if (result.kind !== "ok") {
          throw browserBlockedError(result.reason, result.message);
        }
        return { tabs: result.value };
      }
      case "open": {
        const result = await session.openTab(input.url);
        if (result.kind !== "ok") {
          throw browserBlockedError(result.reason, result.message);
        }
        return { tab: result.value };
      }
      case "close": {
        const result = await session.closeTab(input.tabId);
        if (result.kind !== "ok") {
          throw browserBlockedError(result.reason, result.message);
        }
        return {};
      }
      case "activate": {
        const result = await session.activateTab(input.tabId);
        if (result.kind !== "ok") {
          throw browserBlockedError(result.reason, result.message);
        }
        return {};
      }
    }
  }

  async browserObserve(input: BrowserObserveInput): Promise<BrowserObserveResult> {
    const session = await this.ensureBrowserSession();
    if (input.action === "list_downloads") {
      const listed = await session.listDownloads();
      if (listed.kind !== "ok") {
        throw browserBlockedError(listed.reason, listed.message);
      }
      return { kind: "list_downloads", downloads: listed.value };
    }
    const tab = await this.findBrowserTab(session, input.tabId);
    const approved = await this.requestTargetApproval(tabTargetDescriptor(tab));
    if (!approved) {
      throw new IpcError("target_mismatch", "target change was not approved");
    }
    if (input.action === "snapshot") {
      const result = await session.snapshot(input.tabId);
      if (result.kind !== "ok") {
        throw browserBlockedError(result.reason, result.message);
      }
      return { kind: "snapshot", snapshot: result.value, tab };
    }
    const result = await session.listFields(input.tabId);
    if (result.kind !== "ok") {
      throw browserBlockedError(result.reason, result.message);
    }
    return { kind: "list_fields", fields: result.value, tab };
  }

  async browserAct(input: BrowserActInput): Promise<void> {
    const session = await this.ensureBrowserSession();
    if (input.action !== "cancel_download") {
      const tab = await this.findBrowserTab(session, input.tabId);
      const approved = await this.requestTargetApproval(tabTargetDescriptor(tab));
      if (!approved) {
        throw new IpcError("target_mismatch", "target change was not approved");
      }
    }
    let outcome: BrowserOutcome;
    switch (input.action) {
      case "navigate":
        outcome = await session.navigate(input.tabId, input.url);
        break;
      case "click":
        outcome = await session.clickElement({
          tabId: input.tabId,
          nodeId: input.nodeId,
          sceneRevision: input.sceneRevision,
          ...(input.button === undefined ? {} : { button: input.button }),
          ...(input.count === undefined ? {} : { count: input.count }),
          ...(input.important === undefined ? {} : { important: input.important }),
        });
        break;
      case "fill":
        outcome = await session.fillField({
          tabId: input.tabId,
          fieldId: input.fieldId,
          value: input.value,
          ...(input.sceneRevision === undefined ? {} : { sceneRevision: input.sceneRevision }),
        });
        break;
      case "check":
        outcome = await session.setChecked({
          tabId: input.tabId,
          fieldId: input.fieldId,
          checked: input.checked,
          ...(input.sceneRevision === undefined ? {} : { sceneRevision: input.sceneRevision }),
        });
        break;
      case "select":
        outcome = await session.selectOption({
          tabId: input.tabId,
          fieldId: input.fieldId,
          value: input.value,
          ...(input.sceneRevision === undefined ? {} : { sceneRevision: input.sceneRevision }),
        });
        break;
      case "upload":
        outcome = await session.uploadFile({
          tabId: input.tabId,
          fieldId: input.fieldId,
          filePath: input.filePath,
          ...(input.sceneRevision === undefined ? {} : { sceneRevision: input.sceneRevision }),
        });
        break;
      case "cancel_download":
        outcome = await session.cancelDownload(input.downloadId);
        break;
    }
    if (outcome.kind !== "ok") {
      throw browserBlockedError(outcome.reason, outcome.message);
    }
  }

  async stopOperations(): Promise<void> {
    this.stopController.stop("emergency_stop");
    this.approvals.stop();
    await this.desktopTransport.emergencyStop("emergency_stop");
    await this.stopBrowserSession();
  }

  private desktopOperationRequest(
    action: DesktopAction,
    observation: ObservationData,
  ): OperationRequest {
    const elementId = "elementId" in action ? action.elementId : undefined;
    return {
      kind: "normal",
      target: windowTargetDescriptor(observation.target_id),
      origin: "user",
      withinRequestScope: true,
      draft: false,
      guidanceOnly: false,
      observationId: observation.observation_id,
      ...(elementId === undefined ? {} : { elementId }),
    };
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
      authorizer: (request) => this.authorizeBrowser(request),
    });
  }

  private async authorizeBrowser(
    request: BrowserAuthorizationRequest,
  ): Promise<BrowserAuthorizationDecision> {
    const site = request.tab === null ? siteForUrl(request.url ?? "") : siteForUrl(request.tab.url);
    const target: TargetDescriptor =
      request.tab === null
        ? {
            kind: "tab",
            targetId: `browser:${site.length > 0 ? site : "new"}`,
            site,
            openedByTask: true,
          }
        : tabTargetDescriptor(request.tab);
    const operationRequest: OperationRequest = {
      kind: request.important ? "unknown" : "normal",
      target,
      origin: "user",
      withinRequestScope: !request.external,
      draft: false,
      guidanceOnly: false,
    };
    const resolved = await this.resolveOperationGrant(operationRequest);
    if (resolved.kind === "deny") {
      return { kind: "blocked", reason: resolved.reason };
    }
    if (resolved.grant !== undefined) {
      if (!this.approvals.authorizeOperation(operationRequest, resolved.grant)) {
        return { kind: "blocked", reason: "approval_invalid" };
      }
    }
    return { kind: "allow" };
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

interface DesktopToolSpec<TParams extends TSchema> {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: TParams;
  run(params: Static<TParams>): Promise<ToolTextResult>;
}

export interface DesktopToolRegistrar {
  registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = unknown>(
    tool: ToolDefinition<TParams, TDetails, TState>,
  ): void;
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
const ActParams = Type.Object({
  action: Type.Union([
    Type.Literal("mouse_move"),
    Type.Literal("click"),
    Type.Literal("element_click"),
    Type.Literal("drag"),
    Type.Literal("scroll"),
    Type.Literal("text"),
    Type.Literal("key"),
    Type.Literal("window_focus"),
    Type.Literal("window_move"),
    Type.Literal("window_resize"),
  ]),
  x: Type.Optional(Type.Integer()),
  y: Type.Optional(Type.Integer()),
  element_id: Type.Optional(Type.String({ minLength: 1 })),
  button: Type.Optional(
    Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")]),
  ),
  count: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)])),
  from_x: Type.Optional(Type.Integer()),
  from_y: Type.Optional(Type.Integer()),
  to_x: Type.Optional(Type.Integer()),
  to_y: Type.Optional(Type.Integer()),
  direction: Type.Optional(Type.Union([Type.Literal("vertical"), Type.Literal("horizontal")])),
  amount: Type.Optional(Type.Integer()),
  text: Type.Optional(Type.String()),
  keys: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  width: Type.Optional(Type.Integer({ minimum: 1 })),
  height: Type.Optional(Type.Integer({ minimum: 1 })),
});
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
const BrowserActParams = Type.Object({
  action: Type.Union([
    Type.Literal("navigate"),
    Type.Literal("click"),
    Type.Literal("fill"),
    Type.Literal("check"),
    Type.Literal("select"),
    Type.Literal("upload"),
    Type.Literal("cancel_download"),
  ]),
  tab_id: Type.Optional(Type.String({ minLength: 1 })),
  url: Type.Optional(Type.String({ minLength: 1 })),
  node_id: Type.Optional(Type.String({ minLength: 1 })),
  scene_revision: Type.Optional(Type.Integer({ minimum: 0 })),
  field_id: Type.Optional(Type.String({ minLength: 1 })),
  value: Type.Optional(Type.String()),
  checked: Type.Optional(Type.Boolean()),
  file_path: Type.Optional(Type.String({ minLength: 1 })),
  important: Type.Optional(Type.Boolean()),
  button: Type.Optional(
    Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("middle")]),
  ),
  count: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)])),
  download_id: Type.Optional(Type.String({ minLength: 1 })),
});
const StopParams = Type.Object({});

function requiredNumber(value: number | undefined, name: string): number {
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function requiredString(value: string | undefined, name: string): string {
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function hasPoint(params: Static<typeof ActParams>): boolean {
  return params.x !== undefined && params.y !== undefined;
}

function desktopActionFromParams(params: Static<typeof ActParams>): DesktopAction {
  const point = {
    ...(params.x === undefined ? {} : { x: params.x }),
    ...(params.y === undefined ? {} : { y: params.y }),
    ...(params.element_id === undefined ? {} : { elementId: params.element_id }),
  };
  switch (params.action) {
    case "mouse_move":
      if (!hasPoint(params) && params.element_id === undefined) {
        throw new Error("mouse_move requires x and y or element_id");
      }
      return { kind: "mouse_move", ...point };
    case "click":
    case "element_click":
      if (!hasPoint(params) && params.element_id === undefined) {
        throw new Error("click requires x and y or element_id");
      }
      if (params.action === "element_click" && params.element_id === undefined) {
        throw new Error("element_click requires element_id");
      }
      return {
        kind: "click",
        ...point,
        ...(params.button === undefined ? {} : { button: params.button }),
        ...(params.count === undefined ? {} : { count: params.count }),
      };
    case "drag":
      return {
        kind: "drag",
        fromX: requiredNumber(params.from_x, "from_x"),
        fromY: requiredNumber(params.from_y, "from_y"),
        toX: requiredNumber(params.to_x, "to_x"),
        toY: requiredNumber(params.to_y, "to_y"),
        ...(params.button === undefined ? {} : { button: params.button }),
      };
    case "scroll":
      return {
        kind: "scroll",
        ...point,
        direction: params.direction ?? "vertical",
        amount: requiredNumber(params.amount, "amount"),
      };
    case "text":
      return { kind: "text", text: requiredString(params.text, "text") };
    case "key": {
      if (params.keys === undefined || params.keys.length === 0) {
        throw new Error("keys is required");
      }
      return { kind: "key", keys: params.keys };
    }
    case "window_focus":
      return { kind: "window_focus" };
    case "window_move":
      return {
        kind: "window_move",
        x: requiredNumber(params.x, "x"),
        y: requiredNumber(params.y, "y"),
      };
    case "window_resize":
      return {
        kind: "window_resize",
        width: requiredNumber(params.width, "width"),
        height: requiredNumber(params.height, "height"),
      };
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
  const sceneRevision = params.scene_revision;
  switch (params.action) {
    case "navigate":
      return {
        action: "navigate",
        tabId: requiredString(params.tab_id, "tab_id"),
        url: requiredString(params.url, "url"),
      };
    case "click":
      return {
        action: "click",
        tabId: requiredString(params.tab_id, "tab_id"),
        nodeId: requiredString(params.node_id, "node_id"),
        sceneRevision: requiredNumber(sceneRevision, "scene_revision"),
        ...(params.button === undefined ? {} : { button: params.button }),
        ...(params.count === undefined ? {} : { count: params.count }),
        ...(params.important === undefined ? {} : { important: params.important }),
      };
    case "fill":
      return {
        action: "fill",
        tabId: requiredString(params.tab_id, "tab_id"),
        fieldId: requiredString(params.field_id, "field_id"),
        value: requiredString(params.value, "value"),
        ...(sceneRevision === undefined ? {} : { sceneRevision }),
      };
    case "check":
      if (params.checked === undefined) {
        throw new Error("checked is required");
      }
      return {
        action: "check",
        tabId: requiredString(params.tab_id, "tab_id"),
        fieldId: requiredString(params.field_id, "field_id"),
        checked: params.checked,
        ...(sceneRevision === undefined ? {} : { sceneRevision }),
      };
    case "select":
      return {
        action: "select",
        tabId: requiredString(params.tab_id, "tab_id"),
        fieldId: requiredString(params.field_id, "field_id"),
        value: requiredString(params.value, "value"),
        ...(sceneRevision === undefined ? {} : { sceneRevision }),
      };
    case "upload":
      return {
        action: "upload",
        tabId: requiredString(params.tab_id, "tab_id"),
        fieldId: requiredString(params.field_id, "field_id"),
        filePath: requiredString(params.file_path, "file_path"),
        ...(sceneRevision === undefined ? {} : { sceneRevision }),
      };
    case "cancel_download":
      return {
        action: "cancel_download",
        downloadId: requiredString(params.download_id, "download_id"),
      };
  }
}

function formatTabLine(tab: TabInfo): string {
  return `${tab.tabId} url="${tab.url}" title="${tab.title}" openedByTask=${tab.openedByTask}`;
}

function formatTabs(tabs: readonly TabInfo[]): string {
  if (tabs.length === 0) {
    return "No browser tabs are open.";
  }
  return tabs.map(formatTabLine).join("\n");
}

const INTERACTIVE_TAGS: ReadonlySet<string> = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "label",
]);

function formatDomNodes(dom: DomNode, depth = 0, lines: string[] = []): string[] {
  if (lines.length >= 200) {
    return lines;
  }
  const attributes = dom.attributes;
  const interactive = INTERACTIVE_TAGS.has(dom.tagName) || attributes.role !== undefined;
  if (dom.tagName !== "#text" && interactive) {
    const parts = [`${dom.nodeId} <${dom.tagName}>`];
    for (const key of ["id", "name", "type", "role", "aria-label", "placeholder", "href"]) {
      const value = attributes[key];
      if (value !== undefined && value.length > 0) {
        parts.push(`${key}="${value}"`);
      }
    }
    const text = dom.children
      .filter((child) => child.tagName === "#text" && child.text !== undefined)
      .map((child) => child.text)
      .join(" ");
    if (text.length > 0) {
      parts.push(`text="${text.slice(0, 80)}"`);
    }
    lines.push(`${"  ".repeat(depth)}${parts.join(" ")}`);
  }
  for (const child of dom.children) {
    formatDomNodes(child, depth + 1, lines);
  }
  return lines;
}

function formatBrowserObserve(result: BrowserObserveResult): string {
  switch (result.kind) {
    case "snapshot": {
      const header = `Page "${result.snapshot.title}" (${result.snapshot.url}) tab=${result.tab.tabId} scene_revision=${result.snapshot.sceneRevision}`;
      const lines = formatDomNodes(result.snapshot.dom);
      return lines.length === 0
        ? `${header}\nNo interactive DOM nodes were found.`
        : `${header}\n${lines.join("\n")}`;
    }
    case "list_fields":
      if (result.fields.length === 0) {
        return "No form fields were found.";
      }
      return result.fields
        .map((field) => {
          const value = field.value === undefined ? "" : ` value="${field.value}"`;
          const options =
            field.options === undefined ? "" : ` options=${JSON.stringify(field.options)}`;
          return `${field.fieldId} [${field.type}] "${field.label}" required=${field.required}${value}${options}`;
        })
        .join("\n");
    case "list_downloads":
      if (result.downloads.length === 0) {
        return "No downloads were recorded.";
      }
      return result.downloads
        .map((download) => {
          const path = download.filePath === undefined ? "" : ` path="${download.filePath}"`;
          return `${download.downloadId} ${download.state} url="${download.url}" filename="${download.suggestedFilename}"${path}`;
        })
        .join("\n");
  }
}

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
        await runtime.act(action);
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

export interface DesktopToolContextLike {
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
  model?: { readonly provider: string; readonly id: string } | undefined;
}

function registerToolSpec<TParams extends TSchema>(
  pi: DesktopToolRegistrar,
  spec: DesktopToolSpec<TParams>,
  onContext?: (ctx: DesktopToolContextLike) => void,
): void {
  pi.registerTool<TParams, Record<string, unknown>>({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    promptSnippet: spec.promptSnippet,
    parameters: spec.parameters,
    executionMode: "sequential",
    defaultActive: false,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      onContext?.(ctx);
      return spec.run(params);
    },
  });
}

export function registerDesktopTools(
  pi: DesktopToolRegistrar,
  runtime: SkydiveToolRuntime,
  onContext?: (ctx: DesktopToolContextLike) => void,
): void {
  const specs = createDesktopToolSpecs(runtime);
  const operations = createOperationToolSpecs(runtime);
  registerToolSpec(pi, specs.windows, onContext);
  registerToolSpec(pi, specs.observe, onContext);
  registerToolSpec(pi, specs.showHud, onContext);
  registerToolSpec(pi, specs.clearHud, onContext);
  registerToolSpec(pi, operations.act, onContext);
  registerToolSpec(pi, operations.browserTabs, onContext);
  registerToolSpec(pi, operations.browserObserve, onContext);
  registerToolSpec(pi, operations.browserAct, onContext);
  registerToolSpec(pi, operations.stop, onContext);
}
