import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseBrowserManifest } from "./manifest";
import { CHROMIUM_CANDIDATE, PLAYWRIGHT_CORE_VERSION } from "./playwright";

describe("browser asset manifest", () => {
  test("parses the pinned browser manifest and matches the driver constants", () => {
    const manifestPath = join(import.meta.dir, "../../packages/browser-win32-x64/manifest.json");
    const manifest = parseBrowserManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    expect(manifest.package.name).toBe("pi-skydive-browser-win32-x64");
    expect(manifest.playwrightCore.version).toBe(PLAYWRIGHT_CORE_VERSION);
    expect(manifest.chromium.candidate).toBe(CHROMIUM_CANDIDATE);
    expect(manifest.playwrightCore.redistribution).toBe("pending_confirmation");
    expect(manifest.chromium.compatibility).toBe("unverified");
  });

  test("rejects a manifest with an unsupported schema version", () => {
    expect(() => parseBrowserManifest({ schema_version: 2 })).toThrow("schema_version must be 1");
  });
});
