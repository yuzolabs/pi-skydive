import { assertInstallationIntact } from "./integrity/startup";

export const PACKAGE_NAME = "pi-skydive";

export default function verifyStartup(): void {
  assertInstallationIntact();
}
