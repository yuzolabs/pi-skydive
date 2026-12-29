import { describe, expect, test } from "bun:test";
import { ApprovalController } from "../approval/controller";
import type { OperationRequest, TargetDescriptor } from "../approval/types";
import { OperationGate } from "./gate";
import { StopController } from "./stop";
import {
  type BackendResult,
  type ExecutionContext,
  type OperationBackend,
  type OperationCommand,
  type OperationExpectation,
  OperationFailedError,
  OperationOutcomeUnknownError,
} from "./types";

const target: TargetDescriptor = {
  kind: "window",
  targetId: "window:10",
  openedByTask: false,
};

function operationRequest(overrides: Partial<OperationRequest> = {}): OperationRequest {
  return {
    kind: overrides.kind ?? "normal",
    target: overrides.target ?? target,
    origin: overrides.origin ?? "user",
    withinRequestScope: overrides.withinRequestScope ?? true,
    draft: overrides.draft ?? false,
    guidanceOnly: overrides.guidanceOnly ?? false,
    ...(overrides.observationId === undefined ? {} : { observationId: overrides.observationId }),
    ...(overrides.elementId === undefined ? {} : { elementId: overrides.elementId }),
  };
}

function expectation(overrides: Partial<OperationExpectation> = {}): OperationExpectation {
  return {
    sessionId: overrides.sessionId ?? "session-1",
    targetId: overrides.targetId ?? "window:10",
    targetVersion: overrides.targetVersion ?? 1,
    observationId: overrides.observationId ?? "obs-1",
    permissionGeneration: overrides.permissionGeneration ?? 0,
    interruptGeneration: overrides.interruptGeneration ?? 0,
  };
}

function command(
  operationId: string,
  overrides: {
    request?: OperationRequest;
    expectation?: OperationExpectation;
    grant?: OperationCommand<string>["grant"];
  } = {},
): OperationCommand<string> {
  return {
    operationId,
    request: overrides.request ?? operationRequest({ observationId: "obs-1", elementId: "el-1" }),
    expectation: overrides.expectation ?? expectation(),
    action: operationId,
    ...(overrides.grant === undefined ? {} : { grant: overrides.grant }),
  };
}

class MockBackend implements OperationBackend<string, string> {
  readonly calls: OperationCommand<string>[] = [];
  handler: (command: OperationCommand<string>) => Promise<BackendResult<string>> = async (
    executed,
  ) => ({ kind: "completed", value: executed.action });

  async execute(executed: OperationCommand<string>): Promise<BackendResult<string>> {
    this.calls.push(executed);
    return this.handler(executed);
  }
}

function setup(options: { verifySendPermission?: () => boolean } = {}) {
  const approvals = new ApprovalController();
  const stop = new StopController();
  approvals.beginSession({ sessionId: "session-1", target });
  let context: ExecutionContext = {
    sessionId: "session-1",
    targetId: "window:10",
    targetVersion: 1,
    observationId: "obs-1",
    permissionGeneration: 0,
    interruptGeneration: 0,
    stopped: false,
  };
  const gate = new OperationGate({
    approvals,
    stop,
    context: () => context,
    ...(options.verifySendPermission === undefined
      ? {}
      : { verifySendPermission: () => options.verifySendPermission?.() ?? false }),
  });
  return {
    approvals,
    stop,
    gate,
    setContext(patch: Partial<ExecutionContext>): void {
      context = { ...context, ...patch };
    },
  };
}

