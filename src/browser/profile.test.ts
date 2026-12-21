import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  commonSharedBrowserRoots,
  createDedicatedProfile,
  evaluateCookieImport,
  isWithinDirectory,
} from "./profile";

describe("dedicated browser profile", () => {
  const baseDir = join(tmpdir(), "skydive-browser-profiles");

  test("creates a profile directory inside the dedicated root", () => {
    const result = createDedicatedProfile({ baseDir, profileId: "default" });
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.profile.directory).toBe(resolve(baseDir, "default"));
      expect(result.profile.dedicated).toBe(true);
    }
  });

  test("rejects profile ids that are not simple slugs", () => {
    for (const profileId of ["", "../escape", "a/b", "UPPER", "has space", "-leading"]) {
      expect(createDedicatedProfile({ baseDir, profileId })).toEqual({
        kind: "denied",
        reason: "invalid_profile_id",
      });
    }
  });

  test("rejects a profile inside a shared browser profile root", () => {
    expect(
      createDedicatedProfile({
        baseDir,
        profileId: "default",
        sharedBrowserRoots: [baseDir],
      }),
    ).toEqual({ kind: "denied", reason: "shared_browser_profile_forbidden" });
  });

  test("never imports cookies from another browser profile", () => {
    const sharedChrome = join(tmpdir(), "Google", "Chrome", "User Data");
    expect(evaluateCookieImport({ dedicatedRoot: baseDir, sourceDir: sharedChrome })).toEqual({
      kind: "denied",
      reason: "cookie_copy_forbidden",
    });
    expect(
      evaluateCookieImport({ dedicatedRoot: baseDir, sourceDir: join(baseDir, "default") }),
    ).toEqual({ kind: "allow" });
  });

  test("detects nested directories without prefix false positives", () => {
    expect(isWithinDirectory(baseDir, join(baseDir, "default"))).toBe(true);
    expect(isWithinDirectory(baseDir, baseDir)).toBe(true);
    expect(isWithinDirectory(baseDir, `${baseDir}-other`)).toBe(false);
  });

  test("lists common shared browser roots from the environment", () => {
    const roots = commonSharedBrowserRoots({
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
    });
    expect(roots.some((root) => root.includes("Chrome"))).toBe(true);
    expect(roots.some((root) => root.includes("Firefox"))).toBe(true);
  });
});
