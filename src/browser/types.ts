export type BrowserState = "idle" | "running" | "stopped";

export interface BrowserProfile {
  readonly profileId: string;
  readonly directory: string;
  readonly dedicated: true;
}

export interface TabInfo {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly openedByTask: boolean;
  readonly openerTabId?: string;
}

export interface AccessibilityNode {
  readonly nodeId: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly children: readonly AccessibilityNode[];
}

export interface DomNode {
  readonly nodeId: string;
  readonly tagName: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly text?: string;
  readonly children: readonly DomNode[];
}

export interface PageSnapshot {
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly sceneRevision: number;
  readonly dom: DomNode;
  readonly accessibility: AccessibilityNode;
}

export type FormFieldType =
  "text" | "email" | "password" | "textarea" | "checkbox" | "select" | "file";

export interface FormField {
  readonly fieldId: string;
  readonly label: string;
  readonly type: FormFieldType;
  readonly required: boolean;
  readonly value?: string;
  readonly options?: readonly string[];
}

export interface OperationAuthorizationFields {
  readonly important?: boolean;
  readonly draft?: boolean;
  readonly guidanceOnly?: boolean;
  readonly detail?: string;
}

export interface FormFillRequest extends OperationAuthorizationFields {
  readonly tabId: string;
  readonly fieldId: string;
  readonly value: string;
  readonly sceneRevision: number;
}

export interface FileUploadRequest extends OperationAuthorizationFields {
  readonly tabId: string;
  readonly fieldId: string;
  readonly filePath: string;
  readonly sceneRevision: number;
}

export interface FormCheckRequest extends OperationAuthorizationFields {
  readonly tabId: string;
  readonly fieldId: string;
  readonly checked: boolean;
  readonly sceneRevision: number;
}

export interface FormSelectRequest extends OperationAuthorizationFields {
  readonly tabId: string;
  readonly fieldId: string;
  readonly value: string;
  readonly sceneRevision: number;
}

export interface ElementClickRequest extends OperationAuthorizationFields {
  readonly tabId: string;
  readonly nodeId: string;
  readonly sceneRevision: number;
  readonly button?: "left" | "right" | "middle";
  readonly count?: 1 | 2 | 3;
}

export class StaleElementError extends Error {
  constructor(message = "element reference is stale") {
    super(message);
    this.name = "StaleElementError";
  }
}

export type BrowserActionKind =
  | "navigate"
  | "open_tab"
  | "close_tab"
  | "activate_tab"
  | "click"
  | "fill"
  | "check"
  | "select"
  | "upload"
  | "download_cancel";

export interface BrowserAuthorizationRequest {
  readonly action: BrowserActionKind;
  readonly tab: TabInfo | null;
  readonly url?: string;
  readonly external: boolean;
  readonly important: boolean;
  readonly draft?: boolean;
  readonly guidanceOnly?: boolean;
  readonly detail?: string;
}

export type BrowserAuthorizationDecision =
  { readonly kind: "allow" } | { readonly kind: "blocked"; readonly reason: string };

export type BrowserAuthorizer = (
  request: BrowserAuthorizationRequest,
) => Promise<BrowserAuthorizationDecision>;

export type DownloadState = "started" | "completed" | "cancelled" | "failed";

export interface DownloadRecord {
  readonly downloadId: string;
  readonly url: string;
  readonly suggestedFilename: string;
  readonly state: DownloadState;
  readonly filePath?: string;
}

export type BrowserBlockReason =
  | "not_running"
  | "stopped"
  | "input_disabled"
  | "authorization_denied"
  | "stale_element"
  | "invalid_url"
  | "unsupported_scheme"
  | "external_target_not_allowed"
  | "tab_not_found"
  | "invalid_profile_id"
  | "profile_outside_dedicated_root"
  | "shared_browser_profile_forbidden"
  | "cookie_copy_forbidden"
  | "operation_failed";

export type BrowserOutcome =
  | { readonly kind: "ok" }
  | {
      readonly kind: "blocked";
      readonly reason: BrowserBlockReason;
      readonly message?: string;
    };

export type BrowserResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | {
      readonly kind: "blocked";
      readonly reason: BrowserBlockReason;
      readonly message?: string;
    };
