export interface BrowserComponentPin {
  readonly source: string;
  readonly license: string;
  readonly redistribution: string;
}

export interface BrowserManifest {
  readonly schemaVersion: 1;
  readonly package: { readonly name: string; readonly version: string };
  readonly playwrightCore: BrowserComponentPin & { readonly version: string };
  readonly chromium: BrowserComponentPin & {
    readonly candidate: string;
    readonly compatibility: string;
    readonly assets: readonly unknown[];
  };
  readonly notes: readonly string[];
}

export class BrowserManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserManifestError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new BrowserManifestError(`${context}.${key} must be a non-empty string`);
  }
  return value;
}

function requireRecord(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new BrowserManifestError(`${context} must be an object`);
  }
  return value;
}

export function parseBrowserManifest(value: unknown): BrowserManifest {
  const root = requireRecord(value, "manifest");
  if (root.schema_version !== 1) {
    throw new BrowserManifestError("schema_version must be 1");
  }
  const packageRecord = requireRecord(root.package, "package");
  const playwright = requireRecord(root.playwright_core, "playwright_core");
  const chromium = requireRecord(root.chromium, "chromium");
  const rawAssets = chromium.assets;
  if (!Array.isArray(rawAssets)) {
    throw new BrowserManifestError("chromium.assets must be an array");
  }
  const rawNotes = root.notes;
  if (!Array.isArray(rawNotes) || rawNotes.some((note) => typeof note !== "string")) {
    throw new BrowserManifestError("notes must be an array of strings");
  }
  return {
    schemaVersion: 1,
    package: {
      name: requireString(packageRecord, "name", "package"),
      version: requireString(packageRecord, "version", "package"),
    },
    playwrightCore: {
      version: requireString(playwright, "version", "playwright_core"),
      source: requireString(playwright, "source", "playwright_core"),
      license: requireString(playwright, "license", "playwright_core"),
      redistribution: requireString(playwright, "redistribution", "playwright_core"),
    },
    chromium: {
      candidate: requireString(chromium, "candidate", "chromium"),
      source: requireString(chromium, "source", "chromium"),
      license: requireString(chromium, "license", "chromium"),
      compatibility: requireString(chromium, "compatibility", "chromium"),
      redistribution: requireString(chromium, "redistribution", "chromium"),
      assets: rawAssets,
    },
    notes: rawNotes,
  };
}
