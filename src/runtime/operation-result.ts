import { IpcError } from "../ipc/session";
import type { OperationResult } from "../operation/types";

export function throwOnOperationResult(result: OperationResult<unknown>): void {
  if (result.kind === "ok") {
    return;
  }
  if (result.kind === "unknown") {
    throw new IpcError("native_error", result.message ?? "operation result is unknown");
  }
  const detail = result.message ?? result.detail ?? result.reason;
  switch (result.reason) {
    case "stopped":
    case "no_active_session":
    case "session_stopped":
      throw new IpcError("stopped", detail);
    case "stale_observation":
      throw new IpcError("stale_observation", detail);
    case "stale_target":
      throw new IpcError("stale_target", detail);
    case "target_mismatch":
    case "session_mismatch":
      throw new IpcError("target_mismatch", detail);
    case "duplicate_operation":
      throw new IpcError("duplicate_command", detail);
    default:
      throw new IpcError("operation_denied", detail);
  }
}
