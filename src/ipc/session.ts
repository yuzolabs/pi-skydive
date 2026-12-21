import {
  type AudioDevicesData,
  type AudioErrorEvent,
  type CommandKind,
  type CommandParams,
  type CommandResponse,
  type HelloAckMessage,
  type InterruptData,
  type ListWindowsData,
  type ObservationData,
  type PlaybackCancelledEvent,
  type PlaybackErrorEvent,
  type PlaybackFinishedEvent,
  type PlaybackStartedEvent,
  PROTOCOL_VERSION,
  parseCommandData,
  parseJsonLine,
  parseNativeMessage,
  type SpeakData,
  type SpeechFinalEvent,
  type SpeechStartedEvent,
  type SpeechStatusData,
  type VoiceStatusData,
} from "./protocol";
import { type IpcTransport, sendMessage } from "./transport";

export type IpcErrorCode =
  | "invalid_json"
  | "invalid_message"
  | "protocol_version_mismatch"
  | "handshake_failed"
  | "duplicate_command"
  | "session_mismatch"
  | "stale_generation"
  | "stale_target"
  | "stale_observation"
  | "target_mismatch"
  | "stopped"
  | "transport_closed"
  | "command_timeout"
  | "native_error"
  | "invalid_response"
  | "operation_denied"
  | "interrupted"
  | "paused"
  | "not_ready";

export class IpcError extends Error {
  constructor(
    readonly code: IpcErrorCode,
    message: string,
    readonly nativeCode?: string,
  ) {
    super(message);
    this.name = "IpcError";
  }
}

export interface TargetState {
  targetId: string;
  targetVersion: number;
  observationId: string;
}

export interface CommandInput {
  commandId: string;
  kind: CommandKind;
  params?: CommandParams;
}

export type CommandResult =
  | { commandId: string; status: "ok"; kind: "list_windows"; data: ListWindowsData }
  | { commandId: string; status: "ok"; kind: "observe"; data: ObservationData }
  | { commandId: string; status: "ok"; kind: "interrupt"; data: InterruptData }
  | { commandId: string; status: "ok"; kind: "audio_devices"; data: AudioDevicesData }
  | {
      commandId: string;
      status: "ok";
      kind: "voice_start" | "voice_stop" | "voice_status";
      data: VoiceStatusData;
    }
  | {
      commandId: string;
      status: "ok";
      kind: "speech_configure" | "speech_status";
      data: SpeechStatusData;
    }
  | { commandId: string; status: "ok"; kind: "speak"; data: SpeakData }
  | {
      commandId: string;
      status: "ok";
      kind:
        | "ping"
        | "show_hud"
        | "clear_hud"
        | "desktop_act"
        | "emergency_stop"
        | "resume"
        | "cancel_speech"
        | "shutdown";
    };

export interface IpcSessionOptions {
  sessionId: string;
  extensionVersion: string;
  commandTimeoutMs?: number;
  onStop?: (state: StopState) => void;
  onSpeechStarted?: (event: SpeechStartedEvent) => void;
  onSpeechFinal?: (event: SpeechFinalEvent) => void;
  onAudioError?: (event: AudioErrorEvent) => void;
  onPlaybackStarted?: (event: PlaybackStartedEvent) => void;
  onPlaybackFinished?: (event: PlaybackFinishedEvent) => void;
  onPlaybackCancelled?: (event: PlaybackCancelledEvent) => void;
  onPlaybackError?: (event: PlaybackErrorEvent) => void;
}

type SessionState = "idle" | "connecting" | "ready" | "stopped";

