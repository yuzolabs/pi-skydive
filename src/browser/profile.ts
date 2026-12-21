import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { BrowserProfile } from "./types";

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type ProfileDenyReason =
  "invalid_profile_id" | "profile_outside_dedicated_root" | "shared_browser_profile_forbidden";

export type ProfileResult =
  | { readonly kind: "ok"; readonly profile: BrowserProfile }
  | { readonly kind: "denied"; readonly reason: ProfileDenyReason };

export type CookieImportDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "denied"; readonly reason: "cookie_copy_forbidden" };

function realPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync.native(resolved);
  } catch {
    const parent = dirname(resolved);
    if (parent === resolved) {
      return resolved;
    }
    return join(realPath(parent), basename(resolved));
  }
}

function normalizeForComparison(path: string): string {
  const resolved = realPath(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isWithinDirectory(parent: string, child: string): boolean {
  const parentResolved = normalizeForComparison(parent);
  const childResolved = normalizeForComparison(child);
  if (parentResolved === childResolved) {
    return true;
  }
  const prefix = parentResolved.endsWith(sep) ? parentResolved : `${parentResolved}${sep}`;
  return childResolved.startsWith(prefix);
}

export function createDedicatedProfile(input: {
  readonly baseDir: string;
  readonly profileId: string;
  readonly sharedBrowserRoots?: readonly string[];
}): ProfileResult {
  if (!PROFILE_ID_PATTERN.test(input.profileId)) {
    return { kind: "denied", reason: "invalid_profile_id" };
  }
  const dedicatedRoot = realPath(input.baseDir);
  const directory = resolve(dedicatedRoot, input.profileId);
  if (directory === dedicatedRoot || !isWithinDirectory(dedicatedRoot, directory)) {
    return { kind: "denied", reason: "profile_outside_dedicated_root" };
  }
  for (const sharedRoot of input.sharedBrowserRoots ?? []) {
    if (isWithinDirectory(sharedRoot, directory) || isWithinDirectory(directory, sharedRoot)) {
      return { kind: "denied", reason: "shared_browser_profile_forbidden" };
    }
  }
  return {
    kind: "ok",
    profile: { profileId: input.profileId, directory, dedicated: true },
  };
}

export function evaluateCookieImport(input: {
  readonly dedicatedRoot: string;
  readonly sourceDir: string;
}): CookieImportDecision {
  if (isWithinDirectory(input.dedicatedRoot, input.sourceDir)) {
    return { kind: "allow" };
  }
  return { kind: "denied", reason: "cookie_copy_forbidden" };
}

export function commonSharedBrowserRoots(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const roots: string[] = [];
  const localAppData = env.LOCALAPPDATA;
  if (localAppData !== undefined && localAppData.length > 0) {
    for (const relative of [
      "Google/Chrome/User Data",
      "Microsoft/Edge/User Data",
      "BraveSoftware/Brave-Browser/User Data",
    ]) {
      roots.push(resolve(localAppData, relative));
    }
  }
  const appData = env.APPDATA;
  if (appData !== undefined && appData.length > 0) {
    roots.push(resolve(appData, "Mozilla/Firefox/Profiles"));
  }
  return roots;
}

export function defaultProfileBaseDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env.SKYDIVE_BROWSER_PROFILE_DIR;
  if (override !== undefined && override.length > 0) {
    return resolve(override);
  }
  return join(homedir(), ".pi-skydive", "browser-profiles");
}
