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

  test("records the stop reason and advances the interrupt generation once", () => {
    const stop = new StopController();
    expect(stop.interruptGeneration).toBe(0);
    const generations: number[] = [];
    const reasons: string[] = [];
    stop.onStop((reason, generation) => {
      reasons.push(reason);
      generations.push(generation);
    });
    expect(stop.stop("physical_takeover")).toBe(1);
    expect(stop.stop("emergency_stop")).toBe(1);
    expect(stop.stopReason).toBe("physical_takeover");
    expect(stop.interruptGeneration).toBe(1);
    expect(reasons).toEqual(["physical_takeover"]);
    expect(generations).toEqual([1]);
    stop.reset();
    expect(stop.isStopped).toBe(false);
    expect(stop.stopReason).toBeNull();
    expect(stop.stop("speech_started")).toBe(2);
  });

  test("invokes late stop listeners immediately", () => {
    const stop = new StopController();
    stop.stop("emergency_stop");
    const received: Array<{ reason: string; generation: number }> = [];
    stop.onStop((reason, generation) => {
      received.push({ reason, generation });
    });
    expect(received).toEqual([{ reason: "emergency_stop", generation: 1 }]);
  });

  test("keeps permanent listeners across reset and notifies them again", () => {
    const stop = new StopController();
    const received: string[] = [];
    stop.onStop((reason) => {
      received.push(reason);
    });
    stop.stop("emergency_stop");
    stop.reset();
    stop.stop("physical_takeover");
    expect(received).toEqual(["emergency_stop", "physical_takeover"]);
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
