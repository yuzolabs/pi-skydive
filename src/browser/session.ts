import {
  awaitWithStop,
  type RetryOptions,
  StopController,
  StopRequestedError,
  withRetry,
} from "../operation/stop";
import { commonSharedBrowserRoots, createDedicatedProfile } from "./profile";
import { evaluateLocalTarget, originForUrl } from "./targets";
import {
  type BrowserActionKind,
  type BrowserAuthorizationDecision,
  type BrowserAuthorizationRequest,
  type BrowserAuthorizer,
  type BrowserBlockReason,
  type BrowserOutcome,
  type BrowserProfile,
  type BrowserResult,
  type BrowserState,
  type DownloadRecord,
  type ElementClickRequest,
  type FileUploadRequest,
  type FormCheckRequest,
  type FormField,
  type FormFillRequest,
  type FormSelectRequest,
  type OperationAuthorizationFields,
  type PageSnapshot,
  StaleElementError,
  type TabInfo,
} from "./types";

export interface BrowserDriver {
  launch(profile: BrowserProfile): Promise<void>;
  close(): Promise<void>;
  setNavigationGuard(guard: (url: string) => boolean): Promise<void>;
  listTabs(): Promise<TabInfo[]>;
  openTab(url: string, options: { readonly openedByTask: boolean }): Promise<TabInfo>;
  closeTab(tabId: string): Promise<void>;
  activateTab(tabId: string): Promise<void>;
  navigate(tabId: string, url: string): Promise<void>;
  snapshot(tabId: string): Promise<PageSnapshot>;
  listFields(tabId: string): Promise<FormField[]>;
  fillField(request: FormFillRequest): Promise<void>;
  uploadFile(request: FileUploadRequest): Promise<void>;
  setChecked(request: FormCheckRequest): Promise<void>;
  selectOption(request: FormSelectRequest): Promise<void>;
  clickElement(request: ElementClickRequest): Promise<void>;
  listDownloads(): Promise<DownloadRecord[]>;
  cancelDownload(downloadId: string): Promise<void>;
}

export interface BrowserSessionOptions {
  readonly driver: BrowserDriver;
  readonly profileBaseDir: string;
  readonly profileId: string;
  readonly inputEnabled?: boolean;
  readonly retry?: RetryOptions;
  readonly sharedBrowserRoots?: readonly string[];
  readonly stopTimeoutMs?: number;
  readonly authorizer?: BrowserAuthorizer;
  readonly stop?: StopController;
}

const DEFAULT_STOP_TIMEOUT_MS = 3000;

type TabLookup =
  | { readonly kind: "ok"; readonly tab: TabInfo }
  | { readonly kind: "blocked"; readonly reason: BrowserBlockReason; readonly message?: string };

type BlockedOutcome = {
  readonly kind: "blocked";
  readonly reason: BrowserBlockReason;
  readonly message?: string;
};

type NavigationAuthorization = { readonly kind: "ok"; readonly url: string } | BlockedOutcome;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function awaitWithStop<T>(promise: Promise<T>, stop: StopController): Promise<T> {
  void promise.catch(() => undefined);
  let unsubscribe: () => void = () => {};
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        unsubscribe = stop.onStop(() => {
          reject(new StopRequestedError());
        });
      }),
    ]);
  } finally {
    unsubscribe();
  }
}

function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolveRace) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveRace();
    };
    const timer = setTimeout(finish, timeoutMs);
    promise.then(finish, finish);
  });
}

export class BrowserSession {
  private state: BrowserState = "idle";
  private profile: BrowserProfile | null = null;
  private stopController: StopController;
  private readonly sharedStop: StopController | null;
  private readonly inputEnabled: boolean;
  private readonly retryOptions: RetryOptions;
  private readonly sharedBrowserRoots: readonly string[];
  private readonly stopTimeoutMs: number;
  private readonly authorizer: BrowserAuthorizer | undefined;
  private readonly approvedOrigins = new Set<string>();
  private readonly options: BrowserSessionOptions;

  constructor(options: BrowserSessionOptions) {
    this.options = options;
    this.sharedStop = options.stop ?? null;
    this.stopController = options.stop ?? new StopController();
    this.inputEnabled = options.inputEnabled ?? false;
    this.retryOptions = options.retry ?? { attempts: 1, delayMs: 0 };
    this.sharedBrowserRoots = options.sharedBrowserRoots ?? commonSharedBrowserRoots();
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.authorizer = options.authorizer;
  }

  get currentState(): BrowserState {
    return this.state;
  }

  get currentProfile(): BrowserProfile | null {
    return this.profile;
  }

