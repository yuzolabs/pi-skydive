import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaywrightBrowserDriver } from "../src/browser/playwright-driver";
import { BrowserSession } from "../src/browser/session";
import type { DomNode } from "../src/browser/types";

const LAUNCH_LIMIT_MS = 5000;
const SAMPLES = 10;

function findBrowserExecutable(): string | null {
  const override = process.env.SKYDIVE_BROWSER_EXECUTABLE;
  if (override !== undefined && override.length > 0 && existsSync(override)) {
    return override;
  }
  const candidates =
    process.platform === "win32"
      ? [
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
          "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findNodeByTag(node: DomNode, tagName: string): DomNode | null {
  if (node.tagName === tagName) {
    return node;
  }
  for (const child of node.children) {
    const found = findNodeByTag(child, tagName);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

async function startServer(): Promise<{ url: string; close: () => void }> {
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    if (path === "/login") {
      response.setHeader("Set-Cookie", "skydive_session=abc; Path=/; Max-Age=3600");
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(
        "<!doctype html><html><head><title>logged-in</title></head><body><h1>Logged in</h1></body></html>",
      );
      return;
    }
    if (path === "/whoami") {
      const cookie = request.headers.cookie ?? "";
      const logged = cookie.includes("skydive_session=abc");
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(
        `<!doctype html><html><head><title>${logged ? "logged-in" : "guest"}</title></head><body><h1>${logged ? "logged-in" : "guest"}</h1></body></html>`,
      );
      return;
    }
    if (path === "/redirect") {
      response.writeHead(302, { Location: "https://example.com/" });
      response.end();
      return;
    }
    if (path === "/download") {
      response.setHeader("Content-Disposition", 'attachment; filename="report.txt"');
      response.setHeader("Content-Type", "text/plain");
      response.end("skydive download");
      return;
    }
    if (path === "/form") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(
        '<!doctype html><html><head><title>form</title></head><body><h1>Form</h1><label for="name">Name</label><input id="name" name="name" aria-label="Name" required><input type="file" name="file" aria-label="File"><button id="mutate">Mutate</button><script>document.getElementById("mutate").addEventListener("click", () => { const p = document.createElement("p"); p.textContent = "mutated"; document.body.appendChild(p); });</script></body></html>',
      );
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(
      "<!doctype html><html><head><title>home</title></head><body><h1>Home</h1></body></html>",
    );
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server did not bind to a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.close();
    },
  };
}

async function main(): Promise<number> {
  const executablePath = findBrowserExecutable();
  if (executablePath === null) {
    console.error("no Chrome/Chromium executable found; set SKYDIVE_BROWSER_EXECUTABLE");
    return 1;
  }
  const server = await startServer();
  const tempRoot = mkdtempSync(join(tmpdir(), "skydive-browser-verify-"));
  const uploadPath = join(tempRoot, "upload.txt");
  writeFileSync(uploadPath, "upload");
  const profileBaseDir = join(tempRoot, "profiles");
  const activeSessions: BrowserSession[] = [];
  try {
    const first = new BrowserSession({
      driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
      profileBaseDir,
      profileId: "verify",
      inputEnabled: true,
    });
    activeSessions.push(first);
    const started = await first.start();
    if (started.kind !== "ok") {
      console.error("first start failed", started);
      return 1;
    }
    const login = await first.openLocalTab(`${server.url}/login`);
    if (login.kind !== "ok") {
      console.error("login navigation failed", login);
      await first.stop();
      return 1;
    }
    await first.stop();

    const second = new BrowserSession({
      driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
      profileBaseDir,
      profileId: "verify",
      inputEnabled: true,
    });
    activeSessions.push(second);
    const started2 = await second.start();
    if (started2.kind !== "ok") {
      console.error("second start failed", started2);
      return 1;
    }
    const whoami = await second.openLocalTab(`${server.url}/whoami`);
    if (whoami.kind !== "ok") {
      console.error("whoami navigation failed", whoami);
      await second.stop();
      return 1;
    }
    const who = await second.snapshot(whoami.value.tabId);
    if (who.kind !== "ok" || who.value.title !== "logged-in") {
      console.error("login state was not preserved across restart", who);
      await second.stop();
      return 1;
    }
    console.log("profile persistence: logged-in preserved across restart");

    const form = await second.openLocalTab(`${server.url}/form`);
    if (form.kind !== "ok") {
      console.error("form navigation failed", form);
      await second.stop();
      return 1;
    }
    const snapshot = await second.snapshot(form.value.tabId);
    if (snapshot.kind !== "ok") {
      console.error("snapshot failed", snapshot);
      await second.stop();
      return 1;
    }
    if (!JSON.stringify(snapshot.value.accessibility).includes("Form")) {
      console.error("accessibility snapshot is missing the heading");
      await second.stop();
      return 1;
    }
    console.log(
      `snapshot: dom=${snapshot.value.dom.tagName} a11y_role=${snapshot.value.accessibility.role}`,
    );
    const fields = await second.listFields(form.value.tabId);
    if (fields.kind !== "ok" || fields.value.length === 0) {
      console.error("no form fields were found", fields);
      await second.stop();
      return 1;
    }
    const textField = fields.value.find((field) => field.type === "text");
    const fileField = fields.value.find((field) => field.type === "file");
    if (textField === undefined || fileField === undefined) {
      console.error("expected text and file fields", fields);
      await second.stop();
      return 1;
    }
    const fill = await second.fillField({
      tabId: form.value.tabId,
      fieldId: textField.fieldId,
      value: "hello",
      sceneRevision: snapshot.value.sceneRevision,
    });
    if (fill.kind !== "ok") {
      console.error("fill failed", fill);
      await second.stop();
      return 1;
    }
    const upload = await second.uploadFile({
      tabId: form.value.tabId,
      fieldId: fileField.fieldId,
      filePath: uploadPath,
      sceneRevision: snapshot.value.sceneRevision,
    });
    if (upload.kind !== "ok") {
      console.error("upload failed", upload);
      await second.stop();
      return 1;
    }
    const refreshed = await second.snapshot(form.value.tabId);
    if (refreshed.kind !== "ok") {
      console.error("refreshed snapshot failed", refreshed);
      await second.stop();
      return 1;
    }
    const refill = await second.fillField({
      tabId: form.value.tabId,
      fieldId: textField.fieldId,
      value: "hello again",
      sceneRevision: refreshed.value.sceneRevision,
    });
    if (refill.kind !== "ok") {
      console.error("refill after snapshot failed", refill);
      await second.stop();
      return 1;
    }
    console.log("form fill and file upload: ok; snapshot refreshes field signatures");

    const freshForm = await second.openLocalTab(`${server.url}/form`);
    if (freshForm.kind !== "ok") {
      console.error("fresh form navigation failed", freshForm);
      await second.stop();
      return 1;
    }
    const freshFields = await second.listFields(freshForm.value.tabId);
    if (freshFields.kind !== "ok" || freshFields.value.length === 0) {
      console.error("listFields before snapshot failed", freshFields);
      await second.stop();
      return 1;
    }
    const freshSnapshot = await second.snapshot(freshForm.value.tabId);
    if (freshSnapshot.kind !== "ok") {
      console.error("snapshot after listFields failed", freshSnapshot);
      await second.stop();
      return 1;
    }
    const mutateButton = findNodeByTag(freshSnapshot.value.dom, "button");
    if (mutateButton === null) {
      console.error("mutate button was not found in the snapshot");
      await second.stop();
      return 1;
    }
    const clicked = await second.clickElement({
      tabId: freshForm.value.tabId,
      nodeId: mutateButton.nodeId,
      sceneRevision: freshSnapshot.value.sceneRevision,
    });
    if (clicked.kind !== "ok") {
      console.error("mutate button click failed", clicked);
      await second.stop();
      return 1;
    }
    const staleClick = await second.clickElement({
      tabId: freshForm.value.tabId,
      nodeId: mutateButton.nodeId,
      sceneRevision: freshSnapshot.value.sceneRevision,
    });
    if (staleClick.kind !== "blocked" || staleClick.reason !== "stale_element") {
      console.error("scene mutation was not detected after listFields first", staleClick);
      await second.stop();
      return 1;
    }
    console.log("scene observer installed when listFields runs first: ok");
    await second.stop();

    const guardSession = new BrowserSession({
      driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
      profileBaseDir,
      profileId: "guard",
      inputEnabled: true,
    });
    activeSessions.push(guardSession);
    const guardStart = await guardSession.start();
    if (guardStart.kind !== "ok") {
      console.error("guard session start failed", guardStart);
      return 1;
    }
    const external = await guardSession.openLocalTab("https://example.com/");
    if (external.kind !== "blocked" || external.reason !== "external_target_not_allowed") {
      console.error("external target was not blocked", external);
      await guardSession.stop();
      return 1;
    }
    console.log("external target guard: blocked");
    const tabsBefore = await guardSession.listTabs();
    const redirect = await guardSession.openLocalTab(`${server.url}/redirect`);
    if (redirect.kind !== "blocked") {
      console.error("external redirect was not blocked", redirect);
      await guardSession.stop();
      return 1;
    }
    const tabsAfter = await guardSession.listTabs();
    if (
      tabsBefore.kind !== "ok" ||
      tabsAfter.kind !== "ok" ||
      tabsAfter.value.length !== tabsBefore.value.length
    ) {
      console.error("a failed navigation leaked a tab", { tabsBefore, tabsAfter });
      await guardSession.stop();
      return 1;
    }
    console.log("external redirect guard: blocked without leaking a tab");
    await guardSession.stop();

    const downloadSession = new BrowserSession({
      driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
      profileBaseDir,
      profileId: "download",
      inputEnabled: true,
    });
    activeSessions.push(downloadSession);
    const downloadStart = await downloadSession.start();
    if (downloadStart.kind !== "ok") {
      console.error("download session start failed", downloadStart);
      return 1;
    }
    await downloadSession.openLocalTab(`${server.url}/download`);
    let downloadPath: string | undefined;
    const downloadDeadline = Date.now() + 5000;
    while (Date.now() < downloadDeadline) {
      const listed = await downloadSession.listDownloads();
      if (listed.kind === "ok") {
        downloadPath = listed.value.find((record) => record.state === "completed")?.filePath;
        if (downloadPath !== undefined) {
          break;
        }
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    await downloadSession.stop();
    if (downloadPath === undefined || !existsSync(downloadPath)) {
      console.error("downloaded file did not survive the session stop", downloadPath);
      return 1;
    }
    console.log("download persisted after stop");

    const durations: number[] = [];
    for (let index = 0; index < SAMPLES; index += 1) {
      const session = new BrowserSession({
        driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
        profileBaseDir,
        profileId: `launch-${index}`,
      });
      activeSessions.push(session);
      const startedAt = performance.now();
      const result = await session.start();
      durations.push(performance.now() - startedAt);
      if (result.kind !== "ok") {
        console.error("launch sample failed", result);
        return 1;
      }
      await session.stop();
    }
    const medianLaunch = median(durations);
    console.log(
      `browser launch median ${medianLaunch.toFixed(1)} ms (${SAMPLES} samples: ${durations.map((value) => value.toFixed(1)).join(", ")})`,
    );
    if (medianLaunch > LAUNCH_LIMIT_MS) {
      console.error(
        `browser launch median ${medianLaunch.toFixed(1)} ms exceeds the ${LAUNCH_LIMIT_MS} ms limit`,
      );
      return 1;
    }
    console.log("OK browser verification passed");
    return 0;
  } finally {
    for (const session of activeSessions) {
      await session.stop().catch(() => undefined);
    }
    server.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  },
);
