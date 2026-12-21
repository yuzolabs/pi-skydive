import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StopController } from "../operation/stop";
import { type BrowserDriver, BrowserSession, type BrowserSessionOptions } from "./session";
import {
  type BrowserAuthorizationRequest,
  type BrowserAuthorizer,
  type BrowserProfile,
  type DownloadRecord,
  type ElementClickRequest,
  type FileUploadRequest,
  type FormCheckRequest,
  type FormField,
  type FormFillRequest,
  type FormSelectRequest,
  type PageSnapshot,
  StaleElementError,
  type TabInfo,
} from "./types";

function makeTab(overrides: Partial<TabInfo> & { tabId: string }): TabInfo {
  return {
    tabId: overrides.tabId,
    url: overrides.url ?? "http://localhost:3000/",
    title: overrides.title ?? "Local test",
    openedByTask: overrides.openedByTask ?? true,
    ...(overrides.openerTabId === undefined ? {} : { openerTabId: overrides.openerTabId }),
  };
}

function makeSnapshot(tabId: string): PageSnapshot {
  return {
    tabId,
    url: "http://localhost:3000/",
    title: "Local test",
    sceneRevision: 1,
    dom: { nodeId: "root", tagName: "body", attributes: {}, children: [] },
    accessibility: { nodeId: "a11y-root", role: "WebArea", name: "Local test", children: [] },
  };
}

class FakeDriver implements BrowserDriver {
  readonly calls: string[] = [];
  readonly launchedProfiles: BrowserProfile[] = [];
  readonly filled: FormFillRequest[] = [];
  readonly uploaded: FileUploadRequest[] = [];
  readonly cancelledDownloads: string[] = [];
  readonly navigated: Array<{ tabId: string; url: string }> = [];
  readonly activated: string[] = [];
  readonly clicked: ElementClickRequest[] = [];
  readonly checked: FormCheckRequest[] = [];
  readonly selected: FormSelectRequest[] = [];
  tabs: TabInfo[] = [];
  downloads: DownloadRecord[] = [];
  closed = false;
  launchError: Error | null = null;
  openTabError: Error | null = null;
  openTabFailuresRemaining = 0;
  openTabRedirectUrl: string | null = null;
  navigateError: Error | null = null;
  clickError: Error | null = null;
  listTabsDelayMs = 0;
  guard: ((url: string) => boolean) | null = null;
  fields: FormField[] = [];

  async launch(profile: BrowserProfile): Promise<void> {
    this.calls.push("launch");
    this.launchedProfiles.push(profile);
    if (this.launchError !== null) {
      throw this.launchError;
    }
  }

  async close(): Promise<void> {
    this.calls.push("close");
    this.closed = true;
  }

  async listTabs(): Promise<TabInfo[]> {
    this.calls.push("listTabs");
    if (this.listTabsDelayMs > 0) {
      await new Promise((resolveDelay) => {
        setTimeout(resolveDelay, this.listTabsDelayMs);
      });
    }
    return this.tabs;
  }

  async setNavigationGuard(guard: (url: string) => boolean): Promise<void> {
    this.calls.push("setNavigationGuard");
    this.guard = guard;
  }

  async listFields(tabId: string): Promise<FormField[]> {
    this.calls.push(`listFields:${tabId}`);
    return this.fields;
  }

  async openTab(url: string, options: { readonly openedByTask: boolean }): Promise<TabInfo> {
    this.calls.push(`openTab:${url}:${options.openedByTask}`);
    if (this.openTabFailuresRemaining > 0) {
      this.openTabFailuresRemaining -= 1;
      throw this.openTabError ?? new Error("openTab failed");
    }
    if (this.openTabRedirectUrl !== null) {
      const redirected = makeTab({
        tabId: `tab-${this.tabs.length + 1}`,
        url: this.openTabRedirectUrl,
        openedByTask: options.openedByTask,
      });
      this.tabs.push(redirected);
      return redirected;
    }
    const tab = makeTab({
      tabId: `tab-${this.tabs.length + 1}`,
      url,
      openedByTask: options.openedByTask,
    });
    this.tabs.push(tab);
    return tab;
  }

