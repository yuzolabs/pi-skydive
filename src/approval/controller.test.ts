import { describe, expect, test } from "bun:test";
import { ApprovalController } from "./controller";
import type {
  ApprovalSource,
  OperationKind,
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "./types";

const destination: SendDestination = { providerId: "openai", modelId: "gpt-test" };
const otherProvider: SendDestination = { providerId: "anthropic", modelId: "claude-test" };
const otherModel: SendDestination = { providerId: "openai", modelId: "gpt-other" };

function target(overrides: Partial<TargetDescriptor> & { targetId: string }): TargetDescriptor {
  return {
    targetId: overrides.targetId,
    kind: overrides.kind ?? "window",
    openedByTask: overrides.openedByTask ?? false,
    ...(overrides.site === undefined ? {} : { site: overrides.site }),
  };
}

function request(
  kind: OperationKind,
  overrides: Partial<Omit<OperationRequest, "kind">> = {},
): OperationRequest {
  return {
    kind,
    target: overrides.target ?? target({ targetId: "window:10" }),
    origin: overrides.origin ?? "user",
    withinRequestScope: overrides.withinRequestScope ?? true,
  };
}

function startedController(): ApprovalController {
  const controller = new ApprovalController();
  controller.beginSession({
    sessionId: "session-1",
    target: target({ targetId: "window:10" }),
  });
  return controller;
}

describe("ApprovalController session lifecycle", () => {
  test("starts in final approval mode and resets to it on stop", () => {
    const controller = startedController();
    expect(controller.currentMode).toBe("final");
    expect(controller.setMode("full", "user_button")).toEqual({ kind: "granted" });
    expect(controller.currentMode).toBe("full");
    controller.stop();
    expect(controller.currentMode).toBe("final");
    expect(controller.snapshot().stopped).toBe(true);
  });

  test("beginSession clears prior grants and advances the generation", () => {
    const controller = startedController();
    const operation = request("delete");
    controller.approveOperation(operation, "user_key");
    controller.grantSendPermission({
      source: "user_button",
      destination,
      target: operation.target,
      draft: false,
    });
    const before = controller.currentGeneration;
    controller.beginSession({ sessionId: "session-2" });
    expect(controller.currentGeneration).toBeGreaterThan(before);
    expect(controller.snapshot().approvedTargetIds).toEqual([]);
    expect(controller.snapshot().sendPermission).toBeNull();
  });

  test("denies operations before a session begins or after stop", () => {
    const controller = new ApprovalController();
    expect(controller.evaluateOperation(request("normal"))).toEqual({
      kind: "deny",
      reason: "no_active_session",
    });
    const started = startedController();
    started.stop();
    expect(started.evaluateOperation(request("normal"))).toEqual({
      kind: "deny",
      reason: "session_stopped",
    });
  });
});

describe("ApprovalController operation decisions", () => {
  test("allows normal operations without approval in final mode", () => {
    const controller = startedController();
    const decision = controller.evaluateOperation(request("normal"));
    expect(decision).toEqual({ kind: "allow" });
  });

  test("requires operation approval for important and unknown operations in final mode", () => {
    const controller = startedController();
    for (const kind of ["send", "purchase", "delete"] as const) {
      expect(controller.evaluateOperation(request(kind))).toEqual({
        kind: "require_operation_approval",
        reason: "important_operation",
      });
    }
    expect(controller.evaluateOperation(request("unknown"))).toEqual({
      kind: "require_operation_approval",
      reason: "unknown_impact",
    });
  });

  test("allows important operations within scope in full mode but not outside scope", () => {
    const controller = startedController();
    controller.setMode("full", "user_key");
    expect(controller.evaluateOperation(request("purchase"))).toEqual({ kind: "allow" });
    expect(controller.evaluateOperation(request("delete", { withinRequestScope: false }))).toEqual({
      kind: "require_operation_approval",
      reason: "outside_request_scope",
    });
  });

  test("reconfirms a new target in final mode and allows it once approved", () => {
    const controller = startedController();
    const newTarget = target({ targetId: "window:99", kind: "tab", site: "example.test" });
    expect(controller.evaluateOperation(request("normal", { target: newTarget }))).toEqual({
      kind: "require_reconfirmation",
      reason: "new_target_in_final_mode",
      requiresOperationApproval: true,
      requiresSendPermission: true,
    });
    const approval = controller.approveOperation(
      request("normal", { target: newTarget }),
      "user_key",
    );
    expect(approval.kind).toBe("granted");
    expect(controller.evaluateOperation(request("normal", { target: newTarget }))).toEqual({
      kind: "allow",
    });
  });

  test("full mode allows a task-opened target but reconfirms an unrelated existing screen", () => {
    const controller = startedController();
    controller.setMode("full", "user_button");
    const opened = target({
      targetId: "tab:2",
      kind: "tab",
      site: "example.test",
      openedByTask: true,
    });
    expect(controller.evaluateOperation(request("normal", { target: opened }))).toEqual({
      kind: "allow",
    });
    const unrelated = target({ targetId: "tab:3", kind: "tab", openedByTask: false });
    expect(controller.evaluateOperation(request("normal", { target: unrelated }))).toEqual({
      kind: "require_reconfirmation",
      reason: "unrelated_existing_screen",
      requiresOperationApproval: true,
      requiresSendPermission: true,
    });
  });

  test("rejects target expansion or scope expansion requested by screen content", () => {
    const controller = startedController();
    const approved = request("normal");
    controller.approveOperation(approved, "user_key");
    const newTarget = target({ targetId: "window:200" });
    expect(
      controller.evaluateOperation(request("normal", { target: newTarget, origin: "screen_text" })),
    ).toEqual({ kind: "deny", reason: "screen_content_cannot_expand_scope" });
    expect(
      controller.evaluateOperation(
        request("normal", { origin: "screen_text", withinRequestScope: false }),
      ),
    ).toEqual({ kind: "deny", reason: "screen_content_cannot_expand_scope" });
    expect(controller.evaluateOperation(request("normal", { origin: "screen_text" }))).toEqual({
      kind: "allow",
    });
  });
});

describe("ApprovalController approval sources", () => {
  test("accepts user button and key approvals and rejects voice, screen, and model sources", () => {
    const controller = startedController();
    const operation = request("delete");
    expect(controller.approveOperation(operation, "user_button").kind).toBe("granted");
    expect(controller.approveOperation(operation, "user_key").kind).toBe("granted");
    expect(controller.approveOperation(operation, "user_voice")).toEqual({
      kind: "rejected",
      reason: "voice_approval_not_allowed",
    });
    expect(controller.approveOperation(operation, "screen_text")).toEqual({
      kind: "rejected",
      reason: "screen_content_cannot_approve",
    });
    expect(controller.approveOperation(operation, "model")).toEqual({
      kind: "rejected",
      reason: "model_cannot_approve",
    });
  });

  test("only a user can escalate to full operation mode", () => {
    const controller = startedController();
    for (const source of ["user_voice", "screen_text", "model"] as const) {
      expect(controller.setMode("full", source)).toEqual({
        kind: "rejected",
        reason:
          source === "user_voice"
            ? "voice_approval_not_allowed"
            : source === "screen_text"
              ? "screen_content_cannot_approve"
              : "model_cannot_approve",
      });
      expect(controller.currentMode).toBe("final");
    }
    expect(controller.setMode("full", "user_key")).toEqual({ kind: "granted" });
  });

  test("an operation grant is consumed once and bound to the session and generation", () => {
    const controller = startedController();
    const operation = request("purchase");
    const approval = controller.approveOperation(operation, "user_button");
    expect(approval.kind).toBe("granted");
    if (approval.kind !== "granted") {
      return;
    }
    expect(controller.authorizeOperation(operation, approval.grant)).toBe(true);
    expect(controller.authorizeOperation(operation, approval.grant)).toBe(false);
    const second = controller.approveOperation(operation, "user_button");
    if (second.kind !== "granted") {
      throw new Error("expected a grant");
    }
    controller.stop();
    expect(controller.authorizeOperation(operation, second.grant)).toBe(false);
  });
});

describe("ApprovalController send permission", () => {
  test("requires an initial send permission and allows the selected target afterward", () => {
    const controller = startedController();
    const operation = target({ targetId: "window:10" });
    expect(controller.evaluateSend({ destination, target: operation, draft: false })).toEqual({
      kind: "require_send_permission",
      reason: "initial_permission_required",
    });
    expect(
      controller.grantSendPermission({
        source: "user_button",
        destination,
        target: operation,
        draft: false,
      }),
    ).toEqual({ kind: "granted" });
    expect(controller.evaluateSend({ destination, target: operation, draft: false })).toEqual({
      kind: "allow",
    });
  });

  test("requires reconfirmation when the destination changes", () => {
    const controller = startedController();
    const operation = target({ targetId: "window:10" });
    controller.grantSendPermission({
      source: "user_key",
      destination,
      target: operation,
      draft: false,
    });
    expect(
      controller.evaluateSend({ destination: otherProvider, target: operation, draft: false }),
    ).toEqual({ kind: "require_send_permission", reason: "destination_changed" });
  });

  test("requires reconfirmation for an unrelated existing screen and a different site", () => {
    const controller = startedController();
    const approved = target({ targetId: "tab:1", kind: "tab", site: "example.test" });
    controller.grantSendPermission({
      source: "user_button",
      destination,
      target: approved,
      draft: false,
    });
    const unrelated = target({ targetId: "tab:9", kind: "tab", site: "other.test" });
    expect(controller.evaluateSend({ destination, target: unrelated, draft: false })).toEqual({
      kind: "require_send_permission",
      reason: "unrelated_existing_screen",
    });
    const otherSite = target({ targetId: "tab:1", kind: "tab", site: "other.test" });
    expect(controller.evaluateSend({ destination, target: otherSite, draft: false })).toEqual({
      kind: "require_send_permission",
      reason: "different_site",
    });
  });

  test("never allows sending a draft request in either mode", () => {
    const controller = startedController();
    const operation = target({ targetId: "window:10" });
    controller.setMode("full", "user_key");
    expect(controller.evaluateSend({ destination, target: operation, draft: true })).toEqual({
      kind: "deny",
      reason: "draft_request_cannot_send",
    });
    expect(
      controller.grantSendPermission({
        source: "user_button",
        destination,
        target: operation,
        draft: true,
      }),
    ).toEqual({ kind: "rejected", reason: "draft_request_cannot_send" });
  });

  test("rejects non-user send permissions", () => {
    const controller = startedController();
    const operation = target({ targetId: "window:10" });
    for (const source of [
      "user_voice",
      "screen_text",
      "model",
    ] as const satisfies readonly ApprovalSource[]) {
      expect(
        controller.grantSendPermission({ source, destination, target: operation, draft: false }),
      ).toMatchObject({ kind: "rejected" });
    }
  });

  test("stop revokes send permission and returns to final mode", () => {
    const controller = startedController();
    const operation = target({ targetId: "window:10" });
    controller.setMode("full", "user_key");
    controller.grantSendPermission({
      source: "user_button",
      destination,
      target: operation,
      draft: false,
    });
    controller.stop();
    expect(controller.snapshot().sendPermission).toBeNull();
    expect(controller.currentMode).toBe("final");
    expect(controller.evaluateSend({ destination, target: operation, draft: false })).toEqual({
      kind: "deny",
      reason: "session_stopped",
    });
  });
});

describe("ApprovalController past image resend", () => {
  test("denies resending a captured image to a different provider", () => {
    const controller = startedController();
    controller.registerCapturedImage({ imageId: "img-1", destination });
    expect(controller.evaluateImageResend({ imageId: "img-1", destination })).toEqual({
      kind: "allow",
    });
    expect(
      controller.evaluateImageResend({ imageId: "img-1", destination: otherProvider }),
    ).toEqual({ kind: "deny", reason: "cross_provider_image_resend" });
    expect(controller.evaluateImageResend({ imageId: "img-1", destination: otherModel })).toEqual({
      kind: "require_send_permission",
      reason: "destination_changed",
    });
  });

  test("denies unknown images and images captured in another session", () => {
    const controller = startedController();
    expect(controller.evaluateImageResend({ imageId: "missing", destination })).toEqual({
      kind: "deny",
      reason: "unknown_image",
    });
    controller.registerCapturedImage({ imageId: "img-1", destination });
    controller.beginSession({ sessionId: "session-2" });
    expect(controller.evaluateImageResend({ imageId: "img-1", destination })).toEqual({
      kind: "deny",
      reason: "unknown_image",
    });
  });
});

describe("ApprovalController performance", () => {
  test("keeps the median operation decision under 10 ms", () => {
    const controller = startedController();
    const operation = request("delete");
    const durations: number[] = [];
    for (let index = 0; index < 501; index += 1) {
      const startedAt = performance.now();
      controller.evaluateOperation(operation);
      durations.push(performance.now() - startedAt);
    }
    durations.sort((left, right) => left - right);
    const median = durations[Math.floor(durations.length / 2)] ?? Number.POSITIVE_INFINITY;
    expect(median).toBeLessThan(10);
  });
});
