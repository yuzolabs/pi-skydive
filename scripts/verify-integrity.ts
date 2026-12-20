import { parseArgs } from "node:util";
import { defaultAssetRoot } from "../src/integrity/startup";
import { TRUSTED_KEYS } from "../src/integrity/trusted-keys";
import { verifyInstallation } from "../src/integrity/verify";

function main(): number {
  const { values } = parseArgs({
    options: {
      "asset-root": { type: "string" },
      "manifest-file": { type: "string" },
      "signature-file": { type: "string" },
    },
  });
  const assetRoot = values["asset-root"] ?? defaultAssetRoot();
  const startedAt = performance.now();
  const result = verifyInstallation({
    assetRoot,
    trustedKeys: TRUSTED_KEYS,
    ...(values["manifest-file"] === undefined ? {} : { manifestFileName: values["manifest-file"] }),
    ...(values["signature-file"] === undefined
      ? {}
      : { signatureFileName: values["signature-file"] }),
  });
  const elapsed = performance.now() - startedAt;

  if (!result.ok) {
    for (const issue of result.issues) {
      console.error(`${issue.code}: ${issue.path}: ${issue.message}`);
    }
    return 1;
  }
  console.log(
    `OK ${result.manifest.assets.length} asset(s) verified in ${elapsed.toFixed(1)} ms (${assetRoot})`,
  );
  return 0;
}

process.exitCode = main();
