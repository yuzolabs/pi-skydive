import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_NAME, verifyStartup } from "./index";
import { IntegrityError } from "./integrity/startup";

describe("package", () => {
  test("exports package name", () => {
    expect(PACKAGE_NAME).toBe("pi-skydive");
  });

  test("verifies packaged substitute assets at startup", () => {
    expect(() => verifyStartup()).not.toThrow();
  });

  test("refuses startup when assets are missing", () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), "skydive-missing-assets-"));
    try {
      expect(() => verifyStartup({ assetRoot: emptyRoot })).toThrow(IntegrityError);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});
