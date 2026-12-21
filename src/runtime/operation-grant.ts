import type { ApprovalController } from "../approval/controller";
import {
  type ApprovalPromptUi,
  promptOperationApproval,
  promptSendPermission,
} from "../approval/prompt";
import type { OperationGrant, OperationRequest, SendDestination } from "../approval/types";

export type ResolveOperationGrantResult =
  | { readonly kind: "allow"; readonly grant?: OperationGrant }
  | { readonly kind: "deny"; readonly reason: string };

export async function resolveOperationGrant(
  approvals: ApprovalController,
  approvalPrompt: ApprovalPromptUi | null,
  destination: SendDestination | null,
  request: OperationRequest,
): Promise<ResolveOperationGrantResult> {
  const decision = approvals.evaluateOperation(request);
  if (decision.kind === "deny") {
    return { kind: "deny", reason: decision.reason };
  }
  if (decision.kind === "allow") {
    return { kind: "allow" };
  }
  if (approvalPrompt === null) {
    return { kind: "deny", reason: "approval_ui_unavailable" };
  }
  let grant: OperationGrant | undefined;
  const needsOperationApproval =
    decision.kind === "require_operation_approval" ||
    (decision.kind === "require_reconfirmation" && decision.requiresOperationApproval);
  if (needsOperationApproval) {
    const outcome = await promptOperationApproval(approvalPrompt, approvals, request);
    if (outcome.kind !== "granted") {
      return { kind: "deny", reason: outcome.reason };
    }
    grant = outcome.grant;
  }
  if (decision.kind === "require_reconfirmation" && decision.requiresSendPermission) {
    if (destination !== null) {
      const sendDecision = approvals.evaluateSend({ destination, target: request.target });
      if (sendDecision.kind === "deny") {
        return { kind: "deny", reason: sendDecision.reason };
      }
      if (sendDecision.kind === "require_send_permission") {
        const sendOutcome = await promptSendPermission(approvalPrompt, approvals, {
          destination,
          target: request.target,
        });
        if (sendOutcome.kind !== "granted") {
          return { kind: "deny", reason: sendOutcome.reason };
        }
      }
    }
  }
  return grant === undefined ? { kind: "allow" } : { kind: "allow", grant };
}