describe("OperationGate execution", () => {
  test("executes an allowed operation once and returns the backend result", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    const result = await gate.submit(command("op-1"), backend);
    expect(result).toEqual({ kind: "ok", value: "op-1" });
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]?.operationId).toBe("op-1");
  });

  test("blocks duplicate operation ids before reaching the backend", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    expect((await gate.submit(command("op-1"), backend)).kind).toBe("ok");
    expect(await gate.submit(command("op-1"), backend)).toEqual({
      kind: "blocked",
      reason: "duplicate_operation",
    });
    expect(backend.calls).toHaveLength(1);
  });

  test("re-verifies session, target, observation, and generations before execution", async () => {
    const cases: Array<{
      patch: Partial<ExecutionContext>;
      reason: string;
    }> = [
      { patch: { sessionId: null }, reason: "no_active_session" },
      { patch: { sessionId: "session-2" }, reason: "session_mismatch" },
      { patch: { targetId: "window:20" }, reason: "target_mismatch" },
      { patch: { targetVersion: 2 }, reason: "stale_target" },
      { patch: { observationId: "obs-2" }, reason: "stale_observation" },
      { patch: { permissionGeneration: 1 }, reason: "stale_permission_generation" },
      { patch: { interruptGeneration: 1 }, reason: "stale_interrupt_generation" },
      { patch: { stopped: true }, reason: "stopped" },
    ];
    for (const entry of cases) {
      const { gate, setContext } = setup();
      const backend = new MockBackend();
      setContext(entry.patch);
      const result = await gate.submit(command("op-1"), backend);
      expect(result).toEqual({ kind: "blocked", reason: entry.reason as never });
      expect(backend.calls).toHaveLength(0);
    }
  });

  test("rejects a command whose approval target disagrees with the expectation", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    const request = operationRequest({
      target: { kind: "window", targetId: "window:99", openedByTask: false },
      observationId: "obs-1",
      elementId: "el-1",
    });
    const result = await gate.submit(command("op-1", { request }), backend);
    expect(result).toEqual({ kind: "blocked", reason: "target_mismatch" });
    expect(backend.calls).toHaveLength(0);
  });

  test("re-checks live state right before each queued operation runs", async () => {
    const { gate, setContext } = setup();
    const first = new MockBackend();
    const second = new MockBackend();
    first.handler = async (executed) => {
      setContext({ observationId: "obs-2" });
      return { kind: "completed", value: executed.action };
    };
    const pendingFirst = gate.submit(command("op-1"), first);
    const pendingSecond = gate.submit(command("op-2"), second);
    expect(await pendingFirst).toEqual({ kind: "ok", value: "op-1" });
    expect(await pendingSecond).toEqual({
      kind: "blocked",
      reason: "stale_observation",
    });
    expect(second.calls).toHaveLength(0);
  });
});

