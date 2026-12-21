import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { IntegrityError } from "../integrity/startup";
import type { TrustedKeyMap } from "../integrity/verify";
import { PACKAGED_NATIVE_ASSET_ID, resolveNativeBinaryInfo } from "./native-process";

const executable = process.platform === "win32" ? "pi-skydive-native.exe" : "pi-skydive-native";

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface SignedAssetRoot {
  root: string;
  trustedKeys: TrustedKeyMap;
  nativePath: string | null;
}

function createSignedAssetRoot(includeNativeHelper: boolean): SignedAssetRoot {
  const root = mkdtempSync(join(tmpdir(), "skydive-native-assets-"));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const notice = {
    component: "pi-skydive native helper",
    license: "MIT",
    source: "https://github.com/yuzolabs/pi-skydive",
    attribution: "yuzolabs/pi-skydive",
  };
  const provenance = {
    source: "https://github.com/yuzolabs/pi-skydive",
    revision: "test",
  };
  let nativePath: string | null = null;
  let assets: Array<Record<string, unknown>>;
  if (includeNativeHelper) {
    mkdirSync(join(root, "runtime"), { recursive: true });
    const bytes = Buffer.from("MZ-native-helper");
    nativePath = join(root, "runtime", executable);
    writeFileSync(nativePath, bytes);
    assets = [
      {
        id: PACKAGED_NATIVE_ASSET_ID,
        path: `runtime/${executable}`,
        sha256: sha256(bytes),
        size: bytes.length,
        provenance,
        notice,
      },
    ];
  } else {
    const bytes = Buffer.from("probe");
    writeFileSync(join(root, "probe.bin"), bytes);
    assets = [
      {
        id: "probe",
        path: "probe.bin",
        sha256: sha256(bytes),
        size: bytes.length,
        provenance,
        notice,
      },
    ];
  }
  const manifest = {
    schema_version: 1,
    package: { name: "pi-skydive-win32-x64", version: "0.1.0" },
    assets,
    notices: [notice],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  writeFileSync(join(root, "manifest.json"), manifestBytes);
  const signature = sign(null, manifestBytes, privateKey).toString("base64");
  writeFileSync(
    join(root, "manifest.sig.json"),
    JSON.stringify({ algorithm: "ed25519", key_id: "test-key", signature }),
  );
  return {
    root,
    trustedKeys: { "test-key": { algorithm: "ed25519", publicKeyPem } },
    nativePath,
  };
}

function createDevelopmentRoot(): { root: string; releasePath: string } {
  const root = mkdtempSync(join(tmpdir(), "skydive-native-dev-"));
  const releaseDir = join(root, "release");
  mkdirSync(releaseDir, { recursive: true });
  const releasePath = join(releaseDir, executable);
  writeFileSync(releasePath, "dev-build");
  return { root, releasePath };
}

describe("resolveNativeBinaryInfo", () => {
  test("honors an explicit binary override", () => {
    const info = resolveNativeBinaryInfo({ configuredPath: "custom/pi-skydive-native.exe" });
    expect(info.source).toBe("override");
    expect(info.verified).toBe(false);
    expect(info.path).toBe(resolve("custom/pi-skydive-native.exe"));
  });

  test("returns a verified packaged binary when the manifest declares native-helper", () => {
    const signed = createSignedAssetRoot(true);
    try {
      const info = resolveNativeBinaryInfo({
        assetRoot: signed.root,
        trustedKeys: signed.trustedKeys,
        configuredPath: "",
        developmentRoot: join(signed.root, "dev"),
      });
      expect(info.source).toBe("packaged");
      expect(info.verified).toBe(true);
      expect(info.path).toBe(resolve(signed.root, "runtime", executable));
    } finally {
      rmSync(signed.root, { recursive: true, force: true });
    }
  });

  test("refuses a tampered packaged binary", () => {
    const signed = createSignedAssetRoot(true);
    try {
      if (signed.nativePath === null) {
        throw new Error("native path was not created");
      }
      writeFileSync(signed.nativePath, "MZ-tampered");
      expect(() =>
        resolveNativeBinaryInfo({
          assetRoot: signed.root,
          trustedKeys: signed.trustedKeys,
          configuredPath: "",
          developmentRoot: join(signed.root, "dev"),
        }),
      ).toThrow(IntegrityError);
    } finally {
      rmSync(signed.root, { recursive: true, force: true });
    }
  });

  test("falls back to the development build when the manifest has no native-helper", () => {
    const signed = createSignedAssetRoot(false);
    const development = createDevelopmentRoot();
    try {
      const info = resolveNativeBinaryInfo({
        assetRoot: signed.root,
        trustedKeys: signed.trustedKeys,
        configuredPath: "",
        developmentRoot: development.root,
      });
      expect(info.source).toBe("development");
      expect(info.verified).toBe(false);
      expect(info.path).toBe(resolve(development.releasePath));
    } finally {
      rmSync(signed.root, { recursive: true, force: true });
      rmSync(development.root, { recursive: true, force: true });
    }
  });

  test("refuses an unsigned manifest in the packaged asset root", () => {
    const root = mkdtempSync(join(tmpdir(), "skydive-native-unsigned-"));
    try {
      writeFileSync(join(root, "manifest.json"), "{}");
      expect(() =>
        resolveNativeBinaryInfo({
          assetRoot: root,
          trustedKeys: {},
          configuredPath: "",
          developmentRoot: join(root, "dev"),
        }),
      ).toThrow(IntegrityError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
