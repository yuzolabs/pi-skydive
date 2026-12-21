import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ApprovalPromptUi } from "./approval/prompt";
import type { SendDestination } from "./approval/types";
import { handleSkydiveCommand } from "./commands/skydive";
import { type AssertInstallationOptions, assertInstallationIntact } from "./integrity/startup";
import { SkydiveRuntime } from "./runtime/skydive";
import { registerDesktopTools } from "./tools/register";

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

function destinationFromModel(
  model: { readonly provider: string; readonly id: string } | undefined,
): SendDestination | null {
  if (model === undefined) {
    return null;
  }
  return { providerId: model.provider, modelId: model.id };
}

function approvalPromptFromContext(ctx: {
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
}): ApprovalPromptUi {
  return {
    confirm: (title, message) => ctx.ui.confirm(title, message),
    select: (title, options) => ctx.ui.select(title, options),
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
      runtime.setApprovalPrompt(approvalPromptFromContext(ctx));
      runtime.setDestination(destinationFromModel(ctx.model));
      await handleSkydiveCommand(args, runtime);
    },
  });
  registerDesktopTools(pi, runtime, (ctx) => {
    runtime.setApprovalPrompt(approvalPromptFromContext(ctx));
    runtime.setDestination(destinationFromModel(ctx.model));
  });
  pi.on("model_select", async (event, _ctx) => {
    runtime.setDestination(destinationFromModel(event.model));
  });
  pi.on("session_start", async (_event, ctx) => {
    runtime.setNotify(notifyFromContext(ctx));
    runtime.setApprovalPrompt(approvalPromptFromContext(ctx));
    runtime.setDestination(destinationFromModel(ctx.model));
    await runtime.resetApprovalForSessionChange(ctx.sessionManager.getSessionId());
  });
  pi.on("session_tree", async (_event, ctx) => {
    runtime.setApprovalPrompt(approvalPromptFromContext(ctx));
    runtime.setDestination(destinationFromModel(ctx.model));
    await runtime.resetApprovalForSessionChange(ctx.sessionManager.getSessionId());
  });
  pi.on("context", async (event, ctx) => {
    runtime.setDestination(destinationFromModel(ctx.model));
    const filtered = runtime.filterContextMessages(event.messages);
    return filtered === undefined ? undefined : { messages: [...filtered.messages] };
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    runtime.setNotify(notifyFromContext(ctx));
    await runtime.stop();
  });
  return runtime;
}

export default function skydiveExtension(pi: ExtensionAPI): void {
  registerExtension(pi);
}
