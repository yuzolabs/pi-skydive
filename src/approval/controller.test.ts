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

function windowTarget(input: { targetId: string; openedByTask?: boolean }): TargetDescriptor {
  return {
    kind: "window",
    targetId: input.targetId,
    openedByTask: input.openedByTask ?? false,
  };
}

function tabTarget(input: {
  targetId: string;
  site: string;
  openedByTask?: boolean;
}): TargetDescriptor {
  return {
    kind: "tab",
    targetId: input.targetId,
    site: input.site,
    openedByTask: input.openedByTask ?? false,
  };
}

function request(
  kind: OperationKind,
  overrides: Partial<Omit<OperationRequest, "kind">> = {},
): OperationRequest {
  return {
    kind,
    target: overrides.target ?? windowTarget({ targetId: "window:10" }),
    origin: overrides.origin ?? "user",
    withinRequestScope: overrides.withinRequestScope ?? true,
    draft: overrides.draft ?? false,
    guidanceOnly: overrides.guidanceOnly ?? false,
    ...(overrides.observationId === undefined ? {} : { observationId: overrides.observationId }),
    ...(overrides.elementId === undefined ? {} : { elementId: overrides.elementId }),
  };
}

function startedController(): ApprovalController {
  const controller = new ApprovalController();
  controller.beginSession({
    sessionId: "session-1",
    target: windowTarget({ targetId: "window:10" }),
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
    });
    const before = controller.currentGeneration;
    controller.beginSession({ sessionId: "session-2" });
    expect(controller.currentGeneration).toBeGreaterThan(before);
    expect(controller.snapshot().approvedTargetIds).toEqual([]);
    expect(controller.snapshot().sendPermission).toBeNull();
  });

  test("resetForSessionChange returns to final mode and clears grants", () => {
    const controller = startedController();
    controller.setMode("full", "user_key");
    controller.grantSendPermission({
      source: "user_button",
      destination,
      target: windowTarget({ targetId: "window:10" }),
    });
    controller.resetForSessionChange();
    expect(controller.currentMode).toBe("final");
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
    expect(controller.evaluateOperation(request("normal"))).toEqual({ kind: "allow" });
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

  test("never allows sending a draft request in any mode", () => {
    const controller = startedController();
    controller.setMode("full", "user_key");
    expect(controller.evaluateOperation(request("send", { draft: true }))).toEqual({
      kind: "deny",
      reason: "draft_send_not_allowed",
    });
    expect(controller.evaluateOperation(request("send", { draft: false }))).toEqual({
      kind: "allow",
    });
    expect(
      controller.evaluateOperation(request("send", { draft: true, withinRequestScope: false })),
    ).toEqual({ kind: "deny", reason: "draft_send_not_allowed" });
    expect(controller.approveOperation(request("send", { draft: true }), "user_key")).toEqual({
      kind: "rejected",
      reason: "draft_send_not_allowed",
    });
  });

  test("denies any real input when the request is guidance only", () => {
    const controller = startedController();
    controller.setMode("full", "user_key");
    expect(controller.evaluateOperation(request("normal", { guidanceOnly: true }))).toEqual({
      kind: "deny",
      reason: "guidance_only_no_input",
    });
    expect(
      controller.approveOperation(request("normal", { guidanceOnly: true }), "user_key"),
    ).toEqual({
      kind: "rejected",
      reason: "guidance_only_no_input",
    });
  });

  test("reconfirms a new target in final mode and allows it once approved", () => {
    const controller = startedController();
    const newTarget = tabTarget({ targetId: "tab:99", site: "example.test" });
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
    if (approval.kind !== "granted") {
      return;
    }
    expect(controller.evaluateOperation(request("normal", { target: newTarget }))).toEqual({
      kind: "require_reconfirmation",
      reason: "new_target_in_final_mode",
      requiresOperationApproval: true,
      requiresSendPermission: true,
    });
    expect(
      controller.authorizeOperation(request("normal", { target: newTarget }), approval.grant),
    ).toBe(true);
    expect(controller.evaluateOperation(request("normal", { target: newTarget }))).toEqual({
      kind: "allow",
    });
  });

  test("treats a different site on the same tab as a target expansion", () => {
    const controller = startedController();
    const original = tabTarget({ targetId: "tab:1", site: "example.test" });
    controller.approveOperation(request("normal", { target: original }), "user_key");
    const moved = tabTarget({ targetId: "tab:1", site: "other.test" });
    expect(controller.evaluateOperation(request("normal", { target: moved }))).toEqual({
      kind: "require_reconfirmation",
      reason: "new_target_in_final_mode",
      requiresOperationApproval: true,
      requiresSendPermission: true,
    });
  });

  test("full mode allows a task-opened target but reconfirms an unrelated existing screen", () => {
    const controller = startedController();
    controller.setMode("full", "user_button");
    const opened = tabTarget({
      targetId: "tab:2",
      site: "example.test",
      openedByTask: true,
    });
    expect(controller.evaluateOperation(request("normal", { target: opened }))).toEqual({
      kind: "allow",
    });
    const unrelated = tabTarget({
      targetId: "tab:3",
      site: "example.test",
      openedByTask: false,
    });
    expect(controller.evaluateOperation(request("normal", { target: unrelated }))).toEqual({
      kind: "require_reconfirmation",
      reason: "unrelated_existing_screen",
      requiresOperationApproval: true,
      requiresSendPermission: true,
    });
  });

  test("rejects target expansion or scope expansion requested by screen content", () => {
    const controller = startedController();
    controller.approveOperation(request("normal"), "user_key");
    const newTarget = windowTarget({ targetId: "window:200" });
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

  test("rejects approving a screen-content target expansion", () => {
    const controller = startedController();
    const expanded = request("normal", {
      origin: "screen_text",
      target: windowTarget({ targetId: "window:200" }),
    });
    expect(controller.approveOperation(expanded, "user_key")).toEqual({
      kind: "rejected",
      reason: "screen_content_cannot_expand_target",
    });
    expect(controller.snapshot().approvedTargetIds).not.toContain("window:200");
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

  test("an operation grant is consumed once and bound to the session, generation, and operation", () => {
    const controller = startedController();
    const operation = request("delete", { observationId: "obs-1", elementId: "draft-delete" });
    const approval = controller.approveOperation(operation, "user_button");
    expect(approval.kind).toBe("granted");
    if (approval.kind !== "granted") {
      return;
    }
    const otherElement = request("delete", {
      observationId: "obs-1",
      elementId: "account-delete",
    });
    expect(controller.authorizeOperation(otherElement, approval.grant)).toBe(false);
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
    const operation = windowTarget({ targetId: "window:10" });
    expect(controller.evaluateSend({ destination, target: operation })).toEqual({
      kind: "require_send_permission",
      reason: "initial_permission_required",
    });
    expect(
      controller.grantSendPermission({ source: "user_button", destination, target: operation }),
    ).toEqual({ kind: "granted" });
    expect(controller.evaluateSend({ destination, target: operation })).toEqual({ kind: "allow" });
  });

  test("requires reconfirmation when the destination changes", () => {
    const controller = startedController();
    const operation = windowTarget({ targetId: "window:10" });
    controller.grantSendPermission({ source: "user_key", destination, target: operation });
    expect(controller.evaluateSend({ destination: otherProvider, target: operation })).toEqual({
      kind: "require_send_permission",
      reason: "destination_changed",
    });
    expect(controller.evaluateSend({ destination: otherModel, target: operation })).toEqual({
      kind: "require_send_permission",
      reason: "destination_changed",
    });
  });

  test("requires reconfirmation for an unrelated existing screen and a different site", () => {
    const controller = startedController();
    const approved = tabTarget({ targetId: "tab:1", site: "example.test" });
    controller.grantSendPermission({ source: "user_button", destination, target: approved });
    const unrelated = tabTarget({ targetId: "tab:9", site: "other.test" });
    expect(controller.evaluateSend({ destination, target: unrelated })).toEqual({
      kind: "require_send_permission",
      reason: "unrelated_existing_screen",
    });
    const otherSite = tabTarget({ targetId: "tab:1", site: "other.test" });
    expect(controller.evaluateSend({ destination, target: otherSite })).toEqual({
      kind: "require_send_permission",
      reason: "different_site",
    });
  });

  test("does not leak a site granted on one tab to another tab", () => {
    const controller = startedController();
    const first = tabTarget({ targetId: "tab:1", site: "public.example" });
    const second = tabTarget({ targetId: "tab:2", site: "secret.example" });
    controller.grantSendPermission({ source: "user_button", destination, target: first });
    controller.grantSendPermission({ source: "user_button", destination, target: second });
    const moved = tabTarget({ targetId: "tab:1", site: "secret.example" });
    expect(controller.evaluateSend({ destination, target: moved })).toEqual({
      kind: "require_send_permission",
      reason: "different_site",
    });
  });

  test("does not let an operation approval grant send permission", () => {
    const controller = startedController();
    const target = tabTarget({ targetId: "tab:1", site: "example.test" });
    controller.approveOperation(request("normal", { target }), "user_key");
    expect(controller.evaluateSend({ destination, target })).toEqual({
      kind: "require_send_permission",
      reason: "initial_permission_required",
    });
  });

  test("allows sending a task-opened target in full mode after initial permission", () => {
    const controller = startedController();
    controller.setMode("full", "user_key");
    const initial = windowTarget({ targetId: "window:10" });
    controller.grantSendPermission({ source: "user_key", destination, target: initial });
    const opened = tabTarget({ targetId: "tab:5", site: "example.test", openedByTask: true });
    expect(controller.evaluateSend({ destination, target: opened })).toEqual({ kind: "allow" });
    const unrelated = tabTarget({ targetId: "tab:6", site: "example.test", openedByTask: false });
    expect(controller.evaluateSend({ destination, target: unrelated })).toEqual({
      kind: "require_send_permission",
      reason: "unrelated_existing_screen",
    });
  });

  test("requires target selection for a task-opened target in final mode", () => {
    const controller = startedController();
    const initial = windowTarget({ targetId: "window:10" });
    controller.grantSendPermission({ source: "user_key", destination, target: initial });
    const opened = tabTarget({ targetId: "tab:5", site: "example.test", openedByTask: true });
    expect(controller.evaluateSend({ destination, target: opened })).toEqual({
      kind: "require_send_permission",
      reason: "target_not_selected",
    });
  });

  test("rejects non-user send permissions", () => {
    const controller = startedController();
    const operation = windowTarget({ targetId: "window:10" });
    for (const source of [
      "user_voice",
      "screen_text",
      "model",
    ] as const satisfies readonly ApprovalSource[]) {
      expect(
        controller.grantSendPermission({ source, destination, target: operation }),
      ).toMatchObject({ kind: "rejected" });
    }
  });

  test("stop revokes send permission and returns to final mode", () => {
    const controller = startedController();
    const operation = windowTarget({ targetId: "window:10" });
    controller.setMode("full", "user_key");
    controller.grantSendPermission({ source: "user_button", destination, target: operation });
    controller.stop();
    expect(controller.snapshot().sendPermission).toBeNull();
    expect(controller.currentMode).toBe("final");
    expect(controller.evaluateSend({ destination, target: operation })).toEqual({
      kind: "deny",
      reason: "session_stopped",
    });
  });
});

describe("ApprovalController past image resend", () => {
  test("denies resending a captured image to a different provider", () => {
    const controller = startedController();
    controller.grantSendPermission({
      source: "user_button",
      destination,
      target: windowTarget({ targetId: "window:10" }),
    });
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

  test("requires send permission after revocation and on destination change", () => {
    const controller = startedController();
    controller.registerCapturedImage({ imageId: "img-1", destination });
    expect(controller.evaluateImageResend({ imageId: "img-1", destination })).toEqual({
      kind: "require_send_permission",
      reason: "initial_permission_required",
    });
    controller.grantSendPermission({
      source: "user_button",
      destination,
      target: windowTarget({ targetId: "window:10" }),
    });
    controller.revokeSendPermission();
    expect(controller.evaluateImageResend({ imageId: "img-1", destination })).toEqual({
      kind: "require_send_permission",
      reason: "initial_permission_required",
    });
    controller.grantSendPermission({
      source: "user_button",
      destination: otherModel,
      target: windowTarget({ targetId: "window:10" }),
    });
    expect(controller.evaluateImageResend({ imageId: "img-1", destination })).toEqual({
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

describe("ApprovalController interruption invalidation", () => {
  test("invalidatePending clears operation grants without stopping the session", () => {
    const controller = startedController();
    controller.setMode("full", "user_key");
    const operation = request("delete");
    const grant = controller.approveOperation(operation, "user_key");
    expect(grant.kind).toBe("granted");
    if (grant.kind !== "granted") {
      return;
    }
    const before = controller.currentGeneration;
    controller.invalidatePending();
    expect(controller.currentGeneration).toBeGreaterThan(before);
    expect(controller.currentMode).toBe("full");
    expect(controller.snapshot().stopped).toBe(false);
    expect(controller.authorizeOperation(operation, grant.grant)).toBe(false);
  });

  test("rejects an operation approval confirmed after an interruption", () => {
    const controller = startedController();
    const operation = request("delete");
    const pendingGeneration = controller.currentGeneration;
    controller.invalidatePending();
    expect(controller.approveOperation(operation, "user_key", pendingGeneration)).toEqual({
      kind: "rejected",
      reason: "approval_invalidated",
    });
  });

  test("rejects a send permission confirmed after an interruption", () => {
    const controller = startedController();
    const target = windowTarget({ targetId: "window:10" });
    const pendingGeneration = controller.currentGeneration;
    controller.invalidatePending();
    expect(
      controller.grantSendPermission({
        source: "user_key",
        destination,
        target,
        expectedGeneration: pendingGeneration,
      }),
    ).toEqual({ kind: "rejected", reason: "approval_invalidated" });
    expect(controller.snapshot().sendPermission).toBeNull();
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
