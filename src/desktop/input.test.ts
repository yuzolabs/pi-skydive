import { describe, expect, test } from "bun:test";
import { ApprovalController } from "../approval/controller";

import type { OperationRequest, TargetDescriptor } from "../approval/types";

import { IpcError } from "../ipc/session";
import { OperationGate } from "../operation/gate";
import { StopController, StopRequestedError } from "../operation/stop";
import {
  type ExecutionContext,
  OperationFailedError,
  OperationOutcomeUnknownError,
} from "../operation/types";
import { DesktopInputBackend, type DesktopInputTransport, desktopActionParams } from "./input";
import type { DesktopAction } from "./types";

const target: TargetDescriptor = { kind: "window", targetId: "window:10", openedByTask: false };

class FakeTransport implements DesktopInputTransport {
  readonly executed: DesktopAction[] = [];
  readonly stops: string[] = [];
  error: unknown = null;

  async execute(action: DesktopAction): Promise<void> {
    this.executed.push(action);
    if (this.error !== null) {
      throw this.error;
    }
  }

  async emergencyStop(reason: string): Promise<void> {
    this.stops.push(reason);
  }

  async interrupt(): Promise<number | undefined> {
    return undefined;
  }

  async resume(): Promise<void> {}
}

function context(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    sessionId: overrides.sessionId ?? "session-1",
    targetId: overrides.targetId ?? "window:10",
    targetVersion: overrides.targetVersion ?? 1,
    observationId: overrides.observationId ?? "obs-1",
    permissionGeneration: overrides.permissionGeneration ?? 0,
    interruptGeneration: overrides.interruptGeneration ?? 0,
    stopped: overrides.stopped ?? false,
  };
}

function request(kind: OperationRequest["kind"] = "normal"): OperationRequest {
  return {
    kind,
    target,
    origin: "user",
    withinRequestScope: true,
    draft: false,
    guidanceOnly: false,
    observationId: "obs-1",
    elementId: "el-1",
  };
}

describe("desktopActionParams", () => {
  test("maps pointer and element actions to native params", () => {
    expect(desktopActionParams({ kind: "mouse_move", elementId: "el-1" })).toEqual({
      action: "mouse_move",
      element_id: "el-1",
    });
    expect(
      desktopActionParams({
        kind: "click",
        x: 10,
        y: 20,
        button: "right",
        count: 2,
      }),
    ).toEqual({ action: "click", x: 10, y: 20, button: "right", count: 2 });
    expect(
      desktopActionParams({
        kind: "drag",
        fromX: 1,
        fromY: 2,
        toX: 3,
        toY: 4,
      }),
    ).toEqual({ action: "drag", from_x: 1, from_y: 2, to_x: 3, to_y: 4 });
    expect(
      desktopActionParams({
        kind: "scroll",
        elementId: "el-1",
        direction: "horizontal",
        amount: 2,
      }),
    ).toEqual({
      action: "scroll",
      element_id: "el-1",
      direction: "horizontal",
      amount: 2,
    });
  });

  test("maps text, key, and window actions", () => {
    expect(desktopActionParams({ kind: "text", text: "こんにちは" })).toEqual({
      action: "text",
      text: "こんにちは",
    });
    expect(desktopActionParams({ kind: "key", keys: ["CTRL", "S"] })).toEqual({
      action: "key",
      keys: ["CTRL", "S"],
    });
    expect(desktopActionParams({ kind: "window_focus" })).toEqual({ action: "window_focus" });
    expect(desktopActionParams({ kind: "window_move", x: 5, y: 6 })).toEqual({
      action: "window_move",
      x: 5,
      y: 6,
    });
    expect(desktopActionParams({ kind: "window_resize", width: 640, height: 480 })).toEqual({
      action: "window_resize",
      width: 640,
      height: 480,
    });
  });
});

