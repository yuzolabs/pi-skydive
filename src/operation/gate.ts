import type { ApprovalController } from "../approval/controller";
import { StopController, type StopReason, StopRequestedError } from "./stop";
import {
  type ExecutionContext,
  type OperationBackend,
  type OperationBlocked,
  type OperationBlockReason,
  type OperationCommand,
  OperationFailedError,
  OperationOutcomeUnknownError,
  type OperationResult,
  type StopHandler,
} from "./types";

export interface OperationGateOptions {
  readonly approvals: ApprovalController;
  readonly stop?: StopController;
  readonly context: () => ExecutionContext;
}

interface QueuedOperation {
  readonly command: OperationCommand<unknown>;
  readonly backend: OperationBackend<unknown, unknown>;
  readonly resolve: (result: OperationResult<unknown>) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function awaitWithStop<T>(promise: Promise<T>, stop: StopController): Promise<T> {
  void promise.catch(() => undefined);
  let unsubscribe: () => void = () => {};
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        unsubscribe = stop.onStop(() => {
          reject(new StopRequestedError());
        });
      }),
    ]);
  } finally {
    unsubscribe();
  }
}

export class OperationGate {
  private readonly approvals: ApprovalController;
  private readonly stop: StopController;
  private readonly context: () => ExecutionContext;
  private readonly seenOperationIds = new Set<string>();
  private readonly queue: QueuedOperation[] = [];
  private readonly stopUnsubscribe: () => void;
  private running = false;

  constructor(options: OperationGateOptions) {
    this.approvals = options.approvals;
    this.stop = options.stop ?? new StopController();
    this.context = options.context;
    this.stopUnsubscribe = this.stop.onStop(() => {
      this.approvals.stop();
      this.discardPending("stopped");
    });
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get isStopped(): boolean {
    return this.stop.isStopped || this.approvals.snapshot().stopped;
  }

  get interruptGeneration(): number {
    return this.stop.interruptGeneration;
  }

  registerStopHandler(handler: StopHandler): () => void {
    return this.stop.onStop(handler);
  }

  emergencyStop(reason: StopReason = "emergency_stop"): number {
    return this.stop.stop(reason);
  }

  discardPending(reason: OperationBlockReason = "stopped"): number {
    const pending = this.queue.splice(0, this.queue.length);
    for (const item of pending) {
      item.resolve({ kind: "blocked", reason });
    }
    return pending.length;
  }

  dispose(): void {
    this.discardPending("stopped");
    this.stopUnsubscribe();
  }

  submit<TAction, TResult>(
    command: OperationCommand<TAction>,
    backend: OperationBackend<TAction, TResult>,
  ): Promise<OperationResult<TResult>> {
    if (this.seenOperationIds.has(command.operationId)) {
      return Promise.resolve({ kind: "blocked", reason: "duplicate_operation" });
    }
    this.seenOperationIds.add(command.operationId);
    if (this.isStopped) {
      return Promise.resolve({ kind: "blocked", reason: "stopped" });
    }
    return new Promise<OperationResult<TResult>>((resolve) => {
      this.queue.push({
        command: command as OperationCommand<unknown>,
        backend: backend as unknown as OperationBackend<unknown, unknown>,
        resolve: resolve as (result: OperationResult<unknown>) => void,
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        if (item === undefined) {
          continue;
        }
        if (this.isStopped) {
          item.resolve({ kind: "blocked", reason: "stopped" });
          continue;
        }
        const result = await this.runOne(item.command, item.backend);
        item.resolve(result);
      }
    } finally {
      this.running = false;
    }
  }

  private async runOne<TAction, TResult>(
    command: OperationCommand<TAction>,
    backend: OperationBackend<TAction, TResult>,
  ): Promise<OperationResult<TResult>> {
    const preflight = this.verify(command);
    if (preflight !== null) {
      return preflight;
    }
    const decision = this.approvals.evaluateOperation(command.request);
    if (decision.kind === "deny") {
      return { kind: "blocked", reason: "operation_denied", detail: decision.reason };
    }
    const needsApproval =
      decision.kind === "require_operation_approval" ||
      (decision.kind === "require_reconfirmation" && decision.requiresOperationApproval);
    if (needsApproval) {
      if (command.grant === undefined) {
        return { kind: "blocked", reason: "approval_required", detail: decision.reason };
      }
      if (!this.approvals.authorizeOperation(command.request, command.grant)) {
        return { kind: "blocked", reason: "approval_invalid", detail: decision.reason };
      }
    }
    const recheck = this.verify(command);
    if (recheck !== null) {
      return recheck;
    }
    try {
      const result = await awaitWithStop(backend.execute(command), this.stop);
      if (this.stop.isStopped) {
        return { kind: "blocked", reason: "stopped" };
      }
      if (result.kind === "unknown") {
        return {
          kind: "unknown",
          reason: "result_unknown",
          ...(result.message === undefined ? {} : { message: result.message }),
        };
      }
      return { kind: "ok", value: result.value };
    } catch (error) {
      if (error instanceof OperationOutcomeUnknownError) {
        return { kind: "unknown", reason: "result_unknown", message: error.message };
      }
      if (error instanceof StopRequestedError) {
        return { kind: "blocked", reason: "stopped" };
      }
      if (error instanceof OperationFailedError) {
        return { kind: "blocked", reason: "operation_failed", message: error.message };
      }
      return { kind: "blocked", reason: "operation_failed", message: errorMessage(error) };
    }
  }

  private verify(command: OperationCommand<unknown>): OperationBlocked | null {
    const context = this.context();
    if (this.stop.isStopped || context.stopped || this.approvals.snapshot().stopped) {
      return { kind: "blocked", reason: "stopped" };
    }
    if (context.sessionId === null) {
      return { kind: "blocked", reason: "no_active_session" };
    }
    const expected = command.expectation;
    if (context.sessionId !== expected.sessionId) {
      return { kind: "blocked", reason: "session_mismatch" };
    }
    if (
      command.request.target.targetId !== expected.targetId ||
      context.targetId !== expected.targetId
    ) {
      return { kind: "blocked", reason: "target_mismatch" };
    }
    if (context.targetVersion !== expected.targetVersion) {
      return { kind: "blocked", reason: "stale_target" };
    }
    if (context.observationId !== expected.observationId) {
      return { kind: "blocked", reason: "stale_observation" };
    }
    if (context.permissionGeneration !== expected.permissionGeneration) {
      return { kind: "blocked", reason: "stale_permission_generation" };
    }
    if (context.interruptGeneration !== expected.interruptGeneration) {
      return { kind: "blocked", reason: "stale_interrupt_generation" };
    }
    return null;
  }
}
