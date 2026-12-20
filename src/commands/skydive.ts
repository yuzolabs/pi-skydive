import { randomUUID } from "node:crypto";
import { IpcError, IpcSession } from "../ipc/session";
import {
  type NativeProcess,
  resolveNativeBinary,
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
}

export interface SkydiveNotification {
  message: string;
  level: "info" | "warning" | "error";
}

export type Notify = (notification: SkydiveNotification) => void;

export class SkydiveRuntime {
  private session: IpcSession | null = null;
  private nativeProcess: NativeProcess | null = null;
  private nativeVersion: string | null = null;
  private sessionId: string | null = null;
  private stopping: Promise<void> | null = null;

  constructor(private notify: Notify = () => {}) {}

  setNotify(notify: Notify): void {
    this.notify = notify;
  }

  status(): SkydiveStatus {
    return {
      state: this.session?.state ?? "idle",
      sessionId: this.sessionId,
      nativeVersion: this.nativeVersion,
      interruptGeneration: this.session?.currentInterruptGeneration ?? 0,
      lastStop: this.session?.lastStop?.reason ?? null,
      protocolErrors: this.session?.collectedProtocolErrors ?? [],
    };
  }

  async start(): Promise<SkydiveStatus> {
    await this.stop();
    this.sessionId = randomUUID();
    const native = spawnNativeProcess();
    this.nativeProcess = native;
    const session = new IpcSession(native.transport, {
      sessionId: this.sessionId,
      extensionVersion: EXTENSION_VERSION,
      onStop: () => {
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
      const message = error instanceof Error ? error.message : String(error);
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
      const message = error instanceof IpcError ? `${error.code}: ${error.message}` : String(error);
      this.notify({ message: `Skydive ping failed: ${message}`, level: "error" });
      return false;
    }
  }

  async doctor(): Promise<SkydiveStatus> {
    const status = this.status();
    const binary = resolveNativeBinary();
    this.notify({
      message: [
        `Skydive doctor`,
        `state=${status.state}`,
        `session=${status.sessionId ?? "none"}`,
        `native=${status.nativeVersion ?? "not connected"}`,
        `binary=${binary}`,
        `interrupt_generation=${status.interruptGeneration}`,
        `last_stop=${status.lastStop ?? "none"}`,
        `protocol_errors=${status.protocolErrors.length}`,
      ].join(" "),
      level: "info",
    });
    return status;
  }

  settings(): void {
    this.notify({
      message: "Skydive settings: approval_mode=final_approval voice=off",
      level: "info",
    });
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
  const [subcommand] = args
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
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
    case "settings":
      runtime.settings();
      return;
    default:
      runtime.settings();
      return;
  }
}