  async closeTab(tabId: string): Promise<void> {
    this.calls.push(`closeTab:${tabId}`);
    this.tabs = this.tabs.filter((tab) => tab.tabId !== tabId);
  }

  async snapshot(tabId: string): Promise<PageSnapshot> {
    this.calls.push(`snapshot:${tabId}`);
    return makeSnapshot(tabId);
  }

  async navigate(tabId: string, url: string): Promise<void> {
    this.calls.push(`navigate:${tabId}:${url}`);
    if (this.navigateError !== null) {
      throw this.navigateError;
    }
    this.navigated.push({ tabId, url });
    this.tabs = this.tabs.map((tab) => (tab.tabId === tabId ? { ...tab, url } : tab));
  }

  async activateTab(tabId: string): Promise<void> {
    this.calls.push(`activateTab:${tabId}`);
    this.activated.push(tabId);
  }

  async clickElement(request: ElementClickRequest): Promise<void> {
    this.calls.push(`clickElement:${request.tabId}:${request.nodeId}`);
    if (this.clickError !== null) {
      throw this.clickError;
    }
    this.clicked.push(request);
  }

  async setChecked(request: FormCheckRequest): Promise<void> {
    this.calls.push(`setChecked:${request.tabId}:${request.fieldId}`);
    this.checked.push(request);
  }

  async selectOption(request: FormSelectRequest): Promise<void> {
    this.calls.push(`selectOption:${request.tabId}:${request.fieldId}`);
    this.selected.push(request);
  }

  async fillField(request: FormFillRequest): Promise<void> {
    this.calls.push("fillField");
    this.filled.push(request);
  }

  async uploadFile(request: FileUploadRequest): Promise<void> {
    this.calls.push("uploadFile");
    this.uploaded.push(request);
  }

  async listDownloads(): Promise<DownloadRecord[]> {
    this.calls.push("listDownloads");
    return this.downloads;
  }

  async cancelDownload(downloadId: string): Promise<void> {
    this.calls.push(`cancelDownload:${downloadId}`);
    this.cancelledDownloads.push(downloadId);
  }
}

const baseDir = join(tmpdir(), "skydive-browser-session");

function createSession(
  driver: FakeDriver,
  options: Partial<BrowserSessionOptions> = {},
): BrowserSession {
  return new BrowserSession({
    driver,
    profileBaseDir: options.profileBaseDir ?? baseDir,
    profileId: options.profileId ?? "default",
    ...(options.inputEnabled === undefined ? {} : { inputEnabled: options.inputEnabled }),
    ...(options.retry === undefined ? {} : { retry: options.retry }),
    ...(options.sharedBrowserRoots === undefined
      ? {}
      : { sharedBrowserRoots: options.sharedBrowserRoots }),
    ...(options.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: options.stopTimeoutMs }),
    ...(options.authorizer === undefined ? {} : { authorizer: options.authorizer }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
  });
}

