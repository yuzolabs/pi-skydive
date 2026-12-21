import type { OperationGrant, OperationRequest } from "../approval/types";
import type { StopReason } from "./stop";

export type { StopReason };

export interface ExecutionContext {
  readonly sessionId: string | null;
  readonly targetId: string;
  readonly targetVersion: number;
  readonly observationId: string;
  readonly permissionGeneration: number;
  readonly interruptGeneration: number;
  readonly stopped: boolean;
  readonly interrupted?: boolean;
}

export interface OperationExpectation {
  readonly sessionId: string;
  readonly targetId: string;
  readonly targetVersion: number;
  readonly observationId: string;
  readonly permissionGeneration: number;
  readonly interruptGeneration: number;
}

export interface OperationCommand<TAction> {
  readonly operationId: string;
  readonly request: OperationRequest;
  readonly expectation: OperationExpectation;
  readonly action: TAction;
  readonly grant?: OperationGrant;
}

export type OperationBlockReason =
  | "no_active_session"
  | "session_stopped"
  | "session_mismatch"
  | "target_mismatch"
  | "stale_target"
  | "stale_observation"
  | "stale_permission_generation"
  | "stale_interrupt_generation"
  | "stopped"
  | "interrupted"
  | "operation_denied"
  | "approval_required"
  | "approval_invalid"
  | "duplicate_operation"
  | "operation_failed";

export interface OperationBlocked {
  readonly kind: "blocked";
  readonly reason: OperationBlockReason;
  readonly detail?: string;
  readonly message?: string;
}

export interface OperationUnknown {
  readonly kind: "unknown";
  readonly reason: "result_unknown";
  readonly message?: string;
}

export type OperationResult<T> =
  { readonly kind: "ok"; readonly value: T } | OperationBlocked | OperationUnknown;

export type BackendResult<T> =
  | { readonly kind: "completed"; readonly value: T }
  | { readonly kind: "unknown"; readonly message?: string };

export class OperationOutcomeUnknownError extends Error {
  constructor(message = "operation result is unknown") {
    super(message);
    this.name = "OperationOutcomeUnknownError";
  }
}

export class OperationFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationFailedError";
  }
}

export interface OperationBackend<TAction, TResult> {
  execute(command: OperationCommand<TAction>): Promise<BackendResult<TResult>>;
}

export type StopHandler = (reason: StopReason, generation: number) => void;