  get inputAllowed(): boolean {
    return this.inputEnabled;
  }

  async start(): Promise<BrowserOutcome> {
    if (this.state === "running") {
      return { kind: "ok" };
    }
    if (this.state === "stopped") {
      return this.blocked("stopped");
    }
    const created = createDedicatedProfile({
      baseDir: this.options.profileBaseDir,
      profileId: this.options.profileId,
      sharedBrowserRoots: this.sharedBrowserRoots,
    });
    if (created.kind === "denied") {
      return this.blocked(created.reason);
    }
    this.profile = created.profile;
    if (this.sharedStop === null) {
      this.stopController = new StopController();
    }
    this.approvedOrigins.clear();
    try {
      await this.options.driver.launch(created.profile);
      await this.options.driver.setNavigationGuard((url) => this.isUrlAllowed(url));
    } catch (error) {
      await this.options.driver.close().catch(() => undefined);
      this.profile = null;
      this.state = "idle";
      return this.blocked("operation_failed", errorMessage(error));
    }
    this.state = "running";
    return { kind: "ok" };
  }

  async stop(): Promise<void> {
    if (this.state === "stopped") {
      return;
    }
    this.stopController.stop();
    this.state = "stopped";
    this.approvedOrigins.clear();
    const close = this.options.driver.close().catch(() => undefined);
    await raceWithTimeout(close, this.stopTimeoutMs);
    this.profile = null;
  }

  async listTabs(): Promise<BrowserResult<readonly TabInfo[]>> {
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    try {
      return { kind: "ok", value: await this.options.driver.listTabs() };
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
    }
  }

