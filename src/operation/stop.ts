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
  private interrupted = false;
  private reason: StopReason | null = null;
  private generation = 0;
  private readonly stopListeners = new Set<StopListener>();
  private readonly interruptListeners = new Set<StopListener>();
  private readonly abortListeners = new Set<StopListener>();

  get isStopped(): boolean {
    return this.stopped;
  }

  get isInterrupted(): boolean {
    return this.interrupted && !this.stopped;
  }

  get isAborted(): boolean {
    return this.stopped || this.interrupted;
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
    this.interrupted = false;
    this.reason = reason;
    this.generation += 1;
    const generation = this.generation;
    this.notify(this.abortListeners, reason, generation);
    this.notify(this.stopListeners, reason, generation);
    return generation;
  }

  interrupt(reason: StopReason = "speech_started"): number {
    if (this.stopped) {
      return this.generation;
    }
    this.interrupted = true;
    this.reason = reason;
    this.generation += 1;
    const generation = this.generation;
    this.notify(this.abortListeners, reason, generation);
    this.notify(this.interruptListeners, reason, generation);
    return generation;
  }

  resume(): void {
    if (this.stopped) {
      return;
    }
    this.interrupted = false;
    this.reason = null;
  }

  reset(): void {
    this.stopped = false;
    this.interrupted = false;
    this.reason = null;
  }

  onStop(listener: StopListener): () => void {
    return this.subscribe(this.stopListeners, listener, this.stopped);
  }

  onInterrupt(listener: StopListener): () => void {
    return this.subscribe(this.interruptListeners, listener, this.isInterrupted);
  }

  onAbort(listener: StopListener): () => void {
    return this.subscribe(this.abortListeners, listener, this.isAborted);
  }

  throwIfStopped(): void {
    if (this.isAborted) {
      throw new StopRequestedError();
    }
  }

  private subscribe(set: Set<StopListener>, listener: StopListener, fireNow: boolean): () => void {
    set.add(listener);
    if (fireNow) {
      listener(this.reason ?? "emergency_stop", this.generation);
    }
    return () => {
      set.delete(listener);
    };
  }

  private notify(set: Set<StopListener>, reason: StopReason, generation: number): void {
    for (const listener of [...set]) {
      listener(reason, generation);
    }
  }
}

export type StopWaitMode = "abort" | "terminal";

function isHalted(stop: StopController, mode: StopWaitMode): boolean {
  return mode === "terminal" ? stop.isStopped : stop.isAborted;
}

function subscribeHalt(stop: StopController, mode: StopWaitMode, listener: () => void): () => void {
  return mode === "terminal" ? stop.onStop(listener) : stop.onAbort(listener);
}

export async function awaitWithStop<T>(
  promise: Promise<T>,
  stop: StopController,
  mode: StopWaitMode = "abort",
): Promise<T> {
  void promise.catch(() => undefined);
  let unsubscribe: () => void = () => {};
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        unsubscribe = subscribeHalt(stop, mode, () => {
          reject(new StopRequestedError());
        });
      }),
    ]);
  } finally {
    unsubscribe();
  }
}

export function waitForStop(
  stop: StopController,
  delayMs: number,
  mode: StopWaitMode = "abort",
): Promise<void> {
  if (isHalted(stop, mode)) {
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
    unsubscribe = subscribeHalt(stop, mode, finish);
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
  mode: StopWaitMode = "abort",
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (isHalted(stop, mode)) {
      throw new StopRequestedError();
    }
    try {
      return await operation(attempt);
    } catch (error) {
      if (isHalted(stop, mode) || error instanceof StopRequestedError) {
        throw new StopRequestedError();
      }
      lastError = error;
      if (attempt === attempts) {
        break;
      }
      await waitForStop(stop, options.delayMs, mode);
      if (isHalted(stop, mode)) {
        throw new StopRequestedError();
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
