import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ApprovalController } from "../approval/controller";
import type { ApprovalPromptUi } from "../approval/prompt";
import type {
  OperationKind,
  OperationRequest,
  SendDestination,
  TargetDescriptor,
} from "../approval/types";
import { PlaywrightBrowserDriver } from "../browser/playwright-driver";
import { BrowserSession } from "../browser/session";
import { evaluateLocalTarget, siteForUrl } from "../browser/targets";
import type { DownloadRecord, FormField, PageSnapshot, TabInfo } from "../browser/types";
import { IpcError } from "../ipc/session";
import type { OperationGate } from "../operation/gate";
import { type StopController, StopRequestedError } from "../operation/stop";
import {
  type OperationBackend,
  type OperationExpectation,
  OperationFailedError,
} from "../operation/types";
import { resolveOperationGrant } from "./operation-grant";
import { throwOnOperationResult } from "./operation-result";

export type BrowserTabsInput =
  | { readonly action: "list" }
  | { readonly action: "open"; readonly url: string }
  | { readonly action: "close"; readonly tabId: string }
  | { readonly action: "activate"; readonly tabId: string };

export type BrowserObserveInput =
  | { readonly action: "snapshot"; readonly tabId: string }
  | { readonly action: "list_fields"; readonly tabId: string }
  | { readonly action: "list_downloads" };

export interface BrowserActBase {
  readonly draft?: boolean;
  readonly guidanceOnly?: boolean;
  readonly important?: boolean;
  readonly detail?: string;
}

export type BrowserActInput = BrowserActBase &
  (
    | { readonly action: "navigate"; readonly tabId: string; readonly url: string }
    | {
        readonly action: "click";
        readonly tabId: string;
        readonly nodeId: string;
        readonly sceneRevision: number;
        readonly button?: "left" | "right" | "middle";
        readonly count?: 1 | 2 | 3;
      }
    | {
        readonly action: "fill";
        readonly tabId: string;
        readonly fieldId: string;
        readonly value: string;
        readonly sceneRevision: number;
      }
    | {
        readonly action: "check";
        readonly tabId: string;
        readonly fieldId: string;
        readonly checked: boolean;
        readonly sceneRevision: number;
      }
    | {
        readonly action: "select";
        readonly tabId: string;
        readonly fieldId: string;
        readonly value: string;
        readonly sceneRevision: number;
      }
    | {
        readonly action: "upload";
        readonly tabId: string;
        readonly fieldId: string;
        readonly filePath: string;
        readonly sceneRevision: number;
      }
    | { readonly action: "cancel_download"; readonly downloadId: string }
  );

export type BrowserTabsResult = {
  readonly tabs?: readonly TabInfo[];
  readonly tab?: TabInfo;
};

export type BrowserObserveResult =
  | { readonly kind: "snapshot"; readonly snapshot: PageSnapshot; readonly tab: TabInfo }
  | { readonly kind: "list_fields"; readonly fields: readonly FormField[]; readonly tab: TabInfo }
  | { readonly kind: "list_downloads"; readonly downloads: readonly DownloadRecord[] };

export interface BrowserOperationsOptions {
  readonly browserFactory?: () => BrowserSession;
  readonly browserProfileBaseDir?: string;
}

export interface BrowserOperationsContext {
  readonly approvals: ApprovalController;
  readonly stopController: StopController;
  readonly gate: OperationGate;
  readonly options: BrowserOperationsOptions;
  destination(): SendDestination | null;
  approvalPrompt(): ApprovalPromptUi | null;
  piSessionId(): string | null;
  requestTargetApproval(target: TargetDescriptor): Promise<boolean>;
}

type ReadResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "blocked"; readonly reason: string; readonly message?: string };

function browserBlockedError(reason: string, message?: string): IpcError {
  return new IpcError(
    "operation_denied",
    message === undefined ? `browser blocked: ${reason}` : `browser blocked: ${reason}: ${message}`,
  );
}