describe("DesktopInputBackend", () => {
  test("executes an action through the transport", async () => {
    const transport = new FakeTransport();
    const backend = new DesktopInputBackend(transport);
    const result = await backend.execute({
      operationId: "op-1",
      request: request(),
      expectation: {
        sessionId: "session-1",
        targetId: "window:10",
        targetVersion: 1,
        observationId: "obs-1",
        permissionGeneration: 0,
        interruptGeneration: 0,
      },
      action: { kind: "click", elementId: "el-1" },
    });
    expect(result).toEqual({ kind: "completed", value: undefined });
    expect(transport.executed).toEqual([{ kind: "click", elementId: "el-1" }]);
  });

  test("maps a stopped native response to StopRequestedError", async () => {
    const transport = new FakeTransport();
    transport.error = new IpcError("native_error", "stopped: operation was stopped", "stopped");
    const backend = new DesktopInputBackend(transport);
    await expect(
      backend.execute({
        operationId: "op-1",
        request: request(),
        expectation: {
          sessionId: "session-1",
          targetId: "window:10",
          targetVersion: 1,
          observationId: "obs-1",
          permissionGeneration: 0,
          interruptGeneration: 0,
        },
        action: { kind: "window_focus" },
      }),
    ).rejects.toBeInstanceOf(StopRequestedError);
  });

  test("maps ambiguous transport failures to an unknown outcome", async () => {
    for (const error of [
      new IpcError("command_timeout", "command timed out"),
      new IpcError("transport_closed", "transport closed"),
    ]) {
      const transport = new FakeTransport();
      transport.error = error;
      const backend = new DesktopInputBackend(transport);
      await expect(
        backend.execute({
          operationId: "op-1",
          request: request(),
          expectation: {
            sessionId: "session-1",
            targetId: "window:10",
            targetVersion: 1,
            observationId: "obs-1",
            permissionGeneration: 0,
            interruptGeneration: 0,
          },
          action: { kind: "text", text: "x" },
        }),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknownError);
    }
  });

  test("maps definite native failures to OperationFailedError", async () => {
    const transport = new FakeTransport();
    transport.error = new IpcError(
      "native_error",
      "stale_observation: target window moved",
      "stale_observation",
    );
    const backend = new DesktopInputBackend(transport);
    await expect(
      backend.execute({
        operationId: "op-1",
        request: request(),
        expectation: {
          sessionId: "session-1",
          targetId: "window:10",
          targetVersion: 1,
          observationId: "obs-1",
          permissionGeneration: 0,
          interruptGeneration: 0,
        },
        action: { kind: "click", x: 1, y: 2 },
      }),
    ).rejects.toBeInstanceOf(OperationFailedError);
  });

  test("does not call the transport when already stopped", async () => {
    const transport = new FakeTransport();
    const backend = new DesktopInputBackend(transport, () => true);
    await expect(
      backend.execute({
        operationId: "op-1",
        request: request(),
        expectation: {
          sessionId: "session-1",
          targetId: "window:10",
          targetVersion: 1,
          observationId: "obs-1",
          permissionGeneration: 0,
          interruptGeneration: 0,
        },
        action: { kind: "window_focus" },
      }),
    ).rejects.toBeInstanceOf(StopRequestedError);
    expect(transport.executed).toHaveLength(0);
  });

  test("registers an emergency stop handler on the operation gate", async () => {
    const transport = new FakeTransport();
    const backend = new DesktopInputBackend(transport);
    const stop = new StopController();
    const gate = new OperationGate({
      approvals: new ApprovalController(),
      stop,
      context: () => context(),
    });
    backend.attachToGate(gate);
    gate.emergencyStop("physical_takeover");
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 0);
    });
    expect(transport.stops).toEqual(["physical_takeover"]);
  });
});

describe("DesktopInputBackend with OperationGate", () => {
  test("executes an allowed action only after gate verification", async () => {
    const approvals = new ApprovalController();
    approvals.beginSession({ sessionId: "session-1", target });
    const stop = new StopController();
    const transport = new FakeTransport();
    const backend = new DesktopInputBackend(transport);
    const gate = new OperationGate({
      approvals,
      stop,
      context: () => context(),
    });
    const result = await gate.submit(
      {
        operationId: "op-1",
        request: request(),
        expectation: {
          sessionId: "session-1",
          targetId: "window:10",
          targetVersion: 1,
          observationId: "obs-1",
          permissionGeneration: 0,
          interruptGeneration: 0,
        },
        action: { kind: "text", text: "こんにちは" },
      },
      backend,
    );
    expect(result).toEqual({ kind: "ok", value: undefined });
    expect(transport.executed).toEqual([{ kind: "text", text: "こんにちは" }]);
  });

  test("blocks execution after the shared stop state is stopped", async () => {
    const approvals = new ApprovalController();
    approvals.beginSession({ sessionId: "session-1", target });
    const stop = new StopController();
    const transport = new FakeTransport();
    const backend = new DesktopInputBackend(transport);
    const gate = new OperationGate({
      approvals,
      stop,
      context: () => context(),
    });
    gate.emergencyStop("emergency_stop");
    const result = await gate.submit(
      {
        operationId: "op-2",
        request: request(),
        expectation: {
          sessionId: "session-1",
          targetId: "window:10",
          targetVersion: 1,
          observationId: "obs-1",
          permissionGeneration: 0,
          interruptGeneration: 0,
        },
        action: { kind: "window_focus" },
      },
      backend,
    );
    expect(result).toEqual({ kind: "blocked", reason: "stopped" });
    expect(transport.executed).toHaveLength(0);
  });
});