describe("OperationGate approval checks", () => {
  test("requires an operation grant for important operations and consumes it once", async () => {
    const { gate, approvals } = setup();
    const backend = new MockBackend();
    const request = operationRequest({
      kind: "delete",
      observationId: "obs-1",
      elementId: "el-1",
    });
    const missing = await gate.submit(command("op-0", { request }), backend);
    expect(missing).toEqual({
      kind: "blocked",
      reason: "approval_required",
      detail: "important_operation",
    });
    expect(backend.calls).toHaveLength(0);
    const approval = approvals.approveOperation(request, "user_key");
    expect(approval.kind).toBe("granted");
    if (approval.kind !== "granted") {
      return;
    }
    expect(await gate.submit(command("op-1", { request, grant: approval.grant }), backend)).toEqual(
      {
        kind: "ok",
        value: "op-1",
      },
    );
    expect(await gate.submit(command("op-2", { request, grant: approval.grant }), backend)).toEqual(
      {
        kind: "blocked",
        reason: "approval_invalid",
        detail: "important_operation",
      },
    );
    expect(backend.calls).toHaveLength(1);
  });

  test("blocks operations denied by the approval controller", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    const request = operationRequest({
      guidanceOnly: true,
      observationId: "obs-1",
      elementId: "el-1",
    });
    const result = await gate.submit(command("op-1", { request }), backend);
    expect(result).toEqual({
      kind: "blocked",
      reason: "operation_denied",
      detail: "guidance_only_no_input",
    });
    expect(backend.calls).toHaveLength(0);
  });

  test("consumes a grant supplied for a normal operation on a newly approved target", async () => {
    const { gate, approvals, setContext } = setup({ verifySendPermission: () => true });
    const backend = new MockBackend();
    setContext({ targetId: "window:99" });
    const request = operationRequest({
      target: { kind: "window", targetId: "window:99", openedByTask: false },
      observationId: "obs-1",
      elementId: "el-1",
    });
    const targetExpectation = expectation({ targetId: "window:99" });
    expect(
      await gate.submit(command("op-0", { request, expectation: targetExpectation }), backend),
    ).toMatchObject({ kind: "blocked", reason: "approval_required" });
    const approval = approvals.approveOperation(request, "user_key");
    if (approval.kind !== "granted") {
      throw new Error("expected grant");
    }
    expect(
      await gate.submit(
        command("op-1", { request, expectation: targetExpectation, grant: approval.grant }),
        backend,
      ),
    ).toEqual({ kind: "ok", value: "op-1" });
    expect(
      await gate.submit(
        command("op-2", { request, expectation: targetExpectation, grant: approval.grant }),
        backend,
      ),
    ).toMatchObject({ kind: "blocked", reason: "approval_invalid" });
    expect(backend.calls).toHaveLength(1);
  });

  test("blocks target expansion when no send permission verifier is configured", async () => {
    const { gate, setContext } = setup();
    const backend = new MockBackend();
    setContext({ targetId: "window:99" });
    const request = operationRequest({
      target: { kind: "window", targetId: "window:99", openedByTask: false },
      observationId: "obs-1",
      elementId: "el-1",
    });
    const result = await gate.submit(
      command("op-1", { request, expectation: expectation({ targetId: "window:99" }) }),
      backend,
    );
    expect(result).toEqual({
      kind: "blocked",
      reason: "approval_required",
      detail: "send_permission_required",
    });
    expect(backend.calls).toHaveLength(0);
  });

  test("checks send permission after operation approval until the grant is consumed", async () => {
    const { gate, approvals, setContext } = setup({ verifySendPermission: () => false });
    const backend = new MockBackend();
    setContext({ targetId: "window:99" });
    const request = operationRequest({
      target: { kind: "window", targetId: "window:99", openedByTask: false },
      observationId: "obs-1",
      elementId: "el-1",
    });
    const approval = approvals.approveOperation(request, "user_key");
    if (approval.kind !== "granted") {
      throw new Error("expected grant");
    }
    const result = await gate.submit(
      command("op-1", {
        request,
        expectation: expectation({ targetId: "window:99" }),
        grant: approval.grant,
      }),
      backend,
    );
    expect(result).toEqual({
      kind: "blocked",
      reason: "approval_required",
      detail: "send_permission_required",
    });
    expect(backend.calls).toHaveLength(0);
  });

  test("checks send permission when reconfirmation requires it", async () => {
    const { gate, setContext } = setup({ verifySendPermission: () => false });
    const backend = new MockBackend();
    setContext({ targetId: "window:99" });
    const request = operationRequest({
      target: { kind: "window", targetId: "window:99", openedByTask: false },
      observationId: "obs-1",
      elementId: "el-1",
    });
    const result = await gate.submit(
      command("op-1", { request, expectation: expectation({ targetId: "window:99" }) }),
      backend,
    );
    expect(result).toEqual({
      kind: "blocked",
      reason: "approval_required",
      detail: "send_permission_required",
    });
    expect(backend.calls).toHaveLength(0);
  });

  test("rejects a grant issued for a different element", async () => {
    const { gate, approvals } = setup();
    const backend = new MockBackend();
    const request = operationRequest({
      kind: "delete",
      observationId: "obs-1",
      elementId: "el-1",
    });
    const approval = approvals.approveOperation(request, "user_key");
    if (approval.kind !== "granted") {
      throw new Error("expected grant");
    }
    const other = operationRequest({
      kind: "delete",
      observationId: "obs-1",
      elementId: "el-2",
    });
    const result = await gate.submit(
      command("op-1", { request: other, grant: approval.grant }),
      backend,
    );
    expect(result).toEqual({
      kind: "blocked",
      reason: "approval_invalid",
      detail: "important_operation",
    });
    expect(backend.calls).toHaveLength(0);
  });
});

