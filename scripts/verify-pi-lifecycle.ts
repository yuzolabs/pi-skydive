import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { repositoryRoot, resolveNativeBinary } from "../src/runtime/native-process";

const repoRoot = repositoryRoot();
const scriptPath = resolve(import.meta.filename);

function quoteArg(arg: string): string {
  return /^[A-Za-z0-9_./:@=+-]+$/.test(arg) ? arg : `"${arg.replaceAll('"', '\\"')}"`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function readPids(pidFile: string): number[] {
  if (!existsSync(pidFile)) {
    return [];
  }
  return readFileSync(pidFile, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => Number.parseInt(line, 10))
    .filter((value) => Number.isFinite(value));
}

async function waitForNewPid(
  pidFile: string,
  previousCount: number,
  label: string,
): Promise<number> {
  await waitFor(() => readPids(pidFile).length > previousCount, 5000, label);
  const pids = readPids(pidFile);
  const pid = pids.at(-1);
  if (pid === undefined) {
    throw new Error(`${label}: no pid recorded`);
  }
  return pid;
}

async function runSdkScenario(tempRoot: string): Promise<void> {
  const agentDir = join(tempRoot, "agent-sdk");
  mkdirSync(agentDir, { recursive: true });
  const pidFile = join(tempRoot, "sdk-pids.txt");
  process.env.SKYDIVE_PID_FILE = pidFile;
  process.env.SKYDIVE_NATIVE_BIN = resolveNativeBinary();

  const resourceLoader = new DefaultResourceLoader({
    cwd: tempRoot,
    agentDir,
    additionalExtensionPaths: [join(repoRoot, "src", "index.ts")],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: tempRoot,
    agentDir,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    noTools: "all",
  });

  try {
    await session.prompt("/skydive start");
    const firstPid = await waitForNewPid(pidFile, 0, "first start");
    if (!isAlive(firstPid)) {
      throw new Error(`first native helper ${firstPid} is not running`);
    }

    for (let cycle = 0; cycle < 3; cycle += 1) {
      const before = readPids(pidFile).length;
      const currentPid = readPids(pidFile).at(-1);
      await session.reload();
      if (currentPid !== undefined) {
        await waitFor(() => !isAlive(currentPid), 5000, `reload ${cycle + 1} child exit`);
      }
      await session.prompt("/skydive start");
      const nextPid = await waitForNewPid(pidFile, before, `start after reload ${cycle + 1}`);
      if (!isAlive(nextPid)) {
        throw new Error(`native helper ${nextPid} is not running after reload ${cycle + 1}`);
      }
    }

    const beforeDisconnect = readPids(pidFile).length;
    const disconnectedPid = readPids(pidFile).at(-1);
    if (disconnectedPid === undefined) {
      throw new Error("no pid before transport disconnect");
    }
    process.kill(disconnectedPid);
    await waitFor(() => !isAlive(disconnectedPid), 5000, "native helper exit after disconnect");
    await session.prompt("/skydive start");
    const recoveredPid = await waitForNewPid(pidFile, beforeDisconnect, "start after disconnect");
    if (!isAlive(recoveredPid)) {
      throw new Error(`native helper ${recoveredPid} is not running after disconnect`);
    }

    const finalPid = readPids(pidFile).at(-1);
    await session.reload();
    if (finalPid !== undefined) {
      await waitFor(() => !isAlive(finalPid), 5000, "final reload child exit");
    }
  } finally {
    session.dispose();
  }
  console.log("sdk lifecycle: reload, session_shutdown, and transport disconnect verified");
}

async function runRpcQuitScenario(tempRoot: string): Promise<void> {
  const agentDir = join(tempRoot, "agent-rpc");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    `${JSON.stringify({ packages: [repoRoot] }, null, 2)}\n`,
  );
  const pidFile = join(tempRoot, "rpc-pids.txt");
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process, javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- local verification script runs a fixed pi command
  const child = spawn(
    ["pi", "--mode", "rpc", "--no-session", "--offline"].map(quoteArg).join(" "),
    {
      cwd: tempRoot,
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, SKYDIVE_PID_FILE: pidFile },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.resume();
  try {
    child.stdin.write(
      `${JSON.stringify({ id: "start-1", type: "prompt", message: "/skydive start" })}\n`,
    );
    const pid = await waitForNewPid(pidFile, 0, "rpc /skydive start");
    if (!isAlive(pid)) {
      throw new Error(`rpc native helper ${pid} is not running`);
    }
    child.stdin.end();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit();
        return;
      }
      child.once("exit", () => resolveExit());
    });
    await waitFor(() => !isAlive(pid), 5000, "rpc quit child exit");
  } catch (error) {
    child.kill();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\npi stderr:\n${stderr}`,
    );
  }
  console.log("rpc lifecycle: quit via session_shutdown leaves no child process");
}

async function runParentKillScenario(tempRoot: string): Promise<void> {
  const pidFile = join(tempRoot, "kill-pids.txt");
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- local verification script runs the fixed bun executable
  const child = spawn(process.execPath, [scriptPath, "--child", tempRoot, pidFile], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SKYDIVE_NATIVE_BIN: resolveNativeBinary() },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const pid = await waitForNewPid(pidFile, 0, "child scenario start");
  if (!isAlive(pid)) {
    throw new Error(`child scenario native helper ${pid} is not running`);
  }
  child.kill("SIGKILL");
  await waitFor(() => !isAlive(pid), 5000, "native helper exit after parent kill");
  if (stdout.length === 0 && stderr.length > 0) {
    console.error(stderr);
  }
  console.log("parent kill lifecycle: native helper exits when the parent disappears");
}

async function runChildScenario(tempRoot: string, pidFile: string): Promise<void> {
  const agentDir = join(tempRoot, "agent-child");
  mkdirSync(agentDir, { recursive: true });
  process.env.SKYDIVE_PID_FILE = pidFile;
  process.env.SKYDIVE_NATIVE_BIN = resolveNativeBinary();
  const resourceLoader = new DefaultResourceLoader({
    cwd: tempRoot,
    agentDir,
    additionalExtensionPaths: [join(repoRoot, "src", "index.ts")],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: tempRoot,
    agentDir,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    noTools: "all",
  });
  await session.prompt("/skydive start");
  await waitForNewPid(pidFile, 0, "child scenario native start");
  console.log("child ready");
  await new Promise(() => {});
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === "--child") {
    await runChildScenario(args[1] ?? tmpdir(), args[2] ?? join(tmpdir(), "child-pids.txt"));
    return 0;
  }
  if (!existsSync(resolveNativeBinary())) {
    console.error(`native helper binary is missing; run "cargo build --locked" in native/`);
    return 1;
  }
  const tempRoot = mkdtempSync(join(tmpdir(), "skydive-pi-lifecycle-"));
  try {
    await runSdkScenario(tempRoot);
    await runRpcQuitScenario(tempRoot);
    await runParentKillScenario(tempRoot);
    console.log(`OK pi lifecycle verified under ${tempRoot}`);
    return 0;
  } finally {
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
