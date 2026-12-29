import type { ApprovalController } from "./controller";
import type {
  ApprovalMode,
  ApprovalOutcome,
  OperationApprovalOutcome,
  OperationKind,
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "./types";

export interface ApprovalPromptUi {
  confirm(title: string, message: string): Promise<boolean>;
  select(title: string, options: string[]): Promise<string | undefined>;
}

export function describeTarget(target: TargetDescriptor): string {
  return target.kind === "tab"
    ? `タブ ${target.targetId} (${target.site})`
    : `ウィンドウ ${target.targetId}`;
}

export function describeOperation(kind: OperationKind): string {
  switch (kind) {
    case "normal":
      return "通常操作";
    case "send":
      return "送信";
    case "purchase":
      return "購入";
    case "delete":
      return "削除";
    case "unknown":
      return "影響不明の操作";
  }
}

export async function promptOperationApproval(
  ui: ApprovalPromptUi,
  controller: ApprovalController,
  request: OperationRequest,
): Promise<OperationApprovalOutcome> {
  const lines = [
    `対象: ${describeTarget(request.target)}`,
    `操作: ${describeOperation(request.kind)}`,
  ];
  if (request.detail !== undefined && request.detail.length > 0) {
    lines.push(`詳細: ${request.detail}`);
  }
  lines.push("この操作を実行してよいか確認してください。");
  const message = lines.join("\n");
  const generation = controller.currentGeneration;
  const approved = await ui.confirm("操作の承認", message);
  if (!approved) {
    return { kind: "rejected", reason: "user_declined" };
  }
  return controller.approveOperation(request, "user_key", generation);
}

export async function promptSendPermission(
  ui: ApprovalPromptUi,
  controller: ApprovalController,
  input: { readonly destination: SendDestination; readonly target: TargetDescriptor },
): Promise<ApprovalOutcome> {
  const message = [
    `送信先: ${input.destination.providerId}/${input.destination.modelId}`,
    `対象: ${describeTarget(input.target)}`,
    "この対象の画面画像・抽出した文字・ページ構造を送信してよいか確認してください。",
  ].join("\n");
  const generation = controller.currentGeneration;
  const approved = await ui.confirm("送信許可", message);
  if (!approved) {
    return { kind: "rejected", reason: "user_declined" };
  }
  return controller.grantSendPermission({
    source: "user_key",
    destination: input.destination,
    target: input.target,
    expectedGeneration: generation,
  });
}

export async function promptModeChange(
  ui: ApprovalPromptUi,
  controller: ApprovalController,
  mode: ApprovalMode,
): Promise<ApprovalOutcome> {
  if (mode === "final") {
    return controller.setMode("final", "user_key");
  }
  const message =
    "このセッションの依頼範囲内で、送信・購入・削除も個別承認なしで実行できるフル操作モードに切り替えます。停止・再起動・セッション変更で最終承認モードに戻ります。";
  const approved = await ui.confirm("フル操作モードへ切り替え", message);
  if (!approved) {
    return { kind: "rejected", reason: "user_declined" };
  }
  return controller.setMode("full", "user_key");
}

export async function promptModeSelect(
  ui: ApprovalPromptUi,
  controller: ApprovalController,
): Promise<ApprovalOutcome> {
  const choice = await ui.select("承認モード", ["最終承認モード", "フル操作モード"]);
  if (choice === "最終承認モード") {
    return promptModeChange(ui, controller, "final");
  }
  if (choice === "フル操作モード") {
    return promptModeChange(ui, controller, "full");
  }
  return { kind: "rejected", reason: "user_declined" };
}
