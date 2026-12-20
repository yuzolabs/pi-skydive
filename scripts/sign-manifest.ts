import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

function main(): number {
  const { values } = parseArgs({
    options: {
      "asset-root": { type: "string" },
      "key-id": { type: "string", default: "skydive-assets-v1" },
    },
  });
  const assetRoot = values["asset-root"];
  if (assetRoot === undefined) {
    console.error("usage: sign-manifest.ts --asset-root <dir> [--key-id <id>]");
    return 2;
  }
  const keyPath = process.env.SKYDIVE_MANIFEST_KEY;
  if (keyPath === undefined || keyPath.length === 0) {
    console.error("SKYDIVE_MANIFEST_KEY must point to an Ed25519 private key PEM file");
    return 2;
  }
  const manifestPath = resolve(assetRoot, "manifest.json");
  const manifestBytes = readFileSync(manifestPath);
  const privateKey = createPrivateKey(readFileSync(keyPath, "utf8"));
  const signature = sign(null, manifestBytes, privateKey).toString("base64");
  const signaturePath = resolve(assetRoot, "manifest.sig.json");
  writeFileSync(
    signaturePath,
    `${JSON.stringify(
      { algorithm: "ed25519", key_id: values["key-id"] ?? "skydive-assets-v1", signature },
      null,
      2,
    )}\n`,
  );
  console.log(`signed ${manifestPath} -> ${signaturePath}`);
  return 0;
}

process.exitCode = main();
