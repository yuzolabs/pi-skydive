import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BrowserDependencyError,
  CHROMIUM_CANDIDATE,
  isPlaywrightCoreModule,
  loadPlaywrightCore,
  PLAYWRIGHT_CORE_VERSION,
} from "./playwright";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("playwright-core loader", () => {
  test("accepts a module that exposes chromium.launchPersistentContext", async () => {
    const fake = { chromium: { launchPersistentContext: async () => ({}) } };
    expect(isPlaywrightCoreModule(fake)).toBe(true);
    const loaded = await loadPlaywrightCore(async () => fake);
    expect(loaded).toBe(fake);
  });

  test("rejects a module without chromium.launchPersistentContext", async () => {
    expect(isPlaywrightCoreModule({ chromium: {} })).toBe(false);
    await expect(loadPlaywrightCore(async () => ({ chromium: {} }))).rejects.toBeInstanceOf(
      BrowserDependencyError,
    );
  });

  test("explains that adding playwright-core requires approval when it is missing", async () => {
    await expect(
      loadPlaywrightCore(async () => {
        throw new Error("Cannot find package");
      }),
    ).rejects.toThrow("adding the dependency requires approval");
  });

  test("pins the browser manifest to the declared versions and pending status", () => {
    const manifestPath = join(import.meta.dir, "../../packages/browser-win32-x64/manifest.json");
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isRecord(manifest)) {
      throw new Error("browser manifest must be an object");
    }
    const playwright = manifest.playwright_core;
    const chromium = manifest.chromium;
    if (!isRecord(playwright) || !isRecord(chromium)) {
      throw new Error("browser manifest sections are missing");
    }
    expect(playwright.version).toBe(PLAYWRIGHT_CORE_VERSION);
    expect(chromium.candidate).toBe(CHROMIUM_CANDIDATE);
    expect(chromium.compatibility).toBe("unverified");
    expect(playwright.redistribution).toBe("pending_confirmation");
    expect(chromium.redistribution).toBe("pending_confirmation");
  });
});
