import type { IpcSession } from "../ipc/session";
import type { StopController } from "./stop";
import type { ExecutionContext, OperationExpectation } from "./types";

export function executionContextFromSession(
  session: IpcSession | null,
  stop: StopController,
): ExecutionContext {
  const stopGeneration = stop.interruptGeneration;
  if (session === null) {
    return {
      sessionId: null,
      targetId: "",
      targetVersion: 0,
      observationId: "",
      permissionGeneration: 0,
      interruptGeneration: stopGeneration,
      stopped: stop.isStopped,
      interrupted: stop.isInterrupted,
    };
  }
  const target = session.currentTarget;
  return {
    sessionId: session.sessionId,
    targetId: target.targetId,
    targetVersion: target.targetVersion,
    observationId: target.observationId,
    permissionGeneration: session.currentPermissionGeneration,
    interruptGeneration: Math.max(session.currentInterruptGeneration, stopGeneration),
    stopped: stop.isStopped || session.state === "stopped",
    interrupted: stop.isInterrupted,
  };
}

export function operationExpectationFromSession(
  session: IpcSession | null,
  stop: StopController,
): OperationExpectation | null {
  if (session === null || session.state !== "ready") {
    return null;
  }
  const target = session.currentTarget;
  return {
    sessionId: session.sessionId,
    targetId: target.targetId,
    targetVersion: target.targetVersion,
    observationId: target.observationId,
    permissionGeneration: session.currentPermissionGeneration,
    interruptGeneration: Math.max(session.currentInterruptGeneration, stop.interruptGeneration),
  };
}
