import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { BrowserContext, Download, Page } from "playwright-core";
import { chromium } from "playwright-core";
import { parseAriaSnapshot } from "./aria";
import type { BrowserDriver } from "./session";
import type {
  BrowserProfile,
  DomNode,
  DownloadRecord,
  ElementClickRequest,
  FileUploadRequest,
  FormCheckRequest,
  FormField,
  FormFillRequest,
  FormSelectRequest,
  PageSnapshot,
  TabInfo,
} from "./types";
import { StaleElementError } from "./types";

export interface PlaywrightDriverOptions {
  readonly headless?: boolean;
  readonly executablePath?: string;
}

interface DownloadEntry {
  readonly download: Download;
  record: DownloadRecord;
}

const FIELD_SELECTOR = "input, textarea, select";

function escapeAttribute(value: string): string {
  return value.replaceAll('"', '\\"');
}

function fieldSelector(fieldId: string): string {
  return `[data-skydive-field-id="${escapeAttribute(fieldId)}"]`;
}

function nodeSelector(nodeId: string): string {
  return `[data-skydive-node-id="${escapeAttribute(nodeId)}"]`;
}

export class PlaywrightBrowserDriver implements BrowserDriver {
  private context: BrowserContext | null = null;
  private navigationGuard: ((url: string) => boolean) | null = null;
  private routeInstalled = false;
  private readonly pageIds = new Map<Page, string>();
  private readonly pagesById = new Map<string, Page>();
  private readonly openedByTask = new Set<string>();
  private readonly attachedPages = new WeakSet<Page>();
  private readonly sceneRevisions = new Map<string, number>();
  private readonly downloads = new Map<string, DownloadEntry>();
  private readonly options: PlaywrightDriverOptions;
  private downloadsDirectory: string | null = null;
  private tabCounter = 0;
  private downloadCounter = 0;

  constructor(options: PlaywrightDriverOptions = {}) {
    this.options = options;
  }

