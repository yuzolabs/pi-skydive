import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlaywrightBrowserDriver } from "../src/browser/playwright-driver";
import { BrowserSession } from "../src/browser/session";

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
    if (path === "/form") {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(
        '<!doctype html><html><head><title>form</title></head><body><h1>Form</h1><label for="name">Name</label><input id="name" name="name" aria-label="Name" required><input type="file" name="file" aria-label="File"></body></html>',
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
  try {
    const first = new BrowserSession({
      driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
      profileBaseDir,
      profileId: "verify",
      inputEnabled: true,
    });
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
    });
    if (upload.kind !== "ok") {
      console.error("upload failed", upload);
      await second.stop();
      return 1;
    }
    console.log("form fill and file upload: ok");
    await second.stop();

    const guardSession = new BrowserSession({
      driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
      profileBaseDir,
      profileId: "guard",
    });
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
    await guardSession.stop();
    console.log("external target guard: blocked");

    const durations: number[] = [];
    for (let index = 0; index < SAMPLES; index += 1) {
      const session = new BrowserSession({
        driver: new PlaywrightBrowserDriver({ headless: true, executablePath }),
        profileBaseDir,
        profileId: `launch-${index}`,
      });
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
    server.close();
    rmSync(tempRoot, { recursive: true, force: true });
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