describe("BrowserSession", () => {
  test("starts with a dedicated profile and is idempotent", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver);
    expect(await session.start()).toEqual({ kind: "ok" });
    expect(session.currentState).toBe("running");
    expect(session.currentProfile?.directory).toBe(resolve(baseDir, "default"));
    expect(await session.start()).toEqual({ kind: "ok" });
    expect(driver.launchedProfiles).toHaveLength(1);
  });

  test("refuses to launch inside a shared browser profile root", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver, { sharedBrowserRoots: [baseDir] });
    expect(await session.start()).toEqual({
      kind: "blocked",
      reason: "shared_browser_profile_forbidden",
    });
    expect(driver.launchedProfiles).toHaveLength(0);
    expect(session.currentState).toBe("idle");
  });

  test("reports a launch failure and stays idle", async () => {
    const driver = new FakeDriver();
    driver.launchError = new Error("no browser");
    const session = createSession(driver);
    expect(await session.start()).toEqual({
      kind: "blocked",
      reason: "operation_failed",
      message: "no browser",
    });
    expect(session.currentState).toBe("idle");
    expect(session.currentProfile).toBeNull();
  });

  test("rejects external targets before calling the driver", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    expect(await session.openLocalTab("https://example.com/")).toEqual({
      kind: "blocked",
      reason: "external_target_not_allowed",
    });
    expect(driver.calls.filter((call) => call.startsWith("openTab"))).toHaveLength(0);
  });

  test("opens a local tab and returns a DOM and accessibility snapshot", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    const opened = await session.openLocalTab("http://localhost:3000/form");
    expect(opened.kind).toBe("ok");
    if (opened.kind !== "ok") {
      return;
    }
    const snapshot = await session.snapshot(opened.value.tabId);
    expect(snapshot.kind).toBe("ok");
    if (snapshot.kind !== "ok") {
      return;
    }
    expect(snapshot.value.dom.tagName).toBe("body");
    expect(snapshot.value.accessibility.role).toBe("WebArea");
  });

  test("keeps read-only snapshot and field listing available while interrupted", async () => {
    const driver = new FakeDriver();
    const stop = new StopController();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, { inputEnabled: true, stop });
    await session.start();
    stop.interrupt("speech_started");
    expect((await session.snapshot("tab-1")).kind).toBe("ok");
    expect((await session.listFields("tab-1")).kind).toBe("ok");
    expect(await session.navigate("tab-1", "http://localhost:3000/next")).toEqual({
      kind: "blocked",
      reason: "stopped",
    });
  });

  test("rejects snapshotting a non-local tab", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "external", url: "https://example.com/" })];
    const session = createSession(driver);
    await session.start();
    expect(await session.snapshot("external")).toEqual({
      kind: "blocked",
      reason: "external_target_not_allowed",
    });
    expect(driver.calls).not.toContain("snapshot:external");
  });

  test("disables form and file input until approval integration", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver);
    await session.start();
    expect(session.inputAllowed).toBe(false);
    expect(
      await session.fillField({ tabId: "tab-1", fieldId: "name", value: "x", sceneRevision: 1 }),
    ).toEqual({
      kind: "blocked",
      reason: "input_disabled",
    });
    expect(
      await session.uploadFile({
        tabId: "tab-1",
        fieldId: "file",
        filePath: "C:\\temp\\a.txt",
        sceneRevision: 1,
      }),
    ).toEqual({ kind: "blocked", reason: "input_disabled" });
    expect(driver.filled).toHaveLength(0);
    expect(driver.uploaded).toHaveLength(0);
  });

  test("performs form and file operations on a local tab when input is enabled", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    expect(
      await session.fillField({ tabId: "tab-1", fieldId: "name", value: "x", sceneRevision: 1 }),
    ).toEqual({
      kind: "ok",
    });
    expect(
      await session.uploadFile({
        tabId: "tab-1",
        fieldId: "file",
        filePath: "C:\\temp\\a.txt",
        sceneRevision: 1,
      }),
    ).toEqual({ kind: "ok" });
    expect(driver.filled).toEqual([
      { tabId: "tab-1", fieldId: "name", value: "x", sceneRevision: 1 },
    ]);
    expect(driver.uploaded).toEqual([
      { tabId: "tab-1", fieldId: "file", filePath: "C:\\temp\\a.txt", sceneRevision: 1 },
    ]);
  });

  test("lists and cancels downloads through the driver", async () => {
    const driver = new FakeDriver();
    driver.downloads = [
      {
        downloadId: "dl-1",
        url: "http://localhost:3000/file.txt",
        suggestedFilename: "file.txt",
        state: "started",
      },
    ];
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    const listed = await session.listDownloads();
    expect(listed.kind).toBe("ok");
    if (listed.kind === "ok") {
      expect(listed.value).toHaveLength(1);
    }
    expect(await session.cancelDownload("dl-1")).toEqual({ kind: "ok" });
    expect(driver.cancelledDownloads).toEqual(["dl-1"]);
  });

  test("stop closes the driver and blocks further operations", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    await session.stop();
    expect(driver.closed).toBe(true);
    expect(session.currentState).toBe("stopped");
    expect(await session.openLocalTab("http://localhost:3000/")).toEqual({
      kind: "blocked",
      reason: "stopped",
    });
  });

  test("stop aborts a pending retry wait", async () => {
    const driver = new FakeDriver();
    driver.openTabError = new Error("transient");
    driver.openTabFailuresRemaining = 5;
    const session = createSession(driver, {
      inputEnabled: true,
      retry: { attempts: 5, delayMs: 60_000 },
    });
    await session.start();
    const startedAt = performance.now();
    const pending = session.openLocalTab("http://localhost:3000/");
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 10);
    });
    await session.stop();
    const result = await pending;
    expect(result).toEqual({ kind: "blocked", reason: "stopped" });
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(driver.calls.filter((call) => call.startsWith("openTab"))).toHaveLength(1);
  });

  test("retries a failing local tab open until it succeeds", async () => {
    const driver = new FakeDriver();
    driver.openTabError = new Error("transient");
    driver.openTabFailuresRemaining = 2;
    const session = createSession(driver, {
      inputEnabled: true,
      retry: { attempts: 5, delayMs: 1 },
    });
    await session.start();
    const result = await session.openLocalTab("http://localhost:3000/");
    expect(result.kind).toBe("ok");
    expect(driver.calls.filter((call) => call.startsWith("openTab"))).toHaveLength(3);
  });

  test("closes a tab that redirects to an external target", async () => {
    const driver = new FakeDriver();
    driver.openTabRedirectUrl = "https://example.com/";
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    expect(await session.openLocalTab("http://localhost:3000/redirect")).toEqual({
      kind: "blocked",
      reason: "external_target_not_allowed",
    });
    expect(driver.calls.some((call) => call.startsWith("closeTab:"))).toBe(true);
  });

  test("installs a local-only navigation guard", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver);
    await session.start();
    expect(driver.guard?.("http://localhost:3000/")).toBe(true);
    expect(driver.guard?.("https://example.com/")).toBe(false);
    expect(driver.guard?.("file://evil.example.com/share/page.html")).toBe(false);
  });

  test("lists form fields for a local tab and rejects an external tab", async () => {
    const driver = new FakeDriver();
    driver.tabs = [
      makeTab({ tabId: "local" }),
      makeTab({ tabId: "external", url: "https://example.com/" }),
    ];
    driver.fields = [{ fieldId: "skydive-field-1", label: "Name", type: "text", required: true }];
    const session = createSession(driver);
    await session.start();
    const listed = await session.listFields("local");
    expect(listed.kind).toBe("ok");
    if (listed.kind === "ok") {
      expect(listed.value).toHaveLength(1);
    }
    expect(await session.listFields("external")).toEqual({
      kind: "blocked",
      reason: "external_target_not_allowed",
    });
  });

  test("does not run input when stop fires during the tab lookup", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    driver.listTabsDelayMs = 50;
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    const pending = session.fillField({
      tabId: "tab-1",
      fieldId: "name",
      value: "x",
      sceneRevision: 1,
    });
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 10);
    });
    await session.stop();
    expect(await pending).toEqual({ kind: "blocked", reason: "stopped" });
    expect(driver.filled).toHaveLength(0);
  });
});