function tabTargetDescriptor(tab: TabInfo): TargetDescriptor {
  return {
    kind: "tab",
    targetId: tab.tabId,
    site: siteForUrl(tab.url),
    openedByTask: tab.openedByTask,
  };
}

export class BrowserOperations {
  private readonly context: BrowserOperationsContext;
  private browserSession: BrowserSession | null = null;
  private browserStarting: Promise<BrowserSession> | null = null;

  constructor(context: BrowserOperationsContext) {
    this.context = context;
  }

  async stop(): Promise<void> {
    const browser = this.browserSession;
    this.browserSession = null;
    this.browserStarting = null;
    if (browser !== null) {
      await browser.stop();
    }
  }

  private ensureNotStopped(): void {
    if (this.context.stopController.isStopped || this.context.approvals.snapshot().stopped) {
      throw new IpcError("stopped", "operations are stopped; run /skydive start to resume");
    }
  }

  private ensureNotInterrupted(): void {
    this.ensureNotStopped();
    if (this.context.stopController.isInterrupted) {
      throw new IpcError("interrupted", "operations are interrupted; wait for the user to resume");
    }
  }

  async reobserveTab(tabId: string): Promise<boolean> {
    this.ensureNotStopped();
    const session = this.browserSession;
    if (session === null || session.currentState !== "running") {
      return false;
    }
    try {
      const result = await session.snapshot(tabId);
      return result.kind === "ok";
    } catch {
      return false;
    }
  }

  private async runBrowserRead<T>(execute: () => Promise<ReadResult<T>>): Promise<T> {
    this.ensureNotStopped();
    const result = await execute();
    if (result.kind !== "ok") {
      throw browserBlockedError(result.reason, result.message);
    }
    return result.value;
  }

  private async ensureBrowserSession(): Promise<BrowserSession> {
    this.ensureNotStopped();
    const existing = this.browserSession;
    if (existing !== null && existing.currentState === "running") {
      return existing;
    }
    if (existing !== null && existing.currentState === "stopped") {
      this.browserSession = null;
    }
    if (this.browserStarting !== null) {
      return this.browserStarting;
    }
    const session = this.createBrowserSession();
    this.browserSession = session;
    const starting = (async () => {
      const outcome = await session.start();
      if (outcome.kind !== "ok") {
        this.browserSession = null;
        throw browserBlockedError(
          outcome.reason,
          outcome.message === undefined
            ? "browser failed to start"
            : `browser failed to start: ${outcome.message}`,
        );
      }
      return session;
    })();
    this.browserStarting = starting;
    try {
      return await starting;
    } finally {
      this.browserStarting = null;
    }
  }

  private createBrowserSession(): BrowserSession {
    if (this.context.options.browserFactory !== undefined) {
      return this.context.options.browserFactory();
    }
    const baseDir =
      this.context.options.browserProfileBaseDir ??
      join(homedir(), ".pi-skydive", "browser-profiles");
    return new BrowserSession({
      driver: new PlaywrightBrowserDriver(),
      profileBaseDir: baseDir,
      profileId: "default",
      inputEnabled: true,
      stop: this.context.stopController,
      authorizer: async () => ({ kind: "allow" }),
    });
  }

  private async findBrowserTab(session: BrowserSession, tabId: string): Promise<TabInfo> {
    const listed = await session.listTabs();
    if (listed.kind !== "ok") {
      throw browserBlockedError(listed.reason, listed.message);
    }
    const tab = listed.value.find((entry) => entry.tabId === tabId);
    if (tab === undefined) {
      throw new IpcError("target_mismatch", `browser tab ${tabId} was not found`);
    }
    return tab;
  }

  private browserTargetFor(tab: TabInfo | null, url?: string): TargetDescriptor {
    const effectiveUrl = url ?? tab?.url ?? "";
    const site = siteForUrl(effectiveUrl);
    if (tab !== null) {
      return { kind: "tab", targetId: tab.tabId, site, openedByTask: tab.openedByTask };
    }
    return {
      kind: "tab",
      targetId: `browser:${site.length > 0 ? site : "new"}`,
      site,
      openedByTask: true,
    };
  }

