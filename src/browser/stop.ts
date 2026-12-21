export class StopRequestedError extends Error {
  constructor() {
    super("operation stopped");
    this.name = "StopRequestedError";
  }
}

export class StopController {
  private stopped = false;
  private readonly listeners = new Set<() => void>();

  get isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const listeners = [...this.listeners];
    this.listeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }

  onStop(listener: () => void): () => void {
    if (this.stopped) {
      listener();
      return () => {};
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  throwIfStopped(): void {
    if (this.stopped) {
      throw new StopRequestedError();
    }
  }
}

export function waitForStop(stop: StopController, delayMs: number): Promise<void> {
  if (stop.isStopped) {
    return Promise.resolve();
  }
  return new Promise((resolveWait) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      unsubscribe?.();
      resolveWait();
    };
    timer = setTimeout(finish, delayMs);
    unsubscribe = stop.onStop(finish);
  });
}

export interface RetryOptions {
  readonly attempts: number;
  readonly delayMs: number;
}

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  stop: StopController,
  options: RetryOptions,
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    stop.throwIfStopped();
    try {
      return await operation(attempt);
    } catch (error) {
      if (stop.isStopped || error instanceof StopRequestedError) {
        throw new StopRequestedError();
      }
      lastError = error;
      if (attempt === attempts) {
        break;
      }
      await waitForStop(stop, options.delayMs);
      stop.throwIfStopped();
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