describe("OperationGate stop control", () => {
  test("emergency stop notifies shared stop handlers without waiting for the queue", async () => {
    const { gate, approvals, stop } = setup();
    const events: string[] = [];
    gate.registerStopHandler((reason, generation) => {
      events.push(`desktop:${reason}:${generation}`);
    });
    gate.registerStopHandler((reason, generation) => {
      events.push(`browser:${reason}:${generation}`);
    });
    const inFlight = new MockBackend();
    inFlight.handler = () => new Promise<BackendResult<string>>(() => {});
    const queued = new MockBackend();
    const first = gate.submit(command("op-1"), inFlight);
    const second = gate.submit(command("op-2"), queued);
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 5);
    });
    const startedAt = performance.now();
    const generation = gate.emergencyStop("emergency_stop");
    expect(performance.now() - startedAt).toBeLessThan(50);
    expect(generation).toBe(1);
    expect(stop.stopReason).toBe("emergency_stop");
    expect(events).toEqual(["desktop:emergency_stop:1", "browser:emergency_stop:1"]);
    expect(await first).toEqual({
      kind: "unknown",
      reason: "result_unknown",
      message: "stop requested after dispatch",
    });
    expect(await second).toEqual({ kind: "blocked", reason: "stopped" });
    expect(inFlight.calls).toHaveLength(1);
    expect(queued.calls).toHaveLength(0);
    expect(approvals.snapshot().stopped).toBe(true);
    const third = new MockBackend();
    expect(await gate.submit(command("op-3"), third)).toEqual({
      kind: "blocked",
      reason: "stopped",
    });
    expect(third.calls).toHaveLength(0);
  });

  test("a stop raised on the shared stop state discards queued operations", async () => {
    const { gate, stop } = setup();
    const backend = new MockBackend();
    let release: () => void = () => {};
    backend.handler = (executed) =>
      new Promise<BackendResult<string>>((resolve) => {
        release = () => resolve({ kind: "completed", value: executed.action });
      });
    const first = gate.submit(command("op-1"), backend);
    const second = gate.submit(command("op-2"), backend);
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 5);
    });
    stop.stop("physical_takeover");
    expect(await first).toEqual({
      kind: "unknown",
      reason: "result_unknown",
      message: "stop requested after dispatch",
    });
    expect(await second).toEqual({ kind: "blocked", reason: "stopped" });
    release();
    expect(backend.calls).toHaveLength(1);
  });

  test("discardPending returns the number of discarded operations", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    backend.handler = () => new Promise<BackendResult<string>>(() => {});
    const first = gate.submit(command("op-1"), backend);
    const second = gate.submit(command("op-2"), backend);
    expect(gate.discardPending()).toBe(1);
    expect(await second).toEqual({ kind: "blocked", reason: "stopped" });
    gate.emergencyStop();
    expect(await first).toEqual({
      kind: "unknown",
      reason: "result_unknown",
      message: "stop requested after dispatch",
    });
  });

  test("keeps permanent stop handlers across reset", async () => {
    const { gate, approvals, stop } = setup();
    const events: string[] = [];
    gate.registerStopHandler((reason) => {
      events.push(reason);
    });
    gate.emergencyStop("emergency_stop");
    approvals.beginSession({ sessionId: "session-1", target });
    stop.reset();
    gate.emergencyStop("physical_takeover");
    expect(events).toEqual(["emergency_stop", "physical_takeover"]);
    expect(approvals.snapshot().stopped).toBe(true);
  });
});