describe("BrowserSession navigation and authorization", () => {
  test("navigates a local tab and rejects external navigation without approval", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    expect(await session.navigate("tab-1", "http://localhost:3000/next")).toEqual({ kind: "ok" });
    expect(driver.navigated).toEqual([{ tabId: "tab-1", url: "http://localhost:3000/next" }]);
    expect(await session.navigate("tab-1", "https://example.com/")).toEqual({
      kind: "blocked",
      reason: "external_target_not_allowed",
    });
    expect(driver.navigated).toHaveLength(1);
  });

  test("asks the authorizer before external navigation and reuses the approved origin", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const requests: BrowserAuthorizationRequest[] = [];
    const authorizer: BrowserAuthorizer = async (request) => {
      requests.push(request);
      return { kind: "allow" };
    };
    const session = createSession(driver, { inputEnabled: true, authorizer });
    await session.start();
    expect(await session.navigate("tab-1", "https://example.com/form")).toEqual({ kind: "ok" });
    expect(requests[0]).toMatchObject({
      action: "navigate",
      url: "https://example.com/form",
      external: true,
      important: true,
    });
    expect(driver.guard?.("https://example.com/other")).toBe(true);
    expect(driver.guard?.("https://other.example/")).toBe(false);
    expect(await session.navigate("tab-1", "https://example.com/again")).toEqual({ kind: "ok" });
    expect(requests).toHaveLength(1);
  });

  test("blocks external navigation when the authorizer declines", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async () => ({ kind: "blocked", reason: "user_declined" }),
    });
    await session.start();
    expect(await session.navigate("tab-1", "https://example.com/")).toEqual({
      kind: "blocked",
      reason: "authorization_denied",
      message: "user_declined",
    });
    expect(driver.navigated).toHaveLength(0);
    expect(driver.guard?.("https://example.com/")).toBe(false);
  });

  test("opens an external tab only after authorization", async () => {
    const driver = new FakeDriver();
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async () => ({ kind: "allow" }),
    });
    await session.start();
    const opened = await session.openTab("https://example.com/page");
    expect(opened.kind).toBe("ok");
    expect(
      driver.calls.some((call) => call.startsWith("openTab:https://example.com/page:true")),
    ).toBe(true);
  });

  test("closes and activates tabs through authorization checks", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" }), makeTab({ tabId: "tab-2" })];
    const requests: BrowserAuthorizationRequest[] = [];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async (request) => {
        requests.push(request);
        return request.action === "activate_tab"
          ? { kind: "blocked", reason: "denied" }
          : { kind: "allow" };
      },
    });
    await session.start();
    expect(await session.closeTab("tab-1")).toEqual({ kind: "ok" });
    expect(await session.activateTab("tab-2")).toEqual({
      kind: "blocked",
      reason: "authorization_denied",
      message: "denied",
    });
    expect(requests.map((request) => request.action)).toEqual(["close_tab", "activate_tab"]);
    expect(driver.activated).toHaveLength(0);
  });

  test("asks the authorizer for local navigation too", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const requests: BrowserAuthorizationRequest[] = [];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async (request) => {
        requests.push(request);
        return { kind: "allow" };
      },
    });
    await session.start();
    expect(await session.navigate("tab-1", "http://localhost:3000/next")).toEqual({ kind: "ok" });
    expect(requests[0]).toMatchObject({
      action: "navigate",
      url: "http://localhost:3000/next",
      external: false,
    });
  });

  test("rejects local file urls even when the authorizer allows navigation", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async () => ({ kind: "allow" }),
    });
    await session.start();
    expect(await session.navigate("tab-1", "file:///C:/secret.txt")).toEqual({
      kind: "blocked",
      reason: "unsupported_scheme",
    });
    expect(driver.navigated).toHaveLength(0);
  });
});

