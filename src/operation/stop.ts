export type StopReason =
  "speech_started" | "physical_takeover" | "emergency_stop" | "transport_closed" | "user_stop";

export type StopListener = (reason: StopReason, generation: number) => void;

export class StopRequestedError extends Error {
  constructor() {
    super("operation stopped");
    this.name = "StopRequestedError";
  }
}

export class StopController {
  private stopped = false;
  private reason: StopReason | null = null;
  private generation = 0;
  private readonly listeners = new Set<StopListener>();

  get isStopped(): boolean {
    return this.stopped;
  }

  get stopReason(): StopReason | null {
    return this.reason;
  }

  get interruptGeneration(): number {
    return this.generation;
  }

  stop(reason: StopReason = "emergency_stop"): number {
    if (this.stopped) {
      return this.generation;
    }
    this.stopped = true;
    this.reason = reason;
    this.generation += 1;
    const listeners = [...this.listeners];
    for (const listener of listeners) {
      listener(reason, this.generation);
    }
    return this.generation;
  }

  reset(): void {
    this.stopped = false;
    this.reason = null;
  }

  onStop(listener: StopListener): () => void {
    this.listeners.add(listener);
    if (this.stopped) {
      listener(this.reason ?? "emergency_stop", this.generation);
    }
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

export async function awaitWithStop<T>(promise: Promise<T>, stop: StopController): Promise<T> {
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
