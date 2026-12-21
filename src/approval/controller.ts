import type {
  ApprovalMode,
  ApprovalOutcome,
  ApprovalRejectionReason,
  ApprovalSnapshot,
  ApprovalSource,
  CapturedImage,
  ImageResendDecision,
  OperationApprovalOutcome,
  OperationDecision,
  OperationGrant,
  OperationRequest,
  SendDecision,
  SendDestination,
  SendPermissionRequest,
  SendRequest,
  TargetDescriptor,
} from "./types";

interface SendPermissionState {
  readonly sessionId: string;
  readonly destination: SendDestination;
  readonly targetIds: Set<string>;
}

interface ImageProvenance {
  readonly sessionId: string;
  readonly destination: SendDestination;
}

function sourceRejection(source: ApprovalSource): ApprovalRejectionReason | null {
  switch (source) {
    case "user_button":
    case "user_key":
      return null;
    case "user_voice":
      return "voice_approval_not_allowed";
    case "screen_text":
      return "screen_content_cannot_approve";
    case "model":
      return "model_cannot_approve";
  }
}

function sameDestination(left: SendDestination, right: SendDestination): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

function operationKey(request: OperationRequest): string {
  return `${request.kind}|${request.target.targetId}|${request.target.site ?? ""}`;
}

function copyDestination(destination: SendDestination): SendDestination {
  return { providerId: destination.providerId, modelId: destination.modelId };
}

export class ApprovalController {
  private mode: ApprovalMode = "final";
  private sessionId: string | null = null;
  private stopped = true;
  private generation = 0;
  private sendPermission: SendPermissionState | null = null;
  private readonly approvedTargetIds = new Set<string>();
  private readonly approvedSites = new Set<string>();
  private readonly operationGrants = new Map<string, OperationGrant>();
  private readonly images = new Map<string, ImageProvenance>();