  private browserOperationRequest(input: {
    readonly kind: OperationKind;
    readonly target: TargetDescriptor;
    readonly withinRequestScope: boolean;
    readonly draft?: boolean;
    readonly guidanceOnly?: boolean;
    readonly detail?: string;
  }): OperationRequest {
    return {
      kind: input.kind,
      target: input.target,
      origin: "user",
      withinRequestScope: input.withinRequestScope,
      draft: input.draft === true,
      guidanceOnly: input.guidanceOnly === true,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    };
  }

  private browserExpectation(request: OperationRequest): OperationExpectation {
    return {
      sessionId: this.context.piSessionId() ?? "browser-session",
      targetId: request.target.targetId,
      targetVersion: 1,
      observationId: "browser",
      permissionGeneration: this.context.approvals.currentGeneration,
      interruptGeneration: this.context.stopController.interruptGeneration,
    };
  }

  private async runBrowserOperation(
    request: OperationRequest,
    execute: () => Promise<void>,
  ): Promise<void> {
    const resolved = await resolveOperationGrant(
      this.context.approvals,
      this.context.approvalPrompt(),
      this.context.destination(),
      request,
    );
    if (resolved.kind === "deny") {
      throw new IpcError("operation_denied", resolved.reason);
    }
    const backend: OperationBackend<void, void> = {
      execute: async () => {
        try {
          await execute();
          return { kind: "completed", value: undefined };
        } catch (error) {
          if (error instanceof StopRequestedError) {
            throw error;
          }
          if (error instanceof OperationFailedError) {
            throw error;
          }
          throw new OperationFailedError(error instanceof Error ? error.message : String(error));
        }
      },
    };
    const result = await this.context.gate.submit(
      {
        operationId: randomUUID(),
        request,
        expectation: this.browserExpectation(request),
        action: undefined,
        ...(resolved.grant === undefined ? {} : { grant: resolved.grant }),
      },
      backend,
    );
    throwOnOperationResult(result);
  }

  async browserTabs(input: BrowserTabsInput): Promise<BrowserTabsResult> {
    if (input.action !== "list") {
      this.ensureNotInterrupted();
    }
    const session = await this.ensureBrowserSession();
    switch (input.action) {
      case "list": {
        const tabs = await this.runBrowserRead(() => session.listTabs());
        return { tabs };
      }
      case "open": {
        const external = evaluateLocalTarget(input.url).kind !== "allow";
        const request = this.browserOperationRequest({
          kind: external ? "unknown" : "normal",
          target: this.browserTargetFor(null, input.url),
          withinRequestScope: !external,
          ...(external ? { detail: input.url } : {}),
        });
        let tab: TabInfo | null = null;
        await this.runBrowserOperation(request, async () => {
          const result = await session.openTab(input.url);
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
          tab = result.value;
        });
        return tab === null ? {} : { tab };
      }
      case "close": {
        const tab = await this.findBrowserTab(session, input.tabId);
        const request = this.browserOperationRequest({
          kind: "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
        });
        await this.runBrowserOperation(request, async () => {
          const result = await session.closeTab(input.tabId);
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
        });
        return {};
      }
      case "activate": {
        const tab = await this.findBrowserTab(session, input.tabId);
        const request = this.browserOperationRequest({
          kind: "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
        });
        await this.runBrowserOperation(request, async () => {
          const result = await session.activateTab(input.tabId);
          if (result.kind !== "ok") {
            throw browserBlockedError(result.reason, result.message);
          }
        });
        return {};
      }
    }
  }

