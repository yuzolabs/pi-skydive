import { createRequire } from "node:module";
import { dirname } from "node:path";
import { TRUSTED_KEYS } from "./trusted-keys";
import { type IntegrityIssue, type TrustedKeyMap, verifyInstallation } from "./verify";

export class IntegrityError extends Error {
  readonly issues: IntegrityIssue[];

  constructor(issues: IntegrityIssue[]) {
    const summary = issues.map((entry) => `${entry.code}: ${entry.path}`).join(", ");
    super(`asset integrity check failed: ${summary}`);
    this.name = "IntegrityError";
    this.issues = issues;
  }
}

export function defaultAssetRoot(): string {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve("pi-skydive-win32-x64/package.json"));
}

export interface AssertInstallationOptions {
  assetRoot?: string;
  trustedKeys?: TrustedKeyMap;
}

export function assertInstallationIntact(options: AssertInstallationOptions = {}): void {
  const assetRoot = options.assetRoot ?? defaultAssetRoot();
  const trustedKeys = options.trustedKeys ?? TRUSTED_KEYS;
  const result = verifyInstallation({ assetRoot, trustedKeys });
  if (!result.ok) {
    throw new IntegrityError(result.issues);
  }
}
