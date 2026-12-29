import { createHash, randomUUID } from "node:crypto";
import { stripDisallowedImages } from "../approval/context";
import { ApprovalController } from "../approval/controller";
import {
  type ApprovalPromptUi,
  promptOperationApproval,
  promptSendPermission,
} from "../approval/prompt";
import type {
  ApprovalMode,
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "../approval/types";
import type { BrowserSession } from "../browser/session";
import {
  DesktopInputBackend,
  type DesktopInputTransport,
  IpcDesktopInputTransport,
} from "../desktop/input";
import { type DesktopOperationOptions, desktopOperationRequest } from "../desktop/operation";
import type { DesktopAction } from "../desktop/types";
import type {
  AudioDevicesData,
  ListWindowsData,
  ObservationData,
  SpeakData,
  SpeechStatusData,
  VoiceStatusData,
} from "../ipc/protocol";
import { IpcError, IpcSession } from "../ipc/session";
import { executionContextFromSession, operationExpectationFromSession } from "../operation/context";
import { OperationGate } from "../operation/gate";
import { StopController, type StopReason } from "../operation/stop";
import type { ExecutionContext, OperationCommand } from "../operation/types";
import {
  type SpeechFinalOutcome,
  type SpeechStartedOutcome,
  VoiceInterruptionController,
  type VoiceSessionState,
  VoiceUtteranceGenerations,
} from "../voice/interruption";
import { resolveSpeechConfigFromEnvironment } from "../voice/speech-config";
import {
  type BrowserActInput,
  type BrowserObserveInput,
  type BrowserObserveResult,
  BrowserOperations,
  type BrowserTabsInput,
  type BrowserTabsResult,
} from "./browser-operations";
import { errorMessage } from "./errors";
import { type NativeProcess, spawnNativeProcess, terminateProcess } from "./native-process";
import { resolveOperationGrant } from "./operation-grant";
import { throwOnOperationResult } from "./operation-result";

const EXTENSION_VERSION = "0.1.0";

export interface SkydiveStatus {
  state: string;
  sessionId: string | null;
  nativeVersion: string | null;
  interruptGeneration: number;
  lastStop: string | null;
  protocolErrors: readonly string[];
  approvalMode: ApprovalMode;
  voiceState: VoiceSessionState;
  voiceGeneration: number;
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

export type {
  BrowserActBase,
  BrowserActInput,
  BrowserObserveInput,
  BrowserObserveResult,
  BrowserTabsInput,
  BrowserTabsResult,
} from "./browser-operations";

export interface SkydiveRuntimeOptions {
  readonly browserFactory?: () => BrowserSession;
  readonly desktopTransport?: DesktopInputTransport;
  readonly browserProfileBaseDir?: string;
  readonly reobserveWindow?: (hwnd: number) => Promise<void>;
}

export interface SpeechConfigureInput {
  readonly whisperBin?: string;
  readonly whisperModel?: string;
  readonly piperJaBin?: string;
  readonly piperJaModel?: string;
  readonly piperJaConfig?: string;
  readonly piperEnBin?: string;
  readonly piperEnModel?: string;
  readonly piperEnConfig?: string;
  readonly appdataDir?: string;
  readonly recognitionLanguage?: "ja" | "en" | "auto";
  readonly outputLanguage?: "ja" | "en";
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
  private readonly voiceController = new VoiceInterruptionController();
  private readonly voiceUtteranceGenerations = new VoiceUtteranceGenerations();
  private readonly gate: OperationGate;
  private readonly browserOperations: BrowserOperations;
  private readonly desktopTransport: DesktopInputTransport;
  private readonly desktopBackend: DesktopInputBackend;
  private readonly reobserveWindow: (hwnd: number) => Promise<void>;
  private interruptedTargetHwnd: number | null = null;
  private lastBrowserTabId: string | null = null;
  private interruptedBrowserTabId: string | null = null;
  private speechConfig: SpeechConfigureInput = {};
  private voiceOutputLanguage: "ja" | "en" = "ja";
  private voiceDeviceId: string | null = null;
  private readonly voiceAecEnabled = true;
  private voiceInstructionHandler: ((text: string, generation: number) => boolean) | null = null;
  readonly approvals = new ApprovalController();

  constructor(
    private notify: Notify = () => {},
    runtimeOptions: SkydiveRuntimeOptions = {},
  ) {
    this.reobserveWindow =
      runtimeOptions.reobserveWindow ?? ((hwnd) => this.observeWindow(hwnd).then(() => undefined));
    this.gate = new OperationGate({
      approvals: this.approvals,
      stop: this.stopController,
      context: (command) => this.operationExecutionContext(command),
      verifySendPermission: (request) => this.sendPermissionAllowed(request),
    });
    this.browserOperations = new BrowserOperations({
      approvals: this.approvals,
      stopController: this.stopController,
      gate: this.gate,
      options: runtimeOptions,
      destination: () => this.destination,
      approvalPrompt: () => this.approvalPrompt,
      piSessionId: () => this.piSessionId,
      requestTargetApproval: (target) => this.requestTargetApproval(target),
    });
    this.desktopTransport =
      runtimeOptions.desktopTransport ??
      new IpcDesktopInputTransport(
        () => this.session,
        () => this.ensureSession(),
      );
    this.desktopBackend = new DesktopInputBackend(this.desktopTransport, () => this.gate.isAborted);
    this.stopController.onStop((reason) => {
      this.voiceController.stop();
      void this.desktopTransport.emergencyStop(reason);
      void this.browserOperations.stop();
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

  get sendDestination(): SendDestination | null {
    return this.destination;
  }

  get approvalUi(): ApprovalPromptUi | null {
    return this.approvalPrompt;
  }

  get currentObservation(): ObservationData | null {
    return this.lastObservation;
  }

  notifyUser(notification: SkydiveNotification): void {
    this.notify(notification);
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
      voiceState: this.voiceController.state,
      voiceGeneration: this.voiceController.generation,
    };
  }

  get voiceState(): VoiceSessionState {
    return this.voiceController.state;
  }

  get voiceGeneration(): number {
    return this.voiceController.generation;
  }

  startVoiceSession(): void {
    if (this.stopController.isStopped) {
      throw new IpcError("stopped", "operations are stopped; run /skydive start to resume");
    }
    this.voiceController.start();
  }

  stopVoiceSession(): void {
    this.voiceController.stop();
  }

  async listAudioDevices(): Promise<AudioDevicesData> {
    const session = await this.ensureSession();
    const result = await session.sendCommand({
      commandId: randomUUID(),
      kind: "audio_devices",
    });
    if (result.kind !== "audio_devices") {
      throw new IpcError(
        "invalid_response",
        "native returned an unexpected audio_devices response",
      );
    }
    return result.data;
  }

  async startVoiceCapture(
    options: { readonly deviceId?: string; readonly aecEnabled?: boolean } = {},
  ): Promise<VoiceStatusData> {
    if (this.stopController.isStopped) {
      throw new IpcError("stopped", "operations are stopped; run /skydive start to resume");
    }
    const session = await this.ensureSession();
    const params: Record<string, unknown> = {};
    if (options.deviceId !== undefined) {
      params.device_id = options.deviceId;
    }
    if (options.aecEnabled !== undefined) {
      params.aec_enabled = options.aecEnabled;
    }
    const result = await session.sendCommand({
      commandId: randomUUID(),
      kind: "voice_start",
      params,
    });
    if (result.kind !== "voice_start") {
      throw new IpcError("invalid_response", "native returned an unexpected voice_start response");
    }
    this.voiceController.start();
    return result.data;
  }

  async stopVoiceCapture(): Promise<VoiceStatusData> {
    const session = this.session;
    let status: VoiceStatusData = { active: false, speaking: false };
    if (session !== null && session.state === "ready") {
      try {
        const result = await session.sendCommand({ commandId: randomUUID(), kind: "voice_stop" });
        if (result.kind === "voice_stop") {
          status = result.data;
        }
      } catch {
        // The helper may already be stopped or gone.
      }
    }
    this.voiceController.stop();
    return status;
  }

  async voiceCaptureStatus(): Promise<VoiceStatusData> {
    const session = await this.ensureSession();
    const result = await session.sendCommand({ commandId: randomUUID(), kind: "voice_status" });
    if (result.kind !== "voice_status") {
      throw new IpcError("invalid_response", "native returned an unexpected voice_status response");
    }
    return result.data;
  }

  handleVoiceAudioError(code: string, message: string): void {
    if (code === "recognition_failed") {
      this.voiceController.recognitionFailed();
      this.notify({
        message: `Skydive recognition failed: ${message}`,
        level: "warning",
      });
      return;
    }
    this.voiceController.stop();
    this.stopController.stop("emergency_stop");
    this.notify({
      message: `Skydive audio stopped (${code}): ${message}`,
      level: "warning",
    });
  }

  handleVoicePlaybackError(message: string): void {
    this.voiceController.responseFailed();
    this.notify({ message: `Skydive speech playback failed: ${message}`, level: "warning" });
  }

  notifyVoiceTurnCompleted(): void {
    this.voiceController.turnCompleted();
  }

  voiceSettings(): {
    readonly outputLanguage: "ja" | "en";
    readonly deviceId: string | null;
    readonly aecEnabled: boolean;
  } {
    return {
      outputLanguage: this.voiceOutputLanguage,
      deviceId: this.voiceDeviceId,
      aecEnabled: this.voiceAecEnabled,
    };
  }

  setVoiceInstructionHandler(
    handler: ((text: string, generation: number) => boolean) | null,
  ): void {
    this.voiceInstructionHandler = handler;
  }

  async startVoiceMode(): Promise<{
    readonly voice: VoiceStatusData;
    readonly speech: SpeechStatusData;
  }> {
    if (this.stopController.isStopped) {
      throw new IpcError("stopped", "operations are stopped; run /skydive start to resume");
    }
    const assetConfig = resolveSpeechConfigFromEnvironment();
    if (assetConfig !== null) {
      await this.configureSpeech({ ...assetConfig, outputLanguage: this.voiceOutputLanguage });
    } else {
      await this.configureSpeech({ outputLanguage: this.voiceOutputLanguage });
    }
    const voice = await this.startVoiceCapture({
      ...(this.voiceDeviceId === null ? {} : { deviceId: this.voiceDeviceId }),
      aecEnabled: this.voiceAecEnabled,
    });
    const speech = await this.speechStatus();
    return { voice, speech };
  }

  async stopVoiceMode(): Promise<VoiceStatusData> {
    return this.stopVoiceCapture();
  }

  async voiceModeStatus(): Promise<{
    readonly voice: VoiceStatusData;
    readonly speech: SpeechStatusData;
  }> {
    const localVoice: VoiceStatusData = { active: false, speaking: false };
    const localSpeech: SpeechStatusData = {
      recognition_ready: false,
      synthesis_ready: false,
      output_language: this.voiceOutputLanguage,
      playback_active: false,
    };
    const session = this.session;
    if (session === null || session.state !== "ready") {
      return { voice: localVoice, speech: localSpeech };
    }
    let voice = localVoice;
    let speech = localSpeech;
    try {
      voice = await this.voiceCaptureStatus();
    } catch {
      voice = localVoice;
    }
    try {
      speech = await this.speechStatus();
    } catch {
      speech = localSpeech;
    }
    return { voice, speech };
  }

  async setVoiceOutputLanguage(language: "ja" | "en"): Promise<SpeechStatusData | null> {
    this.voiceOutputLanguage = language;
    this.speechConfig = { ...this.speechConfig, outputLanguage: language };
    const session = this.session;
    if (session === null || session.state !== "ready") {
      return null;
    }
    return this.configureSpeech({ outputLanguage: language });
  }

  async setVoiceDevice(deviceId: string | null): Promise<VoiceStatusData | null> {
    const devices = await this.listAudioDevices();
    if (deviceId !== null && !devices.inputs.some((device) => device.id === deviceId)) {
      throw new IpcError("invalid_message", `unknown audio device: ${deviceId}`);
    }
    this.voiceDeviceId = deviceId;
    const session = this.session;
    if (session === null || session.state !== "ready" || !this.voiceController.active) {
      return null;
    }
    await this.stopVoiceCapture();
    return this.startVoiceCapture({
      ...(deviceId === null ? {} : { deviceId }),
      aecEnabled: this.voiceAecEnabled,
    });
  }

  async configureSpeech(config: SpeechConfigureInput): Promise<SpeechStatusData> {
    const merged: SpeechConfigureInput = { ...this.speechConfig, ...config };
    this.speechConfig = merged;
    const session = await this.ensureSession();
    const params: Record<string, unknown> = {};
    const assign = (key: string, value: string | undefined): void => {
      if (value !== undefined) {
        params[key] = value;
      }
    };
    assign("whisper_bin", merged.whisperBin);
    assign("whisper_model", merged.whisperModel);
    assign("piper_ja_bin", merged.piperJaBin);
    assign("piper_ja_model", merged.piperJaModel);
    assign("piper_ja_config", merged.piperJaConfig);
    assign("piper_en_bin", merged.piperEnBin);
    assign("piper_en_model", merged.piperEnModel);
    assign("piper_en_config", merged.piperEnConfig);
    assign("appdata_dir", merged.appdataDir);
    assign("recognition_language", merged.recognitionLanguage);
    assign("output_language", merged.outputLanguage);
    const result = await session.sendCommand({
      commandId: randomUUID(),
      kind: "speech_configure",
      params,
    });
    if (result.kind !== "speech_configure") {
      throw new IpcError(
        "invalid_response",
        "native returned an unexpected speech_configure response",
      );
    }
    return result.data;
  }

  async speechStatus(): Promise<SpeechStatusData> {
    const session = await this.ensureSession();
    const result = await session.sendCommand({ commandId: randomUUID(), kind: "speech_status" });
    if (result.kind !== "speech_status") {
      throw new IpcError(
        "invalid_response",
        "native returned an unexpected speech_status response",
      );
    }
    return result.data;
  }

  async speak(text: string, language?: "ja" | "en"): Promise<SpeakData> {
    const session = await this.ensureSession();
    const result = await session.sendCommand({
      commandId: randomUUID(),
      kind: "speak",
      params: language === undefined ? { text } : { text, language },
    });
    if (result.kind !== "speak") {
      throw new IpcError("invalid_response", "native returned an unexpected speak response");
    }
    return result.data;
  }

  async cancelSpeech(): Promise<void> {
    const session = this.session;
    if (session === null || session.state !== "ready") {
      return;
    }
    try {
      await session.sendCommand({ commandId: randomUUID(), kind: "cancel_speech" });
    } catch {
      // The helper may already be stopped or gone.
    }
  }

  notifyVoiceExecuting(): void {
    this.voiceController.instructionConfirmed();
  }

  notifyVoiceSpeaking(): void {
    this.voiceController.responseStarted();
  }

  notifyVoiceResponseFinished(): void {
    this.voiceController.responseFinished();
  }

  async handleVoiceSpeechStarted(utteranceId?: number): Promise<SpeechStartedOutcome> {
    const outcome = this.voiceController.speechStarted();
    if (utteranceId !== undefined) {
      this.voiceUtteranceGenerations.record(utteranceId, outcome.generation);
    }
    if (!outcome.interrupted) {
      return outcome;
    }
    this.interruptedTargetHwnd = this.lastObservation?.window.hwnd ?? null;
    this.interruptedBrowserTabId = this.lastBrowserTabId;
    this.lastObservation = null;
    this.stopController.interrupt("speech_started");
    void this.cancelSpeech();
    const generation = await this.desktopTransport.interrupt("speech_started");
    if (generation !== undefined) {
      this.session?.adoptInterruptGeneration(generation);
    }
    return outcome;
  }

  async handleVoiceSpeechFinal(input: {
    readonly text: string;
    readonly generation: number;
  }): Promise<SpeechFinalOutcome & { readonly reobserved?: boolean }> {
    const outcome = this.voiceController.speechFinal(input);
    if (outcome.kind === "instruction") {
      if (outcome.text.trim().length === 0) {
        return outcome;
      }
      const handler = this.voiceInstructionHandler;
      if (handler !== null && handler(outcome.text, outcome.generation)) {
        this.voiceController.instructionConfirmed();
      }
      return outcome;
    }
    if (outcome.kind !== "correction") {
      return outcome;
    }
    const generation = outcome.generation;
    const hwnd = this.interruptedTargetHwnd;
    const browserTabId = this.interruptedBrowserTabId;
    const hasTarget = hwnd !== null || browserTabId !== null;
    let reobserved = false;
    if (hwnd !== null) {
      try {
        await this.reobserveWindow(hwnd);
        reobserved = true;
      } catch {
        reobserved = false;
      }
    } else if (browserTabId !== null) {
      reobserved = await this.browserOperations.reobserveTab(browserTabId);
    }
    if (generation !== this.voiceGeneration || this.stopController.isStopped) {
      return { ...outcome, reobserved: false };
    }
    if (hasTarget && !reobserved) {
      if (!this.stopController.isInterrupted) {
        this.stopController.interrupt("speech_started");
      }
      this.voiceController.correctionFailed();
      return { ...outcome, reobserved: false };
    }
    const handler = this.voiceInstructionHandler;
    if (handler !== null) {
      const accepted = handler(outcome.text, generation);
      if (generation !== this.voiceGeneration || this.stopController.isStopped) {
        return { ...outcome, reobserved: false };
      }
      if (!accepted) {
        if (!this.stopController.isInterrupted) {
          this.stopController.interrupt("speech_started");
        }
        this.voiceController.correctionFailed();
        return { ...outcome, reobserved };
      }
    }
    this.stopController.resume();
    await this.desktopTransport.resume();
    if (generation !== this.voiceGeneration || this.stopController.isStopped) {
      if (!this.stopController.isStopped && generation !== this.voiceGeneration) {
        this.stopController.interrupt("speech_started");
      }
      return { ...outcome, reobserved: false };
    }
    if (handler !== null) {
      this.voiceController.instructionValidated();
    }
    return { ...outcome, reobserved };
  }

  async resumeVoiceInterruption(): Promise<{ readonly state: VoiceSessionState }> {
    if (this.voiceController.state === "reobserving") {
      this.voiceController.instructionValidated();
    } else {
      this.voiceController.resume();
    }
    this.stopController.resume();
    await this.desktopTransport.resume();
    return { state: this.voiceController.state };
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
      onSpeechStarted: (event) => {
        void this.handleVoiceSpeechStarted(event.utterance_id);
      },
      onSpeechFinal: (event) => {
        const generation = this.voiceUtteranceGenerations.take(event.utterance_id);
        if (generation === undefined) {
          return;
        }
        if (event.text !== undefined) {
          void this.handleVoiceSpeechFinal({ text: event.text, generation });
        }
      },
      onAudioError: (event) => {
        this.handleVoiceAudioError(event.code, event.message);
      },
      onPlaybackStarted: () => {
        this.notifyVoiceSpeaking();
      },
      onPlaybackFinished: () => {
        this.notifyVoiceResponseFinished();
      },
      onPlaybackCancelled: () => {
        this.notifyVoiceResponseFinished();
      },
      onPlaybackError: (event) => {
        this.handleVoicePlaybackError(event.message);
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

  private beginApprovalSession(): void {
    const sessionId = this.piSessionId ?? this.sessionId ?? randomUUID();
    this.stopController.reset();
    this.voiceController.reset();
    this.voiceUtteranceGenerations.clear();
    this.interruptedTargetHwnd = null;
    this.interruptedBrowserTabId = null;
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

  async act(action: DesktopAction, options: DesktopOperationOptions = {}): Promise<void> {
    if (this.stopController.isInterrupted) {
      throw new IpcError("interrupted", "operations are interrupted; wait for the user to resume");
    }
    if (this.voiceController.active) {
      this.voiceController.instructionConfirmed();
    }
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
    const resolved = await resolveOperationGrant(
      this.approvals,
      this.approvalPrompt,
      this.destination,
      request,
    );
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
    throwOnOperationResult(result);
  }

  private sendPermissionAllowed(request: OperationRequest): boolean {
    const destination = this.destination;
    if (destination === null) {
      return true;
    }
    return this.approvals.evaluateSend({ destination, target: request.target }).kind === "allow";
  }

  private operationExecutionContext(command: OperationCommand<unknown>): ExecutionContext {
    if (command.request.target.kind === "tab") {
      return {
        sessionId: this.piSessionId ?? "browser-session",
        targetId: command.request.target.targetId,
        targetVersion: 1,
        observationId: "browser",
        permissionGeneration: this.approvals.currentGeneration,
        interruptGeneration: this.stopController.interruptGeneration,
        stopped: this.stopController.isStopped || this.approvals.snapshot().stopped,
      };
    }
    return executionContextFromSession(this.session, this.stopController);
  }

  async browserTabs(input: BrowserTabsInput): Promise<BrowserTabsResult> {
    const result = await this.browserOperations.browserTabs(input);
    if (result.tab !== undefined) {
      this.lastBrowserTabId = result.tab.tabId;
    }
    return result;
  }

  async browserObserve(input: BrowserObserveInput): Promise<BrowserObserveResult> {
    const result = await this.browserOperations.browserObserve(input);
    if (result.kind !== "list_downloads") {
      this.lastBrowserTabId = result.tab.tabId;
    }
    return result;
  }

  async browserAct(input: BrowserActInput): Promise<void> {
    if (this.stopController.isInterrupted) {
      throw new IpcError("interrupted", "operations are interrupted; wait for the user to resume");
    }
    if (this.voiceController.active) {
      this.voiceController.instructionConfirmed();
    }
    if ("tabId" in input) {
      this.lastBrowserTabId = input.tabId;
    }
    return this.browserOperations.browserAct(input);
  }

  async stopOperations(): Promise<void> {
    this.voiceController.stop();
    this.voiceUtteranceGenerations.clear();
    this.stopController.stop("emergency_stop");
    this.approvals.stop();
    await this.desktopTransport.emergencyStop("emergency_stop");
    await this.browserOperations.stop();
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
    this.interruptedTargetHwnd = null;
    this.interruptedBrowserTabId = null;
    this.lastBrowserTabId = null;
    this.targetVersions.clear();
    this.voiceController.stop();
    this.voiceUtteranceGenerations.clear();
    this.stopController.stop("user_stop");
    this.approvals.stop();
    await this.browserOperations.stop();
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
