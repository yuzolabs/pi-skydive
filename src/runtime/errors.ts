import { IpcError } from "../ipc/session";

export function errorMessage(error: unknown): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
