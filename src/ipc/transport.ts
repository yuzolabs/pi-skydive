import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { encodeLine, LineFramer } from "./ndjson";

export interface IpcTransport {
  send(line: string): void;
  onLine(handler: (line: string) => void): void;
  onClose(handler: (reason: string) => void): void;
  close(): void;
}

export class StreamTransport implements IpcTransport {
  private readonly framer = new LineFramer();
  private readonly lineHandlers: Array<(line: string) => void> = [];
  private readonly closeHandlers: Array<(reason: string) => void> = [];
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      for (const line of this.framer.push(chunk)) {
        this.emitLine(line);
      }
    });
    child.stderr.on("data", () => {
      // Diagnostics from the native helper are not part of the protocol stream.
    });
    child.once("error", (error) => {
      this.emitClose(`transport error: ${error.message}`);
    });
    child.once("exit", (code, signal) => {
      const remaining = this.framer.flush();
      if (remaining !== null) {
        this.emitLine(remaining);
      }
      this.emitClose(`native process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
    });
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport is closed");
    }
    this.child.stdin.write(line);
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandlers.push(handler);
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandlers.push(handler);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.emitClose("transport closed by extension");
    try {
      this.child.stdin.end();
    } catch {
      // The stream may already be closed.
    }
  }

  private emitLine(line: string): void {
    for (const handler of this.lineHandlers) {
      handler(line);
    }
  }

  private emitClose(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const handler of this.closeHandlers) {
      handler(reason);
    }
  }
}

export class InMemoryTransport implements IpcTransport {
  private readonly lineHandlers: Array<(line: string) => void> = [];
  private readonly closeHandlers: Array<(reason: string) => void> = [];
  private closed = false;

  constructor(private readonly peer: (line: string, reply: (line: string) => void) => void) {}

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport is closed");
    }
    this.peer(line, (replyLine) => this.receive(replyLine));
  }

  receive(line: string): void {
    if (this.closed) {
      return;
    }
    for (const handler of this.lineHandlers) {
      handler(line);
    }
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandlers.push(handler);
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandlers.push(handler);
  }

  close(): void {
    this.simulateClose("transport closed by extension");
  }

  simulateClose(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const handler of this.closeHandlers) {
      handler(reason);
    }
  }
}

export function sendMessage(transport: IpcTransport, message: unknown): void {
  transport.send(encodeLine(message));
}
