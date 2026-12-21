import { createHash, randomUUID } from "node:crypto";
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
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "../approval/types";
import type { ListWindowsData, ObservationData, UiElement } from "../ipc/protocol";
import { IpcError, IpcSession } from "../ipc/session";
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

export interface DesktopToolRuntime {
  listWindows(): Promise<ListWindowsData>;
  observeWindow(hwnd: number, options?: ObserveOptions): Promise<ObservationData>;
  showHud(options: ShowHudOptions): Promise<void>;
  clearHud(): Promise<void>;
}

function errorMessage(error: unknown): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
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

export class SkydiveRuntime implements DesktopToolRuntime {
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
  readonly approvals = new ApprovalController();

  constructor(private notify: Notify = () => {}) {}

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
      onStop: () => {
        this.lastObservation = null;
        this.targetVersions.clear();
        this.approvals.stop();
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
    this.approvals.beginSession({ sessionId });
  }

  private ensureApprovalSession(): void {
    const snapshot = this.approvals.snapshot();
    if (snapshot.sessionId === null || snapshot.stopped) {
      this.beginApprovalSession();
    }
  }

  private async ensureSession(): Promise<IpcSession> {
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
    this.approvals.stop();
    await this.releaseNativeProcess();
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
  runtime: DesktopToolRuntime,
  onContext?: (ctx: DesktopToolContextLike) => void,
): void {
  const specs = createDesktopToolSpecs(runtime);
  registerToolSpec(pi, specs.windows, onContext);
  registerToolSpec(pi, specs.observe, onContext);
  registerToolSpec(pi, specs.showHud, onContext);
  registerToolSpec(pi, specs.clearHud, onContext);
}