  get currentMode(): ApprovalMode {
    return this.mode;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  beginSession(input: { sessionId: string; target?: TargetDescriptor }): void {
    this.sessionId = input.sessionId;
    this.stopped = false;
    this.mode = "final";
    this.generation += 1;
    this.sendPermission = null;
    this.approvedTargetIds.clear();
    this.approvedSites.clear();
    this.operationGrants.clear();
    this.images.clear();
    if (input.target !== undefined) {
      this.approveTarget(input.target);
    }
  }

  stop(): void {
    this.mode = "final";
    this.stopped = true;
    this.generation += 1;
    this.sendPermission = null;
    this.approvedTargetIds.clear();
    this.approvedSites.clear();
    this.operationGrants.clear();
    this.images.clear();
  }

  snapshot(): ApprovalSnapshot {
    const permission = this.sendPermission;
    return {
      mode: this.mode,
      sessionId: this.sessionId,
      stopped: this.stopped,
      generation: this.generation,
      sendPermission:
        permission === null
          ? null
          : {
              destination: copyDestination(permission.destination),
              targetIds: [...permission.targetIds],
            },
      approvedTargetIds: [...this.approvedTargetIds],
      trackedImages: this.images.size,
    };
  }

  setMode(mode: ApprovalMode, source: ApprovalSource): ApprovalOutcome {
    const rejection = this.rejectionFor(source);
    if (rejection !== null) {
      return { kind: "rejected", reason: rejection };
    }
    this.mode = mode;
    return { kind: "granted" };
  }

  evaluateOperation(request: OperationRequest): OperationDecision {
    if (this.sessionId === null) {
      return { kind: "deny", reason: "no_active_session" };
    }
    if (this.stopped) {
      return { kind: "deny", reason: "session_stopped" };
    }
    const expansion = this.isTargetExpansion(request.target);
    if (request.origin === "screen_text" && (expansion || !request.withinRequestScope)) {
      return { kind: "deny", reason: "screen_content_cannot_expand_scope" };
    }
    if (expansion) {
      if (this.mode === "final") {
        return {
          kind: "require_reconfirmation",
          reason: "new_target_in_final_mode",
          requiresOperationApproval: true,
          requiresSendPermission: true,
        };
      }
      if (!request.target.openedByTask) {
        return {
          kind: "require_reconfirmation",
          reason: "unrelated_existing_screen",
          requiresOperationApproval: true,
          requiresSendPermission: true,
        };
      }
    }
    if (request.kind === "normal") {
      return { kind: "allow" };
    }
    if (this.mode === "full" && request.withinRequestScope) {
      return { kind: "allow" };
    }
    if (this.mode === "final") {
      return {
        kind: "require_operation_approval",
        reason: request.kind === "unknown" ? "unknown_impact" : "important_operation",
      };
    }
    return { kind: "require_operation_approval", reason: "outside_request_scope" };
  }

  approveOperation(request: OperationRequest, source: ApprovalSource): OperationApprovalOutcome {
    const rejection = this.rejectionFor(source);
    if (rejection !== null) {
      return { kind: "rejected", reason: rejection };
    }
    const sessionId = this.sessionId;
    if (sessionId === null) {
      return { kind: "rejected", reason: "no_active_session" };
    }
    const grant: OperationGrant = {
      sessionId,
      generation: this.generation,
      requestKey: operationKey(request),
    };
    this.operationGrants.set(grant.requestKey, grant);
    this.approveTarget(request.target);
    return { kind: "granted", grant };
  }

  authorizeOperation(request: OperationRequest, grant: OperationGrant): boolean {
    if (this.sessionId === null || this.stopped) {
      return false;
    }
    const key = operationKey(request);
    const stored = this.operationGrants.get(key);
    if (stored === undefined) {
      return false;
    }
    const valid =
      stored.sessionId === this.sessionId &&
      stored.generation === this.generation &&
      stored.requestKey === key &&
      grant.sessionId === stored.sessionId &&
      grant.generation === stored.generation &&
      grant.requestKey === stored.requestKey;
    if (!valid) {
      return false;
    }
    this.operationGrants.delete(key);
    return true;
  }

  evaluateSend(request: SendRequest): SendDecision {
    if (this.sessionId === null) {
      return { kind: "deny", reason: "no_active_session" };
    }
    if (this.stopped) {
      return { kind: "deny", reason: "session_stopped" };
    }
    if (request.draft) {
      return { kind: "deny", reason: "draft_request_cannot_send" };
    }
    const permission = this.sendPermission;
    if (permission === null || permission.sessionId !== this.sessionId) {
      return { kind: "require_send_permission", reason: "initial_permission_required" };
    }
    if (!sameDestination(permission.destination, request.destination)) {
      return { kind: "require_send_permission", reason: "destination_changed" };
    }
    const targetAllowed = permission.targetIds.has(request.target.targetId);
    const siteAllowed = this.isSiteAllowedForSend(request.target);
    if (!targetAllowed || !siteAllowed) {
      if (!request.target.openedByTask && !this.approvedTargetIds.has(request.target.targetId)) {
        return { kind: "require_send_permission", reason: "unrelated_existing_screen" };
      }
      if (!siteAllowed) {
        return { kind: "require_send_permission", reason: "different_site" };
      }
      return { kind: "require_send_permission", reason: "target_not_selected" };
    }
    return { kind: "allow" };
  }

  grantSendPermission(input: SendPermissionRequest): ApprovalOutcome {
    const rejection = this.rejectionFor(input.source);
    if (rejection !== null) {
      return { kind: "rejected", reason: rejection };
    }
    if (input.draft) {
      return { kind: "rejected", reason: "draft_request_cannot_send" };
    }
    const sessionId = this.sessionId;
    if (sessionId === null) {
      return { kind: "rejected", reason: "no_active_session" };
    }
    const current = this.sendPermission;
    if (
      current === null ||
      current.sessionId !== sessionId ||
      !sameDestination(current.destination, input.destination)
    ) {
      this.sendPermission = {
        sessionId,
        destination: copyDestination(input.destination),
        targetIds: new Set([input.target.targetId]),
      };
    } else {
      current.targetIds.add(input.target.targetId);
    }
    this.approveTarget(input.target);
    return { kind: "granted" };
  }

  revokeSendPermission(): void {
    this.sendPermission = null;
  }

  registerCapturedImage(image: CapturedImage): void {
    if (this.sessionId === null) {
      return;
    }
    this.images.set(image.imageId, {
      sessionId: this.sessionId,
      destination: copyDestination(image.destination),
    });
  }

  evaluateImageResend(input: {
    imageId: string;
    destination: SendDestination;
  }): ImageResendDecision {
    if (this.sessionId === null) {
      return { kind: "deny", reason: "no_active_session" };
    }
    if (this.stopped) {
      return { kind: "deny", reason: "session_stopped" };
    }
    const provenance = this.images.get(input.imageId);
    if (provenance === undefined) {
      return { kind: "deny", reason: "unknown_image" };
    }
    if (provenance.sessionId !== this.sessionId) {
      return { kind: "deny", reason: "cross_session_image" };
    }
    if (provenance.destination.providerId !== input.destination.providerId) {
      return { kind: "deny", reason: "cross_provider_image_resend" };
    }
    if (provenance.destination.modelId !== input.destination.modelId) {
      return { kind: "require_send_permission", reason: "destination_changed" };
    }
    return { kind: "allow" };
  }

  private rejectionFor(source: ApprovalSource): ApprovalRejectionReason | null {
    const rejection = sourceRejection(source);
    if (rejection !== null) {
      return rejection;
    }
    if (this.sessionId === null) {
      return "no_active_session";
    }
    if (this.stopped) {
      return "session_stopped";
    }
    return null;
  }

  private isTargetExpansion(target: TargetDescriptor): boolean {
    if (!this.approvedTargetIds.has(target.targetId)) {
      return true;
    }
    return target.site !== undefined && !this.approvedSites.has(target.site);
  }

  private isSiteAllowedForSend(target: TargetDescriptor): boolean {
    if (target.site === undefined) {
      return true;
    }
    if (this.approvedSites.has(target.site)) {
      return true;
    }
    return this.mode === "full" && target.openedByTask;
  }

  private approveTarget(target: TargetDescriptor): void {
    this.approvedTargetIds.add(target.targetId);
    if (target.site !== undefined) {
      this.approvedSites.add(target.site);
    }
  }
}
