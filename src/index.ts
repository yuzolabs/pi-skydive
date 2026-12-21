import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handleSkydiveCommand, registerDesktopTools, SkydiveRuntime } from "./commands/skydive";
import { type AssertInstallationOptions, assertInstallationIntact } from "./integrity/startup";

export const PACKAGE_NAME = "pi-skydive";

export function verifyStartup(options?: AssertInstallationOptions): void {
  assertInstallationIntact(options);
}

function notifyFromContext(ctx: {
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}): (notification: { message: string; level: "info" | "warning" | "error" }) => void {
  return (notification) => {
    ctx.ui.notify(notification.message, notification.level);
  };
}

export function registerExtension(
  pi: ExtensionAPI,
  options?: AssertInstallationOptions,
): SkydiveRuntime {
  assertInstallationIntact(options);
  const runtime = new SkydiveRuntime();
  pi.registerCommand("skydive", {
    description: "Control the pi-skydive native helper",
    handler: async (args, ctx) => {
      runtime.setNotify(notifyFromContext(ctx));
      await handleSkydiveCommand(args, runtime);
    },
  });
  registerDesktopTools(pi, runtime);
  pi.on("session_shutdown", async (_event, ctx) => {
    runtime.setNotify(notifyFromContext(ctx));
    await runtime.stop();
  });
  return runtime;
}

export default function skydiveExtension(pi: ExtensionAPI): void {
  registerExtension(pi);
}