describe("OperationGate unknown results", () => {
  test("does not retry when the backend reports an unknown result", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    backend.handler = async () => ({ kind: "unknown", message: "timed out" });
    const result = await gate.submit(command("op-1"), backend);
    expect(result).toEqual({ kind: "unknown", reason: "result_unknown", message: "timed out" });
    expect(backend.calls).toHaveLength(1);
  });

  test("does not retry when the backend throws an unknown-outcome error", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    backend.handler = async () => {
      throw new OperationOutcomeUnknownError("no response");
    };
    const result = await gate.submit(command("op-1"), backend);
    expect(result).toEqual({ kind: "unknown", reason: "result_unknown", message: "no response" });
    expect(backend.calls).toHaveLength(1);
  });

  test("reports a definite backend failure without retrying", async () => {
    const { gate } = setup();
    const backend = new MockBackend();
    backend.handler = async () => {
      throw new OperationFailedError("target missing");
    };
    const result = await gate.submit(command("op-1"), backend);
    expect(result).toEqual({
      kind: "blocked",
      reason: "operation_failed",
      message: "target missing",
    });
    expect(backend.calls).toHaveLength(1);
  });
});

describe("OperationGate interruption", () => {
  test("discards queued operations and blocks new input while interrupted", async () => {
    const { gate, stop } = setup();
    const backend = new MockBackend();
    const release: { fn: (() => void) | null } = { fn: null };
    backend.handler = async (executed) => {
      if (executed.operationId === "op-1") {
        await new Promise<void>((resolve) => {
          release.fn = resolve;
        });
      }
      return { kind: "completed", value: executed.action };
    };
    const first = gate.submit(command("op-1"), backend);
    const queued = gate.submit(command("op-2"), backend);
    await Promise.resolve();
    stop.interrupt("speech_started");
    await expect(queued).resolves.toEqual({ kind: "blocked", reason: "interrupted" });
    await expect(first).resolves.toEqual({
      kind: "unknown",
      reason: "result_unknown",
      message: "stop requested after dispatch",
    });
    const blocked = await gate.submit(command("op-3"), backend);
    expect(blocked).toEqual({ kind: "blocked", reason: "interrupted" });
    release.fn?.();
    stop.resume();
    expect(gate.isInterrupted).toBe(false);
  });

  test("invalidates pending approvals and grants on interruption", async () => {
    const { gate, stop, approvals, setContext } = setup();
    const request = operationRequest({ kind: "send", observationId: "obs-1", elementId: "el-1" });
    const grant = approvals.approveOperation(request, "user_key");
    expect(grant.kind).toBe("granted");
    if (grant.kind !== "granted") {
      return;
    }
    const generationBefore = approvals.currentGeneration;
    stop.interrupt("speech_started");
    expect(approvalsGeneration(approvals)).toBeGreaterThan(generationBefore);
    stop.resume();
    setContext({ permissionGeneration: approvals.currentGeneration });
    const backend = new MockBackend();
    const result = await gate.submit(
      {
        ...command("op-1", {
          request,
          expectation: expectation({ permissionGeneration: approvals.currentGeneration }),
        }),
        grant: grant.grant,
      },
      backend,
    );
    expect(result).toEqual({
      kind: "blocked",
      reason: "approval_invalid",
      detail: "important_operation",
    });
    expect(backend.calls).toHaveLength(0);
  });

  test("rejects operations whose expectation predates the interruption", async () => {
    const { gate, stop, approvals, setContext } = setup();
    stop.interrupt("speech_started");
    stop.resume();
    setContext({
      interruptGeneration: stop.interruptGeneration,
      permissionGeneration: approvals.currentGeneration,
    });
    const backend = new MockBackend();
    const result = await gate.submit(
      command("op-1", {
        expectation: expectation({
          interruptGeneration: 0,
          permissionGeneration: approvals.currentGeneration,
        }),
      }),
      backend,
    );
    expect(result).toEqual({ kind: "blocked", reason: "stale_interrupt_generation" });
    expect(backend.calls).toHaveLength(0);
  });
});

function approvalsGeneration(approvals: ApprovalController): number {
  return approvals.currentGeneration;
}
