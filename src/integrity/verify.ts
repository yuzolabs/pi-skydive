import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { type AssetManifest, ManifestParseError, parseAssetManifest } from "./manifest";

export interface TrustedKey {
  algorithm: "ed25519";
  publicKeyPem: string;
}

export type TrustedKeyMap = Record<string, TrustedKey>;

export interface ManifestSignature {
  algorithm: "ed25519";
  key_id: string;
  signature: string;
}

export type IntegrityIssueCode =
  | "manifest_missing"
  | "manifest_invalid"
  | "signature_invalid"
  | "unknown_key"
  | "asset_missing"
  | "asset_path_invalid"
  | "asset_size_mismatch"
  | "asset_hash_mismatch";

export interface IntegrityIssue {
  code: IntegrityIssueCode;
  path: string;
  message: string;
}

export type VerificationResult =
  { ok: true; manifest: AssetManifest } | { ok: false; issues: IntegrityIssue[] };

export interface VerifyInstallationOptions {
  assetRoot: string;
  trustedKeys: TrustedKeyMap;
  manifestFileName?: string;
  signatureFileName?: string;
}

function issue(code: IntegrityIssueCode, path: string, message: string): IntegrityIssue {
  return { code, path, message };
}

function readOptionalFile(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function parseSignature(value: unknown): ManifestSignature | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.algorithm !== "ed25519") {
    return null;
  }
  if (typeof record.key_id !== "string" || record.key_id.length === 0) {
    return null;
  }
  if (typeof record.signature !== "string" || record.signature.length === 0) {
    return null;
  }
  return {
    algorithm: "ed25519",
    key_id: record.key_id,
    signature: record.signature,
  };
}

function verifySignature(
  manifestBytes: Buffer,
  signature: ManifestSignature,
  trustedKeys: TrustedKeyMap,
): IntegrityIssue | null {
  const key = trustedKeys[signature.key_id];
  if (key === undefined) {
    return issue("unknown_key", "manifest.sig.json", `unknown signing key: ${signature.key_id}`);
  }
  try {
    const publicKey = createPublicKey(key.publicKeyPem);
    const signatureBytes = Buffer.from(signature.signature, "base64");
    const valid = verify(null, manifestBytes, publicKey, signatureBytes);
    if (!valid) {
      return issue("signature_invalid", "manifest.sig.json", "manifest signature is invalid");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return issue("signature_invalid", "manifest.sig.json", `cannot verify signature: ${message}`);
  }
  return null;
}

function resolveAssetPath(assetRoot: string, assetPath: string): string | null {
  const root = resolve(assetRoot);
  const resolved = resolve(root, assetPath);
  const rel = relative(root, resolved);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

function verifyAsset(
  assetRoot: string,
  asset: AssetManifest["assets"][number],
): IntegrityIssue | null {
  const resolved = resolveAssetPath(assetRoot, asset.path);
  if (resolved === null) {
    return issue("asset_path_invalid", asset.path, "asset path escapes the asset root");
  }
  let size: number;
  try {
    size = statSync(resolved).size;
  } catch {
    return issue("asset_missing", asset.path, "required asset is missing");
  }
  if (size !== asset.size) {
    return issue("asset_size_mismatch", asset.path, `expected ${asset.size} bytes, found ${size}`);
  }
  const bytes = readOptionalFile(resolved);
  if (bytes === null) {
    return issue("asset_missing", asset.path, "required asset cannot be read");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256) {
    return issue("asset_hash_mismatch", asset.path, "asset hash does not match the manifest");
  }
  return null;
}

export function verifyInstallation(options: VerifyInstallationOptions): VerificationResult {
  const manifestPath = resolve(options.assetRoot, options.manifestFileName ?? "manifest.json");
  const signaturePath = resolve(
    options.assetRoot,
    options.signatureFileName ?? "manifest.sig.json",
  );

  const manifestBytes = readOptionalFile(manifestPath);
  if (manifestBytes === null) {
    return {
      ok: false,
      issues: [issue("manifest_missing", manifestPath, "asset manifest is missing")],
    };
  }

  const signatureBytes = readOptionalFile(signaturePath);
  if (signatureBytes === null) {
    return {
      ok: false,
      issues: [issue("signature_invalid", signaturePath, "manifest signature is missing")],
    };
  }

  let signatureValue: unknown;
  try {
    signatureValue = JSON.parse(signatureBytes.toString("utf8"));
  } catch {
    return {
      ok: false,
      issues: [issue("signature_invalid", signaturePath, "manifest signature is not valid JSON")],
    };
  }
  const signature = parseSignature(signatureValue);
  if (signature === null) {
    return {
      ok: false,
      issues: [
        issue("signature_invalid", signaturePath, "manifest signature has an invalid shape"),
      ],
    };
  }

  const signatureIssue = verifySignature(manifestBytes, signature, options.trustedKeys);
  if (signatureIssue !== null) {
    return { ok: false, issues: [signatureIssue] };
  }

  let manifest: AssetManifest;
  try {
    manifest = parseAssetManifest(JSON.parse(manifestBytes.toString("utf8")));
  } catch (error) {
    const message =
      error instanceof ManifestParseError || error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      issues: [issue("manifest_invalid", manifestPath, `invalid manifest: ${message}`)],
    };
  }

  const issues: IntegrityIssue[] = [];
  for (const asset of manifest.assets) {
    const assetIssue = verifyAsset(options.assetRoot, asset);
    if (assetIssue !== null) {
      issues.push(assetIssue);
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, manifest };
}