  async browserObserve(input: BrowserObserveInput): Promise<BrowserObserveResult> {
    const session = await this.ensureBrowserSession();
    if (input.action === "list_downloads") {
      const downloads = await this.runBrowserRead(() => session.listDownloads());
      return { kind: "list_downloads", downloads };
    }
    const tab = await this.findBrowserTab(session, input.tabId);
    const approved = await this.context.requestTargetApproval(tabTargetDescriptor(tab));
    if (!approved) {
      throw new IpcError("target_mismatch", "target change was not approved");
    }
    const request = this.browserOperationRequest({
      kind: "normal",
      target: tabTargetDescriptor(tab),
      withinRequestScope: true,
    });
    if (input.action === "snapshot") {
      let snapshot: PageSnapshot | null = null;
      await this.runBrowserOperation(request, async () => {
        const result = await session.snapshot(input.tabId);
        if (result.kind !== "ok") {
          throw browserBlockedError(result.reason, result.message);
        }
        snapshot = result.value;
      });
      if (snapshot === null) {
        throw new IpcError("native_error", "browser snapshot was not produced");
      }
      return { kind: "snapshot", snapshot, tab };
    }
    let fields: readonly FormField[] = [];
    await this.runBrowserOperation(request, async () => {
      const result = await session.listFields(input.tabId);
      if (result.kind !== "ok") {
        throw browserBlockedError(result.reason, result.message);
      }
      fields = result.value;
    });
    return { kind: "list_fields", fields, tab };
  }

  async browserAct(input: BrowserActInput): Promise<void> {
    this.ensureNotInterrupted();
    const session = await this.ensureBrowserSession();
    const common = {
      ...(input.draft === true ? { draft: true } : {}),
      ...(input.guidanceOnly === true ? { guidanceOnly: true } : {}),
    };
    if (input.action === "cancel_download") {
      const request = this.browserOperationRequest({
        kind: input.important === true ? "unknown" : "normal",
        target: this.browserTargetFor(null),
        withinRequestScope: true,
        ...common,
      });
      await this.runBrowserOperation(request, async () => {
        const outcome = await session.cancelDownload(input.downloadId);
        if (outcome.kind !== "ok") {
          throw browserBlockedError(outcome.reason, outcome.message);
        }
      });
      return;
    }
    const tab = await this.findBrowserTab(session, input.tabId);
    const approved = await this.context.requestTargetApproval(tabTargetDescriptor(tab));
    if (!approved) {
      throw new IpcError("target_mismatch", "target change was not approved");
    }
    switch (input.action) {
      case "navigate": {
        const external = evaluateLocalTarget(input.url).kind !== "allow";
        const request = this.browserOperationRequest({
          kind: external ? "unknown" : "normal",
          target: this.browserTargetFor(tab, input.url),
          withinRequestScope: !external,
          ...common,
          ...(external ? { detail: input.url } : {}),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.navigate(input.tabId, input.url);
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "click": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.clickElement({
            tabId: input.tabId,
            nodeId: input.nodeId,
            sceneRevision: input.sceneRevision,
            ...(input.button === undefined ? {} : { button: input.button }),
            ...(input.count === undefined ? {} : { count: input.count }),
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "fill": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.fillField({
            tabId: input.tabId,
            fieldId: input.fieldId,
            value: input.value,
            sceneRevision: input.sceneRevision,
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "check": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.setChecked({
            tabId: input.tabId,
            fieldId: input.fieldId,
            checked: input.checked,
            sceneRevision: input.sceneRevision,
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "select": {
        const request = this.browserOperationRequest({
          kind: input.important === true ? "unknown" : "normal",
          target: tabTargetDescriptor(tab),
          withinRequestScope: true,
          ...common,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.selectOption({
            tabId: input.tabId,
            fieldId: input.fieldId,
            value: input.value,
            sceneRevision: input.sceneRevision,
            ...(input.important === undefined ? {} : { important: input.important }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
      case "upload": {
        const request = this.browserOperationRequest({
          kind: "unknown",
          target: tabTargetDescriptor(tab),
          withinRequestScope: false,
          ...common,
          detail: input.detail ?? input.filePath,
        });
        await this.runBrowserOperation(request, async () => {
          const outcome = await session.uploadFile({
            tabId: input.tabId,
            fieldId: input.fieldId,
            filePath: input.filePath,
            sceneRevision: input.sceneRevision,
            important: true,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            ...common,
          });
          if (outcome.kind !== "ok") {
            throw browserBlockedError(outcome.reason, outcome.message);
          }
        });
        return;
      }
    }
  }
}
