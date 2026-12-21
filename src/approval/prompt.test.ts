import { describe, expect, test } from "bun:test";
import { ApprovalController } from "./controller";
import {
  type ApprovalPromptUi,
  promptModeChange,
  promptModeSelect,
  promptOperationApproval,
  promptSendPermission,
} from "./prompt";
import type { OperationRequest, SendDestination, TargetDescriptor } from "./types";

const destination: SendDestination = { providerId: "openai", modelId: "gpt-test" };
const target: TargetDescriptor = { kind: "window", targetId: "window:10", openedByTask: false };

function controller(): ApprovalController {
  const instance = new ApprovalController();
  instance.beginSession({ sessionId: "session-1", target });
  return instance;
}

function fakeUi(
  confirmResult: boolean,
  selectResult?: string,
): {
  ui: ApprovalPromptUi;
  prompts: Array<{ title: string; message: string }>;
} {
  const prompts: Array<{ title: string; message: string }> = [];
  const ui: ApprovalPromptUi = {
    async confirm(title, message) {
      prompts.push({ title, message });
      return confirmResult;
    },
    async select() {
      return selectResult;
    },
  };
  return { ui, prompts };
}

const operation: OperationRequest = {
  kind: "delete",
  target,
  origin: "user",
  withinRequestScope: true,
  draft: false,
  guidanceOnly: false,
  observationId: "obs-1",
  elementId: "el-1",
};

describe("approval prompt UI", () => {
  test("shows the target and operation and grants on user confirmation", async () => {
    const approvals = controller();
    const { ui, prompts } = fakeUi(true);
    const result = await promptOperationApproval(ui, approvals, operation);
    expect(result.kind).toBe("granted");
    expect(prompts[0]?.message).toContain("window:10");
    expect(prompts[0]?.message).toContain("削除");
  });

  test("reports a declined confirmation without granting", async () => {
    const approvals = controller();
    const { ui } = fakeUi(false);
    expect(await promptOperationApproval(ui, approvals, operation)).toEqual({
      kind: "rejected",
      reason: "user_declined",
    });
    expect(approvals.evaluateOperation(operation)).toEqual({
      kind: "require_operation_approval",
      reason: "important_operation",
    });
  });

  test("shows the destination and target for send permission", async () => {
    const approvals = controller();
    const { ui, prompts } = fakeUi(true);
    expect(await promptSendPermission(ui, approvals, { destination, target })).toEqual({
      kind: "granted",
    });
    expect(prompts[0]?.message).toContain("openai/gpt-test");
    expect(promptsContain(prompts, "window:10")).toBe(true);
    expect(approvals.evaluateSend({ destination, target })).toEqual({ kind: "allow" });
  });

  test("escalates to full operation mode only after confirmation", async () => {
    const approvals = controller();
    const declined = fakeUi(false);
    expect(await promptModeChange(declined.ui, approvals, "full")).toEqual({
      kind: "rejected",
      reason: "user_declined",
    });
    expect(approvals.currentMode).toBe("final");
    const accepted = fakeUi(true);
    expect(await promptModeChange(accepted.ui, approvals, "full")).toEqual({ kind: "granted" });
    expect(approvals.currentMode).toBe("full");
  });

  test("selects the mode through the dialog", async () => {
    const approvals = controller();
    expect(await promptModeSelect(fakeUi(true, "最終承認モード").ui, approvals)).toEqual({
      kind: "granted",
    });
    expect(approvals.currentMode).toBe("final");
    expect(await promptModeSelect(fakeUi(true, "フル操作モード").ui, approvals)).toEqual({
      kind: "granted",
    });
    expect(approvals.currentMode).toBe("full");
    expect(await promptModeSelect(fakeUi(true, undefined).ui, approvals)).toEqual({
      kind: "rejected",
      reason: "user_declined",
    });
  });
});

function promptsContain(prompts: Array<{ message: string }>, text: string): boolean {
  return prompts.some((prompt) => prompt.message.includes(text));
}
