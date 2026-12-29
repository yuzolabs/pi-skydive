import { randomUUID } from "node:crypto";
import { IpcError, type IpcSession } from "../ipc/session";
import type { OperationGate } from "../operation/gate";
import { StopRequestedError } from "../operation/stop";
import {
  type BackendResult,
  type OperationBackend,
  type OperationCommand,
  OperationFailedError,
  OperationOutcomeUnknownError,
} from "../operation/types";
import type { DesktopAction } from "./types";

export interface DesktopInputTransport {
  execute(action: DesktopAction): Promise<void>;
  emergencyStop(reason: string): Promise<void>;
  interrupt(reason: string): Promise<number | undefined>;
  resume(): Promise<void>;
}

function compactParams(entries: Record<string, unknown>): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) {
      params[key] = value;
    }
  }
  return params;
}

export function desktopActionParams(action: DesktopAction): Record<string, unknown> {
  switch (action.kind) {
    case "mouse_move":
      return compactParams({
        action: "mouse_move",
        x: action.x,
        y: action.y,
        element_id: action.elementId,
      });
    case "click":
      return compactParams({
        action: "click",
        x: action.x,
        y: action.y,
        element_id: action.elementId,
        button: action.button,
        count: action.count,
      });
    case "drag":
      return compactParams({
        action: "drag",
        from_x: action.fromX,
        from_y: action.fromY,
        to_x: action.toX,
        to_y: action.toY,
        button: action.button,
      });
    case "scroll":
      return compactParams({
        action: "scroll",
        x: action.x,
        y: action.y,
        element_id: action.elementId,
        direction: action.direction,
        amount: action.amount,
      });
    case "text":
      return { action: "text", text: action.text };
    case "key":
      return { action: "key", keys: [...action.keys] };
    case "window_focus":
      return { action: "window_focus" };
    case "window_move":
      return { action: "window_move", x: action.x, y: action.y };
    case "window_resize":
      return { action: "window_resize", width: action.width, height: action.height };
    default: {
      const exhaustive: never = action;
      throw new Error(`unsupported desktop action: ${String(exhaustive)}`);
    }
  }
}

export class IpcDesktopInputTransport implements DesktopInputTransport {
  constructor(
    private readonly currentSession: () => IpcSession | null,
    private readonly ensureSession: () => Promise<IpcSession>,
  ) {}

  async execute(action: DesktopAction): Promise<void> {
    const session = await this.ensureSession();
    await session.sendCommand({
      commandId: randomUUID(),
      kind: "desktop_act",
      params: desktopActionParams(action),
    });
  }

  async emergencyStop(reason: string): Promise<void> {
    const session = this.currentSession();
    if (session === null || session.state !== "ready") {
      return;
    }
    try {
      await session.sendCommand({
        commandId: randomUUID(),
        kind: "emergency_stop",
        params: { reason },
      });
    } catch {
      // The helper may already be stopped or gone.
    }
  }

  async interrupt(reason: string): Promise<number | undefined> {
    const session = this.currentSession();
    if (session === null || session.state !== "ready") {
      return undefined;
    }
    try {
      const result = await session.sendCommand({
        commandId: randomUUID(),
        kind: "interrupt",
        params: { reason },
      });
      if (result.kind === "interrupt") {
        session.adoptInterruptGeneration(result.data.interrupt_generation);
        return result.data.interrupt_generation;
      }
    } catch {
      // The helper may already be stopped or gone.
    }
    return undefined;
  }

  async resume(): Promise<void> {
    const session = this.currentSession();
    if (session === null || session.state !== "ready") {
      return;
    }
    try {
      await session.sendCommand({ commandId: randomUUID(), kind: "resume" });
    } catch {
      // The helper may already be stopped or gone.
    }
  }
}

export class DesktopInputBackend implements OperationBackend<DesktopAction, void> {
  constructor(
    private readonly transport: DesktopInputTransport,
    private readonly isStopped: () => boolean = () => false,
  ) {}

  attachToGate(gate: OperationGate): () => void {
    return gate.registerStopHandler((reason) => {
      void this.transport.emergencyStop(reason);
    });
  }

  async execute(command: OperationCommand<DesktopAction>): Promise<BackendResult<void>> {
    if (this.isStopped()) {
      throw new StopRequestedError();
    }
    try {
      await this.transport.execute(command.action);
      return { kind: "completed", value: undefined };
    } catch (error) {
      if (this.isStopped()) {
        throw new StopRequestedError();
      }
      if (error instanceof StopRequestedError) {
        throw error;
      }
      if (error instanceof IpcError) {
        if (error.nativeCode === "stopped") {
          throw new StopRequestedError();
        }
        if (
          error.code === "command_timeout" ||
          error.code === "transport_closed" ||
          error.nativeCode === "transport_closed"
        ) {
          throw new OperationOutcomeUnknownError(error.message);
        }
        throw new OperationFailedError(error.message);
      }
      throw new OperationFailedError(error instanceof Error ? error.message : String(error));
    }
  }
}
