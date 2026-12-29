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
  readonly sitesByTarget: Map<string, Set<string>>;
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

function targetSite(target: TargetDescriptor): string {
  return target.kind === "tab" ? target.site : "";
}

function operationKey(request: OperationRequest): string {
  return [
    request.kind,
    request.target.targetId,
    targetSite(request.target),
    request.observationId ?? "",
    request.elementId ?? "",
  ].join("|");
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
  private readonly approvedTargetSites = new Map<string, Set<string>>();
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
    this.clearGrants();
    if (input.target !== undefined) {
      this.approveTarget(input.target);
    }
  }

  stop(): void {
    this.mode = "final";
    this.stopped = true;
    this.generation += 1;
    this.clearGrants();
  }

  resetForSessionChange(): void {
    this.mode = "final";
    this.generation += 1;
    this.clearGrants();
  }

  invalidatePending(): void {
    if (this.stopped) {
      return;
    }
    this.generation += 1;
    this.operationGrants.clear();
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
    if (request.guidanceOnly) {
      return { kind: "deny", reason: "guidance_only_no_input" };
    }
    if (request.kind === "send" && request.draft) {
      return { kind: "deny", reason: "draft_send_not_allowed" };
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

  approveOperation(
    request: OperationRequest,
    source: ApprovalSource,
    expectedGeneration?: number,
  ): OperationApprovalOutcome {
    const rejection = this.rejectionFor(source);
    if (rejection !== null) {
      return { kind: "rejected", reason: rejection };
    }
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return { kind: "rejected", reason: "approval_invalidated" };
    }
    if (request.guidanceOnly) {
      return { kind: "rejected", reason: "guidance_only_no_input" };
    }
    if (request.kind === "send" && request.draft) {
      return { kind: "rejected", reason: "draft_send_not_allowed" };
    }
    if (request.origin === "screen_text" && this.isTargetExpansion(request.target)) {
      return { kind: "rejected", reason: "screen_content_cannot_expand_target" };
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
    this.approveTarget(request.target);
    return true;
  }

  evaluateSend(request: SendRequest): SendDecision {
    if (this.sessionId === null) {
      return { kind: "deny", reason: "no_active_session" };
    }
    if (this.stopped) {
      return { kind: "deny", reason: "session_stopped" };
    }
    const permission = this.sendPermission;
    if (permission === null || permission.sessionId !== this.sessionId) {
      return { kind: "require_send_permission", reason: "initial_permission_required" };
    }
    if (!sameDestination(permission.destination, request.destination)) {
      return { kind: "require_send_permission", reason: "destination_changed" };
    }
    const implicitTaskTarget = this.mode === "full" && request.target.openedByTask;
    const targetAllowed = permission.targetIds.has(request.target.targetId) || implicitTaskTarget;
    const siteAllowed = this.isSiteAllowedForSend(permission, request.target, implicitTaskTarget);
    if (!targetAllowed || !siteAllowed) {
      if (!request.target.openedByTask && !this.approvedTargetIds.has(request.target.targetId)) {
        return { kind: "require_send_permission", reason: "unrelated_existing_screen" };
      }
      if (!targetAllowed) {
        return { kind: "require_send_permission", reason: "target_not_selected" };
      }
      return { kind: "require_send_permission", reason: "different_site" };
    }
    return { kind: "allow" };
  }

  grantSendPermission(input: SendPermissionRequest): ApprovalOutcome {
    const rejection = this.rejectionFor(input.source);
    if (rejection !== null) {
      return { kind: "rejected", reason: rejection };
    }
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== this.generation) {
      return { kind: "rejected", reason: "approval_invalidated" };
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
      const sitesByTarget = new Map<string, Set<string>>();
      if (input.target.kind === "tab") {
        sitesByTarget.set(input.target.targetId, new Set([input.target.site]));
      }
      this.sendPermission = {
        sessionId,
        destination: copyDestination(input.destination),
        targetIds: new Set([input.target.targetId]),
        sitesByTarget,
      };
    } else {
      current.targetIds.add(input.target.targetId);
      if (input.target.kind === "tab") {
        const sites = current.sitesByTarget.get(input.target.targetId) ?? new Set<string>();
        sites.add(input.target.site);
        current.sitesByTarget.set(input.target.targetId, sites);
      }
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

  isTrackedImage(imageId: string): boolean {
    return this.images.has(imageId);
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
    const permission = this.sendPermission;
    if (permission === null || permission.sessionId !== this.sessionId) {
      return { kind: "require_send_permission", reason: "initial_permission_required" };
    }
    if (!sameDestination(permission.destination, input.destination)) {
      return { kind: "require_send_permission", reason: "destination_changed" };
    }
    return { kind: "allow" };
  }

  private clearGrants(): void {
    this.sendPermission = null;
    this.approvedTargetIds.clear();
    this.approvedTargetSites.clear();
    this.operationGrants.clear();
    this.images.clear();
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
    if (target.kind !== "tab") {
      return false;
    }
    return !this.approvedTargetSites.get(target.targetId)?.has(target.site);
  }

  private isSiteAllowedForSend(
    permission: SendPermissionState,
    target: TargetDescriptor,
    implicitTaskTarget: boolean,
  ): boolean {
    if (target.kind !== "tab") {
      return true;
    }
    const sites = permission.sitesByTarget.get(target.targetId);
    return (sites?.has(target.site) ?? false) || implicitTaskTarget;
  }

  private approveTarget(target: TargetDescriptor): void {
    this.approvedTargetIds.add(target.targetId);
    if (target.kind === "tab") {
      const sites = this.approvedTargetSites.get(target.targetId) ?? new Set<string>();
      sites.add(target.site);
      this.approvedTargetSites.set(target.targetId, sites);
    }
  }
}