  async launch(profile: BrowserProfile): Promise<void> {
    if (this.context !== null) {
      return;
    }
    const launchOptions = {
      headless: this.options.headless ?? true,
      ...(this.options.executablePath === undefined
        ? {}
        : { executablePath: this.options.executablePath }),
    };
    const context = await chromium.launchPersistentContext(profile.directory, launchOptions);
    this.context = context;
    this.downloadsDirectory = join(profile.directory, "downloads");
    try {
      context.on("page", (page) => {
        this.attachPage(page);
      });
      for (const page of context.pages()) {
        this.attachPage(page);
      }
      await this.installRoute();
    } catch (error) {
      this.context = null;
      this.downloadsDirectory = null;
      this.routeInstalled = false;
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = null;
    this.downloadsDirectory = null;
    this.routeInstalled = false;
    this.pageIds.clear();
    this.pagesById.clear();
    this.openedByTask.clear();
    this.sceneRevisions.clear();
    this.downloads.clear();
    if (context !== null) {
      await context.close();
    }
  }

  async setNavigationGuard(guard: (url: string) => boolean): Promise<void> {
    this.navigationGuard = guard;
    await this.installRoute();
  }

  async listTabs(): Promise<TabInfo[]> {
    const context = this.requireContext();
    const tabs: TabInfo[] = [];
    for (const page of context.pages()) {
      const tabId = this.assignTabId(page);
      tabs.push({
        tabId,
        url: page.url(),
        title: await page.title(),
        openedByTask: this.openedByTask.has(tabId),
      });
    }
    return tabs;
  }

  async openTab(url: string, options: { readonly openedByTask: boolean }): Promise<TabInfo> {
    const context = this.requireContext();
    const page = await context.newPage();
    this.attachPage(page);
    const tabId = this.assignTabId(page);
    if (options.openedByTask) {
      this.openedByTask.add(tabId);
    }
    try {
      await page.goto(url, { waitUntil: "load" });
    } catch (error) {
      await page.close().catch(() => undefined);
      this.pageIds.delete(page);
      this.pagesById.delete(tabId);
      this.openedByTask.delete(tabId);
      this.sceneRevisions.delete(tabId);
      throw error;
    }
    return {
      tabId,
      url: page.url(),
      title: await page.title(),
      openedByTask: options.openedByTask,
    };
  }

  async closeTab(tabId: string): Promise<void> {
    const page = this.pagesById.get(tabId);
    if (page === undefined) {
      return;
    }
    await page.close();
    this.pageIds.delete(page);
    this.pagesById.delete(tabId);
    this.openedByTask.delete(tabId);
    this.sceneRevisions.delete(tabId);
  }

  async snapshot(tabId: string): Promise<PageSnapshot> {
    const page = this.requirePage(tabId);
    const title = await page.title();
    const aria = await page.locator("body").ariaSnapshot();
    const captured = await page.evaluate((): { dom: DomNode; sceneRevision: number } => {
      const sceneKey = "__skydiveSceneState";
      const windowRecord = window as unknown as Record<string, { revision: number } | undefined>;
      let state = windowRecord[sceneKey];
      if (state === undefined) {
        const created = { revision: 0 };
        windowRecord[sceneKey] = created;
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            if (record.type === "attributes") {
              const name = record.attributeName;
              if (name === "data-skydive-node-id" || name === "data-skydive-field-id") {
                continue;
              }
            }
            created.revision += 1;
            break;
          }
        });
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
        state = created;
      }
      let counter = 0;
      const serialize = (node: Node): DomNode | null => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const element = node as Element;
          const attributes: Record<string, string> = {};
          for (const attribute of Array.from(element.attributes)) {
            if (attribute.name !== "data-skydive-node-id") {
              attributes[attribute.name] = attribute.value;
            }
          }
          const children: DomNode[] = [];
          for (const child of Array.from(element.childNodes)) {
            const serialized = serialize(child);
            if (serialized !== null) {
              children.push(serialized);
            }
          }
          counter += 1;
          const nodeId = `dom-${counter}`;
          element.setAttribute("data-skydive-node-id", nodeId);
          return {
            nodeId,
            tagName: element.tagName.toLowerCase(),
            attributes,
            children,
          };
        }
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent?.trim() ?? "";
          if (text.length === 0) {
            return null;
          }
          counter += 1;
          return {
            nodeId: `dom-${counter}`,
            tagName: "#text",
            attributes: {},
            text,
            children: [],
          };
        }
        return null;
      };
      const root = serialize(document.documentElement);
      return {
        dom: root ?? { nodeId: "dom-0", tagName: "html", attributes: {}, children: [] },
        sceneRevision: state?.revision ?? 0,
      };
    });
    const sceneRevision = captured.sceneRevision;
    this.sceneRevisions.set(tabId, sceneRevision);
    return {
      tabId,
      url: page.url(),
      title,
      sceneRevision,
      dom: captured.dom,
      accessibility: parseAriaSnapshot(aria),
    };
  }

  async listFields(tabId: string): Promise<FormField[]> {
    const page = this.requirePage(tabId);
    return page.evaluate((selector): FormField[] => {
      const elements = Array.from(document.querySelectorAll(selector));
      return elements.map((element, index) => {
        const fieldId = `skydive-field-${index + 1}`;
        element.setAttribute("data-skydive-field-id", fieldId);
        const tag = element.tagName.toLowerCase();
        const inputType =
          tag === "input" ? (element.getAttribute("type") ?? "text").toLowerCase() : tag;
        const type: FormField["type"] =
          inputType === "email" ||
          inputType === "password" ||
          inputType === "checkbox" ||
          inputType === "file" ||
          inputType === "textarea" ||
          inputType === "select"
            ? inputType
            : "text";
        const label =
          element.getAttribute("aria-label") ??
          element.getAttribute("placeholder") ??
          element.getAttribute("name") ??
          "";
        const value = "value" in element && typeof element.value === "string" ? element.value : "";
        const field: FormField = {
          fieldId,
          label,
          type,
          required: element.hasAttribute("required"),
          ...(value.length === 0 ? {} : { value }),
          ...(tag === "select"
            ? {
                options: Array.from(element.querySelectorAll("option")).map(
                  (option) => option.getAttribute("value") ?? option.textContent ?? "",
                ),
              }
            : {}),
        };
        return field;
      });
    }, FIELD_SELECTOR);
  }

  async fillField(request: FormFillRequest): Promise<void> {
    const page = this.requirePage(request.tabId);
    await this.assertSceneRevision(request.tabId, request.sceneRevision);
    await page.locator(fieldSelector(request.fieldId)).fill(request.value);
  }

  async uploadFile(request: FileUploadRequest): Promise<void> {
    const page = this.requirePage(request.tabId);
    await this.assertSceneRevision(request.tabId, request.sceneRevision);
    await page.locator(fieldSelector(request.fieldId)).setInputFiles(request.filePath);
  }

  async setChecked(request: FormCheckRequest): Promise<void> {
    const page = this.requirePage(request.tabId);
    await this.assertSceneRevision(request.tabId, request.sceneRevision);
    await page.locator(fieldSelector(request.fieldId)).setChecked(request.checked);
  }

  async selectOption(request: FormSelectRequest): Promise<void> {
    const page = this.requirePage(request.tabId);
    await this.assertSceneRevision(request.tabId, request.sceneRevision);
    await page.locator(fieldSelector(request.fieldId)).selectOption(request.value);
  }

  async clickElement(request: ElementClickRequest): Promise<void> {
    const page = this.requirePage(request.tabId);
    await this.assertSceneRevision(request.tabId, request.sceneRevision);
    const locator = page.locator(nodeSelector(request.nodeId));
    if ((await locator.count()) === 0) {
      throw new StaleElementError(`node ${request.nodeId} was not found in the current DOM`);
    }
    await locator.click({
      button: request.button ?? "left",
      clickCount: request.count ?? 1,
    });
  }

  async navigate(tabId: string, url: string): Promise<void> {
    const page = this.requirePage(tabId);
    await page.goto(url, { waitUntil: "load" });
  }

  async activateTab(tabId: string): Promise<void> {
    const page = this.requirePage(tabId);
    await page.bringToFront();
  }

  async listDownloads(): Promise<DownloadRecord[]> {
    return [...this.downloads.values()].map((entry) => entry.record);
  }

  async cancelDownload(downloadId: string): Promise<void> {
    const entry = this.downloads.get(downloadId);
    if (entry === undefined) {
      return;
    }
    await entry.download.cancel();
    entry.record = { ...entry.record, state: "cancelled" };
  }

  private async assertSceneRevision(tabId: string, expected: number | undefined): Promise<void> {
    if (expected === undefined) {
      return;
    }
    const page = this.requirePage(tabId);
    const current = await page.evaluate((): number => {
      const state = (window as unknown as Record<string, { revision: number } | undefined>)
        .__skydiveSceneState;
      return state?.revision ?? 0;
    });
    if (current !== expected) {
      throw new StaleElementError(
        `scene revision ${expected} is stale (current revision ${current})`,
      );
    }
  }

  private requireContext(): BrowserContext {
    if (this.context === null) {
      throw new Error("browser context is not launched");
    }
    return this.context;
  }

  private requirePage(tabId: string): Page {
    const page = this.pagesById.get(tabId);
    if (page === undefined) {
      throw new Error(`tab ${tabId} was not found`);
    }
    return page;
  }

  private assignTabId(page: Page): string {
    const existing = this.pageIds.get(page);
    if (existing !== undefined) {
      return existing;
    }
    this.tabCounter += 1;
    const tabId = `tab-${this.tabCounter}`;
    this.pageIds.set(page, tabId);
    this.pagesById.set(tabId, page);
    return tabId;
  }

  private attachPage(page: Page): void {
    if (this.attachedPages.has(page)) {
      return;
    }
    this.attachedPages.add(page);
    page.on("download", (download) => {
      this.recordDownload(download);
    });
  }

  private recordDownload(download: Download): void {
    this.downloadCounter += 1;
    const downloadId = `download-${this.downloadCounter}`;
    const record: DownloadRecord = {
      downloadId,
      url: download.url(),
      suggestedFilename: download.suggestedFilename(),
      state: "started",
    };
    const entry: DownloadEntry = { download, record };
    this.downloads.set(downloadId, entry);
    const directory = this.downloadsDirectory;
    if (directory === null) {
      entry.record = { ...entry.record, state: "failed" };
      return;
    }
    const downloadDirectory = join(directory, downloadId);
    const fileName = basename(download.suggestedFilename()) || downloadId;
    const targetPath = join(downloadDirectory, fileName);
    mkdirSync(downloadDirectory, { recursive: true });
    download.saveAs(targetPath).then(
      () => {
        if (entry.record.state === "started") {
          entry.record = { ...entry.record, state: "completed", filePath: targetPath };
        }
      },
      () => {
        if (entry.record.state === "started") {
          entry.record = { ...entry.record, state: "failed" };
        }
      },
    );
  }

  private async installRoute(): Promise<void> {
    if (this.context === null || this.routeInstalled) {
      return;
    }
    this.routeInstalled = true;
    await this.context.route("**/*", (route) => {
      const guard = this.navigationGuard;
      if (guard !== null && !guard(route.request().url())) {
        return route.abort();
      }
      return route.continue();
    });
  }
}