describe("BrowserSession element and form input", () => {
  test("clicks an observed DOM node after authorization and rejects stale references", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const requests: BrowserAuthorizationRequest[] = [];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async (request) => {
        requests.push(request);
        return { kind: "allow" };
      },
    });
    await session.start();
    expect(
      await session.clickElement({
        tabId: "tab-1",
        nodeId: "dom-2",
        sceneRevision: 3,
        important: true,
      }),
    ).toEqual({ kind: "ok" });
    expect(driver.clicked).toEqual([
      { tabId: "tab-1", nodeId: "dom-2", sceneRevision: 3, important: true },
    ]);
    expect(requests[0]).toMatchObject({ action: "click", important: true, external: false });
    driver.clickError = new StaleElementError("scene changed");
    expect(
      await session.clickElement({ tabId: "tab-1", nodeId: "dom-2", sceneRevision: 3 }),
    ).toEqual({ kind: "blocked", reason: "stale_element", message: "scene changed" });
  });

  test("blocks element and form actions while input is disabled", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver);
    await session.start();
    expect(
      await session.clickElement({ tabId: "tab-1", nodeId: "dom-1", sceneRevision: 1 }),
    ).toEqual({ kind: "blocked", reason: "input_disabled" });
    expect(
      await session.setChecked({
        tabId: "tab-1",
        fieldId: "f1",
        checked: true,
        sceneRevision: 1,
      }),
    ).toEqual({
      kind: "blocked",
      reason: "input_disabled",
    });
    expect(
      await session.selectOption({
        tabId: "tab-1",
        fieldId: "f1",
        value: "a",
        sceneRevision: 1,
      }),
    ).toEqual({
      kind: "blocked",
      reason: "input_disabled",
    });
  });

  test("sets checkbox and select values when authorized", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, { inputEnabled: true });
    await session.start();
    expect(
      await session.setChecked({
        tabId: "tab-1",
        fieldId: "f1",
        checked: true,
        sceneRevision: 2,
      }),
    ).toEqual({ kind: "ok" });
    expect(
      await session.selectOption({
        tabId: "tab-1",
        fieldId: "f2",
        value: "b",
        sceneRevision: 2,
      }),
    ).toEqual({
      kind: "ok",
    });
    expect(driver.checked).toEqual([
      { tabId: "tab-1", fieldId: "f1", checked: true, sceneRevision: 2 },
    ]);
    expect(driver.selected).toEqual([
      { tabId: "tab-1", fieldId: "f2", value: "b", sceneRevision: 2 },
    ]);
  });

  test("blocks form input when the authorizer declines", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async () => ({ kind: "blocked", reason: "user_declined" }),
    });
    await session.start();
    expect(
      await session.fillField({
        tabId: "tab-1",
        fieldId: "f1",
        value: "x",
        sceneRevision: 1,
      }),
    ).toEqual({
      kind: "blocked",
      reason: "authorization_denied",
      message: "user_declined",
    });
    expect(driver.filled).toHaveLength(0);
  });

  test("treats file upload as an important operation and includes the file path", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const requests: BrowserAuthorizationRequest[] = [];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async (request) => {
        requests.push(request);
        return { kind: "allow" };
      },
    });
    await session.start();
    expect(
      await session.uploadFile({
        tabId: "tab-1",
        fieldId: "file",
        filePath: "C:\\temp\\a.txt",
        sceneRevision: 1,
      }),
    ).toEqual({ kind: "ok" });
    expect(requests[0]).toMatchObject({
      action: "upload",
      important: true,
      detail: "C:\\temp\\a.txt",
    });
  });

  test("rechecks stop after authorization resolves", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    const session = createSession(driver, {
      inputEnabled: true,
      authorizer: async () => {
        await new Promise((resolveDelay) => {
          setTimeout(resolveDelay, 10);
        });
        return { kind: "allow" };
      },
    });
    await session.start();
    const pending = session.setChecked({
      tabId: "tab-1",
      fieldId: "f1",
      checked: true,
      sceneRevision: 1,
    });
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 1);
    });
    await session.stop();
    expect(await pending).toEqual({ kind: "blocked", reason: "stopped" });
    expect(driver.checked).toHaveLength(0);
  });

  test("stop aborts a pending navigation retry", async () => {
    const driver = new FakeDriver();
    driver.tabs = [makeTab({ tabId: "tab-1" })];
    driver.navigateError = new Error("transient");
    const session = createSession(driver, {
      inputEnabled: true,
      retry: { attempts: 5, delayMs: 60_000 },
    });
    await session.start();
    const pending = session.navigate("tab-1", "http://localhost:3000/next");
    await new Promise((resolveDelay) => {
      setTimeout(resolveDelay, 10);
    });
    await session.stop();
    expect(await pending).toEqual({ kind: "blocked", reason: "stopped" });
  });
});