interface PendingCommand {
  kind: CommandKind;
  resolve: (result: CommandResult) => void;
  reject: (error: IpcError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface StopState {
  reason: string;
  interruptGeneration: number;
}

export type { StopState };

export class IpcSession {
  private sessionState: SessionState = "idle";
  private interruptGeneration = 0;
  private permissionGeneration = 0;
  private target: TargetState = {
    targetId: "mock-target",
    targetVersion: 0,
    observationId: "mock-observation",
  };
  private readonly seenCommandIds = new Set<string>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly protocolErrors: string[] = [];
  private stopState: StopState | null = null;
  private helloWaiter: {
    resolve: (ack: HelloAckMessage) => void;
    reject: (error: IpcError) => void;
  } | null = null;

  constructor(
    private readonly transport: IpcTransport,
    private readonly options: IpcSessionOptions,
  ) {
    transport.onLine((line) => this.handleLine(line));
    transport.onClose((reason) => this.handleTransportClose(reason));
  }

  get state(): SessionState {
    return this.sessionState;
  }

  get sessionId(): string {
    return this.options.sessionId;
  }

  get currentInterruptGeneration(): number {
    return this.interruptGeneration;
  }

  get currentPermissionGeneration(): number {
    return this.permissionGeneration;
  }

  get currentTarget(): TargetState {
    return { ...this.target };
  }

  get lastStop(): StopState | null {
    return this.stopState;
  }

  get collectedProtocolErrors(): readonly string[] {
    return this.protocolErrors;
  }

  connect(): Promise<HelloAckMessage> {
    if (this.sessionState !== "idle") {
      return Promise.reject(new IpcError("not_ready", "session is already started"));
    }
    this.sessionState = "connecting";
    const promise = new Promise<HelloAckMessage>((resolve, reject) => {
      this.helloWaiter = { resolve, reject };
    });
    sendMessage(this.transport, {
      type: "hello",
      protocol_version: PROTOCOL_VERSION,
      extension_version: this.options.extensionVersion,
      session_id: this.options.sessionId,
    });
    return promise;
  }

  updateTarget(target: TargetState): void {
    this.target = { ...target };
  }

  advancePermissionGeneration(): number {
    this.permissionGeneration += 1;
    return this.permissionGeneration;
  }

  adoptInterruptGeneration(generation: number): void {
    if (generation > this.interruptGeneration) {
      this.interruptGeneration = generation;
    }
  }

  sendCommand(input: CommandInput): Promise<CommandResult> {
    if (this.sessionState !== "ready") {
      return Promise.reject(
        new IpcError(
          this.stopState === null ? "not_ready" : "stopped",
          this.stopState === null
            ? "session is not ready"
            : `session is stopped: ${this.stopState.reason}`,
        ),
      );
    }
    if (this.seenCommandIds.has(input.commandId)) {
      return Promise.reject(
        new IpcError("duplicate_command", `command ${input.commandId} was already used`),
      );
    }
    this.seenCommandIds.add(input.commandId);
    const timeoutMs = this.options.commandTimeoutMs ?? 5000;
    const promise = new Promise<CommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(input.commandId);
        reject(new IpcError("command_timeout", `command ${input.commandId} timed out`));
      }, timeoutMs);
      this.pending.set(input.commandId, { kind: input.kind, resolve, reject, timer });
    });
    sendMessage(this.transport, {
      type: "command",
      command_id: input.commandId,
      session_id: this.options.sessionId,
      target_id: this.target.targetId,
      target_version: this.target.targetVersion,
      observation_id: this.target.observationId,
      permission_generation: this.permissionGeneration,
      interrupt_generation: this.interruptGeneration,
      kind: input.kind,
      ...(input.params === undefined ? {} : { params: input.params }),
    });
    return promise;
  }

  stop(reason: string): void {
    this.applyStop(reason, this.interruptGeneration + 1);
    this.transport.close();
  }

  private handleLine(line: string): void {
    const parsedJson = parseJsonLine(line);
    if (!parsedJson.ok) {
      this.protocolErrors.push(parsedJson.error);
      return;
    }
    const parsed = parseNativeMessage(parsedJson.value);
    if (!parsed.ok) {
      this.protocolErrors.push(parsed.error);
      return;
    }
    const message = parsed.value;
    switch (message.type) {
      case "hello_ack":
        this.handleHelloAck(message);
        return;
      case "stop":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`stop session mismatch: ${message.session_id}`);
          return;
        }
        this.applyStop(message.reason, message.interrupt_generation);
        return;
      case "response":
        this.handleResponse(message);
        return;
      case "protocol_error":
        this.protocolErrors.push(`${message.code}: ${message.message}`);
        return;
      case "speech_started":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`speech_started session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onSpeechStarted?.(message);
        return;
      case "speech_final":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`speech_final session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onSpeechFinal?.(message);
        return;
      case "audio_error":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`audio_error session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onAudioError?.(message);
        return;
      case "playback_started":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`playback_started session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onPlaybackStarted?.(message);
        return;
      case "playback_finished":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`playback_finished session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onPlaybackFinished?.(message);
        return;
      case "playback_cancelled":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`playback_cancelled session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onPlaybackCancelled?.(message);
        return;
      case "playback_error":
        if (message.session_id !== this.options.sessionId) {
          this.protocolErrors.push(`playback_error session mismatch: ${message.session_id}`);
          return;
        }
        this.options.onPlaybackError?.(message);
        return;
    }
  }

  private handleHelloAck(message: HelloAckMessage): void {
    const waiter = this.helloWaiter;
    this.helloWaiter = null;
    if (message.protocol_version !== PROTOCOL_VERSION) {
      const error = new IpcError(
        "protocol_version_mismatch",
        `native protocol ${message.protocol_version} is incompatible with ${PROTOCOL_VERSION}`,
      );
      this.failHandshake(error);
      waiter?.reject(error);
      return;
    }
    if (message.extension_protocol_version !== PROTOCOL_VERSION) {
      const error = new IpcError(
        "protocol_version_mismatch",
        `native saw extension protocol ${message.extension_protocol_version}`,
      );
      this.failHandshake(error);
      waiter?.reject(error);
      return;
    }
    this.sessionState = "ready";
    waiter?.resolve(message);
  }

  private failHandshake(error: IpcError): void {
    this.stopState = { reason: error.code, interruptGeneration: this.interruptGeneration };
    this.sessionState = "stopped";
    this.rejectAllPending(error);
    this.transport.close();
  }

  private handleResponse(message: CommandResponse): void {
    const pending = this.pending.get(message.command_id);
    if (pending === undefined) {
      this.protocolErrors.push(`response for unknown command ${message.command_id}`);
      return;
    }
    this.pending.delete(message.command_id);
    clearTimeout(pending.timer);
    if (message.status === "ok") {
      const parsed = parseCommandData(pending.kind, message.data);
      if (!parsed.ok) {
        this.protocolErrors.push(parsed.error);
        pending.reject(new IpcError("invalid_response", parsed.error));
        return;
      }
      const value = parsed.value;
      switch (value.kind) {
        case "list_windows":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: "list_windows",
            data: value.data,
          });
          return;
        case "observe":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: "observe",
            data: value.data,
          });
          return;
        case "interrupt":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: "interrupt",
            data: value.data,
          });
          return;
        case "audio_devices":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: "audio_devices",
            data: value.data,
          });
          return;
        case "voice_start":
        case "voice_stop":
        case "voice_status":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: value.kind,
            data: value.data,
          });
          return;
        case "speech_configure":
        case "speech_status":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: value.kind,
            data: value.data,
          });
          return;
        case "speak":
          pending.resolve({
            commandId: message.command_id,
            status: "ok",
            kind: "speak",
            data: value.data,
          });
          return;
        default:
          pending.resolve({ commandId: message.command_id, status: "ok", kind: value.kind });
          return;
      }
    }
    pending.reject(
      new IpcError(
        "native_error",
        message.error_code === undefined
          ? (message.error_message ?? "native command failed")
          : `${message.error_code}: ${message.error_message ?? ""}`,
        message.error_code,
      ),
    );
  }

  private applyStop(reason: string, interruptGeneration: number): void {
    if (interruptGeneration <= this.interruptGeneration) {
      this.protocolErrors.push(`stale stop generation ${interruptGeneration}`);
      return;
    }
    this.interruptGeneration = interruptGeneration;
    this.permissionGeneration += 1;
    this.stopState = { reason, interruptGeneration };
    this.sessionState = "stopped";
    this.rejectAllPending(new IpcError("stopped", `session stopped: ${reason}`));
    this.options.onStop?.(this.stopState);
  }

  private handleTransportClose(reason: string): void {
    if (this.sessionState === "stopped") {
      return;
    }
    this.applyStop("transport_closed", this.interruptGeneration + 1);
    this.protocolErrors.push(reason);
    this.helloWaiter?.reject(new IpcError("transport_closed", reason));
    this.helloWaiter = null;
  }

  private rejectAllPending(error: IpcError): void {
    for (const [commandId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(commandId);
    }
  }
}
