import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertInstallationIntact, defaultAssetRoot, IntegrityError } from "./startup";
import { TRUSTED_KEYS } from "./trusted-keys";
import type { TrustedKeyMap } from "./verify";
import { verifyInstallation } from "./verify";

interface Fixture {
  root: string;
  trustedKeys: TrustedKeyMap;
  manifestBytes: Buffer;
  privateKey: KeyObject;
}

const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function notice() {
  return {
    component: "test component",
    license: "MIT",
    source: "https://example.invalid/source",
    attribution: "test attribution",
  };
}

function manifestFor(content: Buffer) {
  return {
    schema_version: 1,
    package: { name: "pi-skydive-win32-x64", version: "0.1.0" },
    assets: [
      {
        id: "probe",
        path: "assets/probe.bin",
        sha256: createHash("sha256").update(content).digest("hex"),
        size: content.length,
        provenance: { source: "https://example.invalid/source", revision: "test-revision" },
        notice: notice(),
      },
    ],
    notices: [notice()],
  };
}

function signManifest(manifestBytes: Buffer, privateKey: Fixture["privateKey"]): string {
  return JSON.stringify({
    algorithm: "ed25519",
    key_id: "test-key",
    signature: sign(null, manifestBytes, privateKey).toString("base64"),
  });
}

function createFixture(content = Buffer.from("probe-bytes")): Fixture {
  const root = mkdtempSync(join(tmpdir(), "skydive-integrity-"));
  createdRoots.push(root);
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "assets", "probe.bin"), content);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifestFor(content), null, 2)}\n`);
  writeFileSync(join(root, "manifest.json"), manifestBytes);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trustedKeys: TrustedKeyMap = {
    "test-key": {
      algorithm: "ed25519",
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    },
  };
  writeFileSync(join(root, "manifest.sig.json"), signManifest(manifestBytes, privateKey));
  return { root, trustedKeys, manifestBytes, privateKey };
}

describe("verifyInstallation", () => {
  test("accepts a signed manifest whose assets match", () => {
    const fixture = createFixture();
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.package.name).toBe("pi-skydive-win32-x64");
      expect(result.manifest.assets).toHaveLength(1);
    }
  });

  test("rejects a missing asset", () => {
    const fixture = createFixture();
    rmSync(join(fixture.root, "assets", "probe.bin"));
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["asset_missing"]);
    }
  });

  test("rejects a corrupted asset with the same size", () => {
    const fixture = createFixture(Buffer.from("probe-bytes"));
    writeFileSync(join(fixture.root, "assets", "probe.bin"), Buffer.from("PROBE-BYTES"));
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["asset_hash_mismatch"]);
    }
  });

  test("rejects a size mismatch", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.root, "assets", "probe.bin"), Buffer.from("longer-probe-bytes"));
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["asset_size_mismatch"]);
    }
  });

  test("rejects a modified manifest whose signature no longer matches", () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, "manifest.json"),
      Buffer.concat([fixture.manifestBytes, Buffer.from("\n")]),
    );
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["signature_invalid"]);
    }
  });

  test("rejects an unknown signing key", () => {
    const fixture = createFixture();
    const result = verifyInstallation({ assetRoot: fixture.root, trustedKeys: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["unknown_key"]);
    }
  });

  test("rejects a signed manifest with an invalid shape", () => {
    const fixture = createFixture();
    const invalidBytes = Buffer.from(
      JSON.stringify({
        schema_version: 1,
        package: { name: "pi-skydive-win32-x64", version: "0.1.0" },
        assets: [],
        notices: [notice()],
      }),
    );
    writeFileSync(join(fixture.root, "manifest.json"), invalidBytes);
    writeFileSync(
      join(fixture.root, "manifest.sig.json"),
      signManifest(invalidBytes, fixture.privateKey),
    );
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["manifest_invalid"]);
    }
  });

  test("rejects an asset path that escapes the root", () => {
    const fixture = createFixture();
    const manifest = manifestFor(Buffer.from("probe-bytes"));
    const firstAsset = manifest.assets[0];
    if (firstAsset !== undefined) {
      firstAsset.path = "../outside.bin";
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    writeFileSync(join(fixture.root, "manifest.json"), manifestBytes);
    writeFileSync(
      join(fixture.root, "manifest.sig.json"),
      signManifest(manifestBytes, fixture.privateKey),
    );
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["manifest_invalid"]);
    }
  });

  test("rejects a missing manifest", () => {
    const fixture = createFixture();
    rmSync(join(fixture.root, "manifest.json"));
    const result = verifyInstallation({
      assetRoot: fixture.root,
      trustedKeys: fixture.trustedKeys,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((entry) => entry.code)).toEqual(["manifest_missing"]);
    }
  });
});

describe("assertInstallationIntact", () => {
  test("accepts the packaged substitute asset with the committed key", () => {
    const result = verifyInstallation({
      assetRoot: defaultAssetRoot(),
      trustedKeys: TRUSTED_KEYS,
    });
    expect(result.ok).toBe(true);
  });

  test("refuses startup when an asset is tampered", () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.root, "assets", "probe.bin"), Buffer.from("PROBE-BYTES"));
    expect(() =>
      assertInstallationIntact({ assetRoot: fixture.root, trustedKeys: fixture.trustedKeys }),
    ).toThrow(IntegrityError);
    try {
      assertInstallationIntact({ assetRoot: fixture.root, trustedKeys: fixture.trustedKeys });
    } catch (error) {
      expect(error).toBeInstanceOf(IntegrityError);
      const integrityError = error as IntegrityError;
      expect(integrityError.issues.map((entry) => entry.code)).toContain("asset_hash_mismatch");
      expect(integrityError.message).toContain("asset_hash_mismatch");
    }
  });
});
