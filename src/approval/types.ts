export type ApprovalMode = "final" | "full";

export type ApprovalSource = "user_button" | "user_key" | "user_voice" | "screen_text" | "model";

export type OperationKind = "normal" | "send" | "purchase" | "delete" | "unknown";

export type RequestOrigin = "user" | "screen_text";

export interface SendDestination {
  readonly providerId: string;
  readonly modelId: string;
}

export interface TargetDescriptor {
  readonly targetId: string;
  readonly kind: "window" | "tab";
  readonly site?: string;
  readonly openedByTask: boolean;
}

export interface OperationRequest {
  readonly kind: OperationKind;
  readonly target: TargetDescriptor;
  readonly origin: RequestOrigin;
  readonly withinRequestScope: boolean;
}

export type OperationDenyReason =
  "no_active_session" | "session_stopped" | "screen_content_cannot_expand_scope";

export type OperationApprovalReason =
  "important_operation" | "unknown_impact" | "outside_request_scope";

export type ReconfirmationReason = "new_target_in_final_mode" | "unrelated_existing_screen";

export type OperationDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "require_operation_approval"; readonly reason: OperationApprovalReason }
  | {
      readonly kind: "require_reconfirmation";
      readonly reason: ReconfirmationReason;
      readonly requiresOperationApproval: boolean;
      readonly requiresSendPermission: boolean;
    }
  | { readonly kind: "deny"; readonly reason: OperationDenyReason };

export type ApprovalRejectionReason =
  | "voice_approval_not_allowed"
  | "screen_content_cannot_approve"
  | "model_cannot_approve"
  | "no_active_session"
  | "session_stopped"
  | "draft_request_cannot_send";

export type ApprovalOutcome =
  | { readonly kind: "granted" }
  | { readonly kind: "rejected"; readonly reason: ApprovalRejectionReason };

export interface OperationGrant {
  readonly sessionId: string;
  readonly generation: number;
  readonly requestKey: string;
}

export type OperationApprovalOutcome =
  | { readonly kind: "granted"; readonly grant: OperationGrant }
  | { readonly kind: "rejected"; readonly reason: ApprovalRejectionReason };

export type SendPermissionReason =
  | "initial_permission_required"
  | "destination_changed"
  | "different_site"
  | "unrelated_existing_screen"
  | "target_not_selected";

export type SendDenyReason = "no_active_session" | "session_stopped" | "draft_request_cannot_send";

export type SendDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "require_send_permission"; readonly reason: SendPermissionReason }
  | { readonly kind: "deny"; readonly reason: SendDenyReason };

export interface SendRequest {
  readonly destination: SendDestination;
  readonly target: TargetDescriptor;
  readonly draft: boolean;
}

export interface SendPermissionRequest {
  readonly source: ApprovalSource;
  readonly destination: SendDestination;
  readonly target: TargetDescriptor;
  readonly draft: boolean;
}

export type ImageResendDenyReason =
  | "no_active_session"
  | "session_stopped"
  | "unknown_image"
  | "cross_session_image"
  | "cross_provider_image_resend";

export type ImageResendDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "require_send_permission"; readonly reason: SendPermissionReason }
  | { readonly kind: "deny"; readonly reason: ImageResendDenyReason };

export interface CapturedImage {
  readonly imageId: string;
  readonly destination: SendDestination;
}

export interface ApprovalSnapshot {
  readonly mode: ApprovalMode;
  readonly sessionId: string | null;
  readonly stopped: boolean;
  readonly generation: number;
  readonly sendPermission: {
    readonly destination: SendDestination;
    readonly targetIds: readonly string[];
  } | null;
  readonly approvedTargetIds: readonly string[];
  readonly trackedImages: number;
}
