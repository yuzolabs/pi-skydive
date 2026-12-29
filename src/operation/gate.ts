import type { ApprovalController } from "../approval/controller";
import type { OperationRequest } from "../approval/types";
import { awaitWithStop, StopController, type StopReason, StopRequestedError } from "./stop";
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
  readonly context: (command: OperationCommand<unknown>) => ExecutionContext;
  readonly verifySendPermission?: (request: OperationRequest) => boolean;
}

interface QueuedOperation {
  readonly command: OperationCommand<unknown>;
  readonly backend: OperationBackend<unknown, unknown>;
  readonly resolve: (result: OperationResult<unknown>) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OperationGate {
  private readonly approvals: ApprovalController;
  private readonly stop: StopController;
  private readonly context: (command: OperationCommand<unknown>) => ExecutionContext;
  private readonly verifySendPermission: ((request: OperationRequest) => boolean) | undefined;
  private readonly seenOperationIds = new Set<string>();
  private readonly queue: QueuedOperation[] = [];
  private readonly stopUnsubscribes: Array<() => void>;
  private running = false;
  private activeExecution: Promise<void> | null = null;

  constructor(options: OperationGateOptions) {
    this.approvals = options.approvals;
    this.stop = options.stop ?? new StopController();
    this.context = options.context;
    this.verifySendPermission = options.verifySendPermission;
    this.stopUnsubscribes = [
      this.stop.onAbort(() => {
        this.discardPending(this.stop.isInterrupted ? "interrupted" : "stopped");
      }),
      this.stop.onInterrupt(() => {
        this.approvals.invalidatePending();
      }),
      this.stop.onStop(() => {
        this.approvals.stop();
      }),
    ];
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get isStopped(): boolean {
    return this.stop.isStopped || this.approvals.snapshot().stopped;
  }

  get isInterrupted(): boolean {
    return this.stop.isInterrupted;
  }

  get isAborted(): boolean {
    return this.isStopped || this.stop.isInterrupted;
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
    for (const unsubscribe of this.stopUnsubscribes) {
      unsubscribe();
    }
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
    if (this.stop.isInterrupted) {
      return Promise.resolve({ kind: "blocked", reason: "interrupted" });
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
        if (this.stop.isInterrupted) {
          item.resolve({ kind: "blocked", reason: "interrupted" });
          continue;
        }
        const result = await this.runOne(item.command, item.backend);
        item.resolve(result);
        const active = this.activeExecution;
        if (active !== null) {
          await active;
        }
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
    let needsApproval = false;
    let detail: string | undefined;
    switch (decision.kind) {
      case "deny":
        return { kind: "blocked", reason: "operation_denied", detail: decision.reason };
      case "allow":
        break;
      case "require_operation_approval":
        needsApproval = true;
        detail = decision.reason;
        break;
      case "require_reconfirmation":
        needsApproval = decision.requiresOperationApproval;
        detail = decision.reason;
        if (
          decision.requiresSendPermission &&
          !(this.verifySendPermission?.(command.request) ?? false)
        ) {
          return {
            kind: "blocked",
            reason: "approval_required",
            detail: "send_permission_required",
          };
        }
        break;
      default: {
        const exhaustive: never = decision;
        return exhaustive;
      }
    }
    if (command.grant !== undefined) {
      if (!this.approvals.authorizeOperation(command.request, command.grant)) {
        return {
          kind: "blocked",
          reason: "approval_invalid",
          ...(detail === undefined ? {} : { detail }),
        };
      }
    } else if (needsApproval) {
      return {
        kind: "blocked",
        reason: "approval_required",
        ...(detail === undefined ? {} : { detail }),
      };
    }
    const recheck = this.verify(command);
    if (recheck !== null) {
      return recheck;
    }
    let dispatched = false;
    try {
      const execution = backend.execute(command);
      dispatched = true;
      this.activeExecution = execution.then(
        () => {
          this.activeExecution = null;
        },
        () => {
          this.activeExecution = null;
        },
      );
      const result = await awaitWithStop(execution, this.stop);
      if (result.kind === "unknown") {
        return {
          kind: "unknown",
          reason: "result_unknown",
          ...(result.message === undefined ? {} : { message: result.message }),
        };
      }
      return { kind: "ok", value: result.value };
    } catch (error) {
      if (error instanceof StopRequestedError) {
        if (dispatched) {
          return {
            kind: "unknown",
            reason: "result_unknown",
            message: "stop requested after dispatch",
          };
        }
        return { kind: "blocked", reason: this.stop.isInterrupted ? "interrupted" : "stopped" };
      }
      if (error instanceof OperationOutcomeUnknownError) {
        return { kind: "unknown", reason: "result_unknown", message: error.message };
      }
      if (error instanceof OperationFailedError) {
        return { kind: "blocked", reason: "operation_failed", message: error.message };
      }
      if (dispatched) {
        return { kind: "unknown", reason: "result_unknown", message: errorMessage(error) };
      }
      return { kind: "blocked", reason: "operation_failed", message: errorMessage(error) };
    }
  }

  private verify(command: OperationCommand<unknown>): OperationBlocked | null {
    const context = this.context(command);
    if (this.stop.isStopped || context.stopped || this.approvals.snapshot().stopped) {
      return { kind: "blocked", reason: "stopped" };
    }
    if (this.stop.isInterrupted || context.interrupted === true) {
      return { kind: "blocked", reason: "interrupted" };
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
