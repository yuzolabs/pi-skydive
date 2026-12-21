import { createDedicatedProfile } from "./profile";
import { type RetryOptions, StopController, StopRequestedError, withRetry } from "./stop";
import { evaluateLocalTarget } from "./targets";
import type {
  BrowserBlockReason,
  BrowserOutcome,
  BrowserProfile,
  BrowserResult,
  BrowserState,
  DownloadRecord,
  FileUploadRequest,
  FormFillRequest,
  PageSnapshot,
  TabInfo,
} from "./types";

export interface BrowserDriver {
  launch(profile: BrowserProfile): Promise<void>;
  close(): Promise<void>;
  listTabs(): Promise<TabInfo[]>;
  openTab(url: string, options: { readonly openedByTask: boolean }): Promise<TabInfo>;
  closeTab(tabId: string): Promise<void>;
  snapshot(tabId: string): Promise<PageSnapshot>;
  fillField(request: FormFillRequest): Promise<void>;
  uploadFile(request: FileUploadRequest): Promise<void>;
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
}

const DEFAULT_STOP_TIMEOUT_MS = 3000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

export class BrowserSession {
  private state: BrowserState = "idle";
  private profile: BrowserProfile | null = null;
  private stopController = new StopController();
  private readonly inputEnabled: boolean;
  private readonly retryOptions: RetryOptions;
  private readonly sharedBrowserRoots: readonly string[];
  private readonly stopTimeoutMs: number;

  constructor(private readonly options: BrowserSessionOptions) {
    this.inputEnabled = options.inputEnabled ?? false;
    this.retryOptions = options.retry ?? { attempts: 1, delayMs: 0 };
    this.sharedBrowserRoots = options.sharedBrowserRoots ?? [];
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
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
    this.stopController = new StopController();
    try {
      await this.options.driver.launch(created.profile);
    } catch (error) {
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
    const close = this.options.driver.close().catch(() => undefined);
    await Promise.race([close, delay(this.stopTimeoutMs)]);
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
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    const target = evaluateLocalTarget(url);
    if (target.kind === "deny") {
      return this.blocked(target.reason);
    }
    try {
      const tab = await withRetry(
        () => this.options.driver.openTab(target.url, { openedByTask: true }),
        this.stopController,
        this.retryOptions,
      );
      return { kind: "ok", value: tab };
    } catch (error) {
      return this.retryBlocked(error);
    }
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
    const target = evaluateLocalTarget(tab.url);
    if (target.kind === "deny") {
      return this.blocked(target.reason);
    }
    try {
      const snapshot = await withRetry(
        () => this.options.driver.snapshot(tabId),
        this.stopController,
        this.retryOptions,
      );
      return { kind: "ok", value: snapshot };
    } catch (error) {
      return this.retryBlocked(error);
    }
  }

  async fillField(request: FormFillRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId);
    if (gate !== null) {
      return gate;
    }
    try {
      await this.options.driver.fillField(request);
      return { kind: "ok" };
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
    }
  }

  async uploadFile(request: FileUploadRequest): Promise<BrowserOutcome> {
    const gate = await this.inputGate(request.tabId);
    if (gate !== null) {
      return gate;
    }
    try {
      await this.options.driver.uploadFile(request);
      return { kind: "ok" };
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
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
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    try {
      await this.options.driver.cancelDownload(downloadId);
      return { kind: "ok" };
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
    }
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

  private async inputGate(tabId: string): Promise<BrowserOutcome | null> {
    if (!this.inputEnabled) {
      return this.blocked("input_disabled");
    }
    const reason = this.runningBlock();
    if (reason !== null) {
      return this.blocked(reason);
    }
    let tab: TabInfo | null;
    try {
      tab = await this.findTab(tabId);
    } catch (error) {
      return this.blocked("operation_failed", errorMessage(error));
    }
    if (tab === null) {
      return this.blocked("tab_not_found");
    }
    const target = evaluateLocalTarget(tab.url);
    if (target.kind === "deny") {
      return this.blocked(target.reason);
    }
    return null;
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