  async openLocalTab(url: string): Promise<BrowserResult<TabInfo>> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const target = evaluateLocalTarget(url);
    if (target.kind === "deny") {
      return this.blocked(target.reason);
    }
    const denied = await this.authorize({
      action: "open_tab",
      tab: null,
      url: target.url,
      external: false,
      important: false,
    });
    if (denied !== null) {
      return denied;
    }
    const stopped = this.runningBlock();
    if (stopped !== null) {
      return this.blocked(stopped);
    }
    try {
      const tab = await withRetry(
        () =>
          awaitWithStop(
            this.options.driver.openTab(target.url, { openedByTask: true }),
            this.stopController,
          ),
        this.stopController,
        this.retryOptions,
      );
      const finalBlock = this.urlBlock(tab.url);
      if (finalBlock !== null) {
        await this.options.driver.closeTab(tab.tabId).catch(() => undefined);
        return this.blocked(finalBlock);
      }
      return { kind: "ok", value: tab };
    } catch (error) {
      return this.retryBlocked(error);
    }
  }

  async openTab(url: string): Promise<BrowserResult<TabInfo>> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const authorized = await this.authorizeNavigation(url, "open_tab", null);
    if (authorized.kind === "blocked") {
      return authorized;
    }
    try {
      const tab = await withRetry(
        () =>
          awaitWithStop(
            this.options.driver.openTab(authorized.url, { openedByTask: true }),
            this.stopController,
          ),
        this.stopController,
        this.retryOptions,
      );
      const finalBlock = this.urlBlock(tab.url);
      if (finalBlock !== null) {
        await this.options.driver.closeTab(tab.tabId).catch(() => undefined);
        return this.blocked(finalBlock);
      }
      return { kind: "ok", value: tab };
    } catch (error) {
      return this.retryBlocked(error);
    }
  }

  async closeTab(tabId: string): Promise<BrowserOutcome> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const found = await this.findTabOutcome(tabId);
    if (found.kind !== "ok") {
      return found;
    }
    const denied = await this.authorize({
      action: "close_tab",
      tab: found.tab,
      external: evaluateLocalTarget(found.tab.url).kind !== "allow",
      important: false,
    });
    if (denied !== null) {
      return denied;
    }
    const stopped = this.runningBlock();
    if (stopped !== null) {
      return this.blocked(stopped);
    }
    try {
      await awaitWithStop(this.options.driver.closeTab(tabId), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async activateTab(tabId: string): Promise<BrowserOutcome> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const found = await this.findTabOutcome(tabId);
    if (found.kind !== "ok") {
      return found;
    }
    const denied = await this.authorize({
      action: "activate_tab",
      tab: found.tab,
      external: evaluateLocalTarget(found.tab.url).kind !== "allow",
      important: false,
    });
    if (denied !== null) {
      return denied;
    }
    const stopped = this.runningBlock();
    if (stopped !== null) {
      return this.blocked(stopped);
    }
    try {
      await awaitWithStop(this.options.driver.activateTab(tabId), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async navigate(tabId: string, url: string): Promise<BrowserOutcome> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const found = await this.findTabOutcome(tabId);
    if (found.kind !== "ok") {
      return found;
    }
    const authorized = await this.authorizeNavigation(url, "navigate", found.tab);
    if (authorized.kind === "blocked") {
      return authorized;
    }
    try {
      await withRetry(
        () =>
          awaitWithStop(this.options.driver.navigate(tabId, authorized.url), this.stopController),
        this.stopController,
        this.retryOptions,
      );
    } catch (error) {
      return this.retryBlocked(error);
    }
    const after = await this.findTabOutcome(tabId);
    if (after.kind !== "ok") {
      return after;
    }
    const finalBlock = this.urlBlock(after.tab.url);
    if (finalBlock !== null) {
      return this.blocked(finalBlock);
    }
    return { kind: "ok" };
  }

  async snapshot(tabId: string): Promise<BrowserResult<PageSnapshot>> {
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const tab = await this.findTab(tabId);
    if (tab === null) {
      return this.blocked("tab_not_found");
    }
    const urlBlock = this.urlBlock(tab.url);
    if (urlBlock !== null) {
      return this.blocked(urlBlock);
    }
    try {
      const snapshot = await withRetry(
        () => awaitWithStop(this.options.driver.snapshot(tabId), this.stopController),
        this.stopController,
        this.retryOptions,
      );
      return { kind: "ok", value: snapshot };
    } catch (error) {
      return this.retryBlocked(error);
    }
  }

  async listFields(tabId: string): Promise<BrowserResult<readonly FormField[]>> {
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const tab = await this.findTab(tabId);
    if (tab === null) {
      return this.blocked("tab_not_found");
    }
    const urlBlock = this.urlBlock(tab.url);
    if (urlBlock !== null) {
      return this.blocked(urlBlock);
    }
    try {
      return {
        kind: "ok",
        value: await awaitWithStop(this.options.driver.listFields(tabId), this.stopController),
      };
    } catch (error) {
      return this.retryBlocked(error);
    }
  }

  async fillField(request: FormFillRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId, "fill", request);
    if (gate !== null) {
      return gate;
    }
    try {
      await awaitWithStop(this.options.driver.fillField(request), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async uploadFile(request: FileUploadRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId, "upload", {
      ...request,
      important: true,
      detail: request.detail ?? request.filePath,
    });
    if (gate !== null) {
      return gate;
    }
    try {
      await awaitWithStop(this.options.driver.uploadFile(request), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async setChecked(request: FormCheckRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId, "check", request);
    if (gate !== null) {
      return gate;
    }
    try {
      await awaitWithStop(this.options.driver.setChecked(request), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async selectOption(request: FormSelectRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId, "select", request);
    if (gate !== null) {
      return gate;
    }
    try {
      await awaitWithStop(this.options.driver.selectOption(request), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async clickElement(request: ElementClickRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId, "click", request);
    if (gate !== null) {
      return gate;
    }
    try {
      await awaitWithStop(this.options.driver.clickElement(request), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  async listDownloads(): Promise<BrowserResult<readonly DownloadRecord[]>> {
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    try {
      return { kind: "ok", value: await this.options.driver.listDownloads() };
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
    }
  }

  async cancelDownload(downloadId: string): Promise<BrowserOutcome> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const denied = await this.authorize({
      action: "download_cancel",
      tab: null,
      external: false,
      important: false,
    });
    if (denied !== null) {
      return denied;
    }
    const stopped = this.runningBlock();
    if (stopped !== null) {
      return this.blocked(stopped);
    }
    try {
      await awaitWithStop(this.options.driver.cancelDownload(downloadId), this.stopController);
      return { kind: "ok" };
    } catch (error) {
      return this.inputBlocked(error);
    }
  }

  private inputEnabledBlock(): BlockedOutcome | null {
    return this.inputEnabled ? null : this.blocked("input_disabled");
  }

  private runningBlock(): BrowserBlockReason | null {
    if (this.state === "stopped" || this.stopController.isStopped) {
      return "stopped";
    }
    if (this.state !== "running") {
      return "not_running";
    }
    return null;
  }

  private async findTab(tabId: string): Promise<TabInfo | null> {
    const tabs = await this.options.driver.listTabs();
    return tabs.find((tab) => tab.tabId === tabId) ?? null;
  }

  private async inputGate(
    tabId: string,
    action: BrowserActionKind,
    fields: OperationAuthorizationFields,
  ): Promise<BrowserOutcome | null> {
    const disabled = this.inputEnabledBlock();
    if (disabled !== null) {
      return disabled;
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const found = await this.findTabOutcome(tabId);
    if (found.kind !== "ok") {
      return found;
    }
    const stopped = this.runningBlock();
    if (stopped !== null) {
      return this.blocked(stopped);
    }
    const urlBlock = this.urlBlock(found.tab.url);
    if (urlBlock !== null) {
      return this.blocked(urlBlock);
    }
    const denied = await this.authorize({
      action,
      tab: found.tab,
      external: evaluateLocalTarget(found.tab.url).kind !== "allow",
      important: fields.important === true,
      ...(fields.draft === true ? { draft: true } : {}),
      ...(fields.guidanceOnly === true ? { guidanceOnly: true } : {}),
      ...(fields.detail === undefined ? {} : { detail: fields.detail }),
    });
    if (denied !== null) {
      return denied;
    }
    const stoppedAfter = this.runningBlock();
    if (stoppedAfter !== null) {
      return this.blocked(stoppedAfter);
    }
    return null;
  }

  private async findTabOutcome(tabId: string): Promise<TabLookup> {
    let tab: TabInfo | null;
    try {
      tab = await this.findTab(tabId);
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
    }
    if (tab === null) {
      return this.blocked("tab_not_found");
    }
    return { kind: "ok", tab };
  }

  private urlBlock(rawUrl: string): BrowserBlockReason | null {
    const local = evaluateLocalTarget(rawUrl);
    if (local.kind === "allow") {
      return null;
    }
    if (local.reason !== "external_target_not_allowed") {
      return local.reason;
    }
    const origin = originForUrl(rawUrl);
    if (origin !== null && this.approvedOrigins.has(origin)) {
      return null;
    }
    return local.reason;
  }

  private isUrlAllowed(rawUrl: string): boolean {
    return this.urlBlock(rawUrl) === null;
  }

  private async authorize(request: BrowserAuthorizationRequest): Promise<BlockedOutcome | null> {
    const authorizer = this.authorizer;
    if (authorizer === undefined) {
      return null;
    }
    let decision: BrowserAuthorizationDecision;
    try {
      decision = await authorizer(request);
    } catch (error) {
      return this.blocked("authorization_denied", errorMessage(error));
    }
    if (decision.kind !== "allow") {
      return this.blocked("authorization_denied", decision.reason);
    }
    return null;
  }

  private async authorizeNavigation(
    rawUrl: string,
    action: BrowserActionKind,
    tab: TabInfo | null,
  ): Promise<NavigationAuthorization> {
    const local = evaluateLocalTarget(rawUrl);
    if (local.kind === "allow") {
      const denied = await this.authorize({
        action,
        tab,
        url: local.url,
        external: false,
        important: false,
      });
      if (denied !== null) {
        return denied;
      }
      const stopped = this.runningBlock();
      if (stopped !== null) {
        return this.blocked(stopped);
      }
      return { kind: "ok", url: local.url };
    }
    if (local.reason !== "external_target_not_allowed") {
      return this.blocked(local.reason);
    }
    const origin = originForUrl(rawUrl);
    if (origin === null) {
      return this.blocked("external_target_not_allowed");
    }
    if (!this.approvedOrigins.has(origin)) {
      if (this.authorizer === undefined) {
        return this.blocked("external_target_not_allowed");
      }
      const denied = await this.authorize({
        action,
        tab,
        url: rawUrl,
        external: true,
        important: true,
        detail: rawUrl,
      });
      if (denied !== null) {
        return denied;
      }
      const stopped = this.runningBlock();
      if (stopped !== null) {
        return this.blocked(stopped);
      }
      this.approvedOrigins.add(origin);
    }
    return { kind: "ok", url: rawUrl };
  }

  private inputBlocked(error: unknown): BrowserOutcome {
    if (error instanceof StaleElementError) {
      return this.blocked("stale_element", error.message);
    }
    if (error instanceof StopRequestedError) {
      return this.blocked("stopped");
    }
    return this.blocked("operation_failed", errorMessage(error));
  }

  private retryBlocked<T>(error: unknown): BrowserResult<T> {
    if (error instanceof StopRequestedError) {
      return this.blocked("stopped");
    }
    return this.blocked("operation_failed", errorMessage(error));
  }

  private blocked(
    reason: BrowserBlockReason,
    message?: string,
  ): { readonly kind: "blocked"; readonly reason: BrowserBlockReason; readonly message?: string } {
    return message === undefined
      ? { kind: "blocked", reason }
      : { kind: "blocked", reason, message };
  }
}
