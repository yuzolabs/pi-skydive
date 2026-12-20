export interface AssetProvenance {
  source: string;
  revision: string;
}

export interface AssetNotice {
  component: string;
  license: string;
  source: string;
  attribution: string;
}

export interface AssetEntry {
  id: string;
  path: string;
  sha256: string;
  size: number;
  provenance: AssetProvenance;
  notice: AssetNotice;
}

export interface AssetManifest {
  schemaVersion: 1;
  package: { name: string; version: string };
  assets: AssetEntry[];
  notices: AssetNotice[];
}

export class ManifestParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestParseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ManifestParseError(`${context}.${key} must be a non-empty string`);
  }
  return value;
}

function parseNotice(value: unknown, context: string): AssetNotice {
  if (!isRecord(value)) {
    throw new ManifestParseError(`${context} must be an object`);
  }
  return {
    component: requireString(value, "component", context),
    license: requireString(value, "license", context),
    source: requireString(value, "source", context),
    attribution: requireString(value, "attribution", context),
  };
}

function parseProvenance(value: unknown, context: string): AssetProvenance {
  if (!isRecord(value)) {
    throw new ManifestParseError(`${context} must be an object`);
  }
  return {
    source: requireString(value, "source", context),
    revision: requireString(value, "revision", context),
  };
}

function isSafeRelativePath(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("\\") || path.includes("\\")) {
    return false;
  }
  return !path.split("/").includes("..") && !path.includes("\0");
}

function parseAsset(value: unknown, index: number): AssetEntry {
  const context = `assets[${index}]`;
  if (!isRecord(value)) {
    throw new ManifestParseError(`${context} must be an object`);
  }
  const id = requireString(value, "id", context);
  const path = requireString(value, "path", context);
  if (!isSafeRelativePath(path)) {
    throw new ManifestParseError(`${context}.path must be a safe relative path`);
  }
  const sha256 = requireString(value, "sha256", context);
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new ManifestParseError(`${context}.sha256 must be 64 lowercase hex characters`);
  }
  const size = value.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
    throw new ManifestParseError(`${context}.size must be a non-negative integer`);
  }
  return {
    id,
    path,
    sha256,
    size,
    provenance: parseProvenance(value.provenance, `${context}.provenance`),
    notice: parseNotice(value.notice, `${context}.notice`),
  };
}

export function parseAssetManifest(value: unknown): AssetManifest {
  if (!isRecord(value)) {
    throw new ManifestParseError("manifest must be an object");
  }
  if (value.schema_version !== 1) {
    throw new ManifestParseError("schema_version must be 1");
  }
  const packageValue = value.package;
  if (!isRecord(packageValue)) {
    throw new ManifestParseError("package must be an object");
  }
  const packageName = requireString(packageValue, "name", "package");
  const packageVersion = requireString(packageValue, "version", "package");

  const rawAssets = value.assets;
  if (!Array.isArray(rawAssets) || rawAssets.length === 0) {
    throw new ManifestParseError("assets must be a non-empty array");
  }
  const assets = rawAssets.map((asset, index) => parseAsset(asset, index));

  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (const asset of assets) {
    if (seenIds.has(asset.id)) {
      throw new ManifestParseError(`duplicate asset id: ${asset.id}`);
    }
    if (seenPaths.has(asset.path)) {
      throw new ManifestParseError(`duplicate asset path: ${asset.path}`);
    }
    seenIds.add(asset.id);
    seenPaths.add(asset.path);
  }

  const rawNotices = value.notices;
  if (!Array.isArray(rawNotices) || rawNotices.length === 0) {
    throw new ManifestParseError("notices must be a non-empty array");
  }
  const notices = rawNotices.map((notice, index) => parseNotice(notice, `notices[${index}]`));

  return {
    schemaVersion: 1,
    package: { name: packageName, version: packageVersion },
    assets,
    notices,
  };
}
