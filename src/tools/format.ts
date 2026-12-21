import type { DomNode, TabInfo } from "../browser/types";
import type { ListWindowsData, ObservationData, UiElement } from "../ipc/protocol";
import { errorMessage } from "../runtime/errors";
import type { BrowserObserveResult } from "../runtime/skydive";

export function formatWindowLine(window: ListWindowsData["windows"][number]): string {
  return `${window.target_id} pid=${window.pid} "${window.title}" ${window.bounds.width}x${window.bounds.height}@${window.bounds.x},${window.bounds.y} scale=${window.scale_percent}%`;
}

export function formatElementLine(element: UiElement): string {
  const flags = [element.actionable ? "actionable" : "static"];
  if (!element.enabled) {
    flags.push("disabled");
  }
  const value =
    element.value === undefined || element.value.length === 0 ? "" : ` value="${element.value}"`;
  return `${element.element_id} [${element.role}] "${element.name}"${value} ${element.bounds.width}x${element.bounds.height}@${element.bounds.x},${element.bounds.y} ${flags.join(" ")}`;
}

export function formatWindows(data: ListWindowsData): string {
  if (data.windows.length === 0) {
    return "No visible top-level windows were found.";
  }
  return data.windows.map(formatWindowLine).join("\n");
}

export function formatObservation(observation: ObservationData): string {
  const uiaError = observation.uia_error === undefined ? "" : ` uia_error=${observation.uia_error}`;
  const header = `Window "${observation.window.title}" (${observation.target_id}) observation_id=${observation.observation_id} uia_source=${observation.uia_source}${uiaError} elements=${observation.elements.length}`;
  if (observation.elements.length === 0) {
    return `${header}\nNo UI elements were observed.`;
  }
  return `${header}\n${observation.elements.map(formatElementLine).join("\n")}`;
}

export function toolFailure(tool: string, error: unknown): ToolTextResult {
  const message = errorMessage(error);
  return {
    content: [{ type: "text", text: `${tool} failed: ${message}` }],
    details: { ok: false, tool, error: message },
    isError: true,
  };
}

export interface ToolTextResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError?: boolean;
}

export function formatTabLine(tab: TabInfo): string {
  return `${tab.tabId} url="${tab.url}" title="${tab.title}" openedByTask=${tab.openedByTask}`;
}

export function formatTabs(tabs: readonly TabInfo[]): string {
  if (tabs.length === 0) {
    return "No browser tabs are open.";
  }
  return tabs.map(formatTabLine).join("\n");
}

const INTERACTIVE_TAGS: ReadonlySet<string> = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "option",
  "label",
]);

export function formatDomNodes(dom: DomNode, depth = 0, lines: string[] = []): string[] {
  if (lines.length >= 200) {
    return lines;
  }
  const attributes = dom.attributes;
  const interactive = INTERACTIVE_TAGS.has(dom.tagName) || attributes.role !== undefined;
  if (dom.tagName !== "#text" && interactive) {
    const parts = [`${dom.nodeId} <${dom.tagName}>`];
    for (const key of ["id", "name", "type", "role", "aria-label", "placeholder", "href"]) {
      const value = attributes[key];
      if (value !== undefined && value.length > 0) {
        parts.push(`${key}="${value}"`);
      }
    }
    const text = dom.children
      .filter((child) => child.tagName === "#text" && child.text !== undefined)
      .map((child) => child.text)
      .join(" ");
    if (text.length > 0) {
      parts.push(`text="${text.slice(0, 80)}"`);
    }
    lines.push(`${"  ".repeat(depth)}${parts.join(" ")}`);
  }
  for (const child of dom.children) {
    formatDomNodes(child, depth + 1, lines);
  }
  return lines;
}

export function formatBrowserObserve(result: BrowserObserveResult): string {
  switch (result.kind) {
    case "snapshot": {
      const header = `Page "${result.snapshot.title}" (${result.snapshot.url}) tab=${result.tab.tabId} scene_revision=${result.snapshot.sceneRevision}`;
      const lines = formatDomNodes(result.snapshot.dom);
      return lines.length === 0
        ? `${header}\nNo interactive DOM nodes were found.`
        : `${header}\n${lines.join("\n")}`;
    }
    case "list_fields":
      if (result.fields.length === 0) {
        return "No form fields were found.";
      }
      return result.fields
        .map((field) => {
          const value = field.value === undefined ? "" : ` value="${field.value}"`;
          const options =
            field.options === undefined ? "" : ` options=${JSON.stringify(field.options)}`;
          return `${field.fieldId} [${field.type}] "${field.label}" required=${field.required}${value}${options}`;
        })
        .join("\n");
    case "list_downloads":
      if (result.downloads.length === 0) {
        return "No downloads were recorded.";
      }
      return result.downloads
        .map((download) => {
          const path = download.filePath === undefined ? "" : ` path="${download.filePath}"`;
          return `${download.downloadId} ${download.state} url="${download.url}" filename="${download.suggestedFilename}"${path}`;
        })
        .join("\n");
  }
}
