import { describe, expect, test } from "bun:test";
import { StopController, StopRequestedError, waitForStop, withRetry } from "./stop";

describe("stop controller", () => {
  test("notifies listeners once and makes waitForStop resolve early", async () => {
    const stop = new StopController();
    let notified = 0;
    stop.onStop(() => {
      notified += 1;
    });
    const waiting = waitForStop(stop, 60_000);
    const startedAt = performance.now();
    stop.stop();
    await waiting;
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(notified).toBe(1);
    stop.stop();
    expect(notified).toBe(1);
  });

  test("retries until the operation succeeds", async () => {
    const stop = new StopController();
    let attempts = 0;
    const value = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw new Error("transient");
        }
        return "ok";
      },
      stop,
      { attempts: 5, delayMs: 1 },
    );
    expect(value).toBe("ok");
    expect(attempts).toBe(3);
  });

  test("aborts the pending retry wait when stop fires", async () => {
    const stop = new StopController();
    let attempts = 0;
    const startedAt = performance.now();
    const pending = withRetry(
      async () => {
        attempts += 1;
        throw new Error("always fails");
      },
      stop,
      { attempts: 5, delayMs: 60_000 },
    );
    setTimeout(() => {
      stop.stop();
    }, 10);
    await expect(pending).rejects.toBeInstanceOf(StopRequestedError);
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(attempts).toBe(1);
  });

  test("does not start an operation after stop", async () => {
    const stop = new StopController();
    stop.stop();
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts += 1;
          return 1;
        },
        stop,
        { attempts: 3, delayMs: 0 },
      ),
    ).rejects.toBeInstanceOf(StopRequestedError);
    expect(attempts).toBe(0);
  });
});
