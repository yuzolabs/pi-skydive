import type { IpcSession } from "../ipc/session";
import type { StopController } from "./stop";
import type { ExecutionContext } from "./types";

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
  };
}
