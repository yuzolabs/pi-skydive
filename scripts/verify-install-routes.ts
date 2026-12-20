import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");

interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function quoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replaceAll('"', '\\"')}"`;
}

function run(command: string, args: string[], options: RunOptions = {}): RunResult {
  const env = { ...process.env, ...options.env };
  const cwd = options.cwd ?? repoRoot;
  const result =
    process.platform === "win32"
      ? // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process, javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- local verification script runs fixed commands
        spawnSync([command, ...args].map(quoteArg).join(" "), {
          cwd,
          env,
          encoding: "utf8",
          shell: true,
          maxBuffer: 20 * 1024 * 1024,
        })
      : // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process, javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- local verification script runs fixed commands
        spawnSync(command, args, {
          cwd,
          env,
          encoding: "utf8",
          maxBuffer: 20 * 1024 * 1024,
        });
  if (result.error !== undefined) {
    throw result.error;
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runChecked(command: string, args: string[], options: RunOptions = {}): RunResult {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new Error(
      `command failed (${result.status}): ${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function runCheckedAsync(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const env = { ...process.env, ...options.env };
  const cwd = options.cwd ?? repoRoot;
  const child =
    process.platform === "win32"
      ? // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process, javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- local verification script runs fixed commands
        spawn([command, ...args].map(quoteArg).join(" "), {
          cwd,
          env,
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process, javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- local verification script runs fixed commands
        spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolveRun, rejectRun) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", rejectRun);
    child.once("close", (status) => {
      if (status !== 0) {
        rejectRun(
          new Error(
            `command failed (${status}): ${command} ${args.join(" ")}\n${stdout}\n${stderr}`,
          ),
        );
        return;
      }
      resolveRun({ status, stdout, stderr });
    });
  });
}

interface PackedPackage {
  name: string;
  version: string;
  manifest: Record<string, unknown>;
  tarballPath: string;
  tarballName: string;
}

function packPackage(packageDirectory: string, destination: string): PackedPackage {
  const manifest = JSON.parse(
    readFileSync(join(packageDirectory, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const result = runChecked("npm", ["pack", "--pack-destination", destination], {
    cwd: packageDirectory,
  });
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const tarballName = lines.at(-1);
  if (tarballName === undefined || !tarballName.endsWith(".tgz")) {
    throw new Error(`npm pack did not report a tarball: ${result.stdout}\n${result.stderr}`);
  }
  return {
    name: String(manifest.name),
    version: String(manifest.version),
    manifest,
    tarballPath: join(destination, tarballName),
    tarballName,
  };
}

interface RegistryServer {
  url: string;
  close: () => void;
}

function startRegistry(packages: PackedPackage[]): RegistryServer {
  const entries = new Map(
    packages.map((entry) => [
      entry.name,
      {
        manifest: entry.manifest,
        version: entry.version,
        tarballName: entry.tarballName,
        tarballPath: entry.tarballPath,
        tarballUrl: "",
      },
    ]),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const pathname = decodeURIComponent(url.pathname);
      for (const [name, entry] of entries) {
        if (pathname === `/${name}`) {
          const tarballBytes = readFileSync(entry.tarballPath);
          const versionMetadata = {
            ...entry.manifest,
            _id: `${name}@${entry.version}`,
            dist: {
              tarball: `${baseUrl}/${name}/-/${entry.tarballName}`,
              shasum: createHash("sha1").update(tarballBytes).digest("hex"),
              integrity: `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`,
            },
          };
          return Response.json({
            _id: name,
            name,
            "dist-tags": { latest: entry.version },
            versions: { [entry.version]: versionMetadata },
          });
        }
        if (pathnameMatchesTarball(pathname, name, entry.tarballName)) {
          return new Response(readFileSync(entry.tarballPath), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    url: baseUrl,
    close: () => {
      server.stop(true);
    },
  };
}

function pathnameMatchesTarball(pathname: string, name: string, tarballName: string): boolean {
  return pathname === `/${name}/-/${tarballName}`;
}

async function findFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close();
        reject(new Error("cannot determine a free port"));
        return;
      }
      const port = address.port;
      probe.close(() => resolvePort(port));
    });
  });
}

function waitForTcp(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveReady, reject) => {
    const attempt = () => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.end();
        resolveReady();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`timed out waiting for port ${port}`));
          return;
        }
        setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

interface GitServer {
  source: string;
  close: () => void;
}

async function startGitServer(tempRoot: string): Promise<GitServer> {
  const listing = runChecked("git", [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  const workDir = join(tempRoot, "git-work");
  const baseDir = join(tempRoot, "git-base");
  const bareDir = join(baseDir, "owner", "repo");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dirname(bareDir), { recursive: true });

  for (const relativePath of listing.stdout.split("\0").filter((entry) => entry.length > 0)) {
    // The Git tag carries the extension only. Runtime assets are published to npm first and
    // resolved from the registry, never from a workspace inside the cloned repository.
    if (relativePath === "packages" || relativePath.startsWith("packages/")) {
      continue;
    }
    const sourcePath = join(repoRoot, relativePath);
    if (!existsSync(sourcePath)) {
      continue;
    }
    const destinationPath = join(workDir, relativePath);
    mkdirSync(dirname(destinationPath), { recursive: true });
    cpSync(sourcePath, destinationPath);
  }

  // The verification tag carries the production manifest only. Pi installs git packages with
  // `npm install --omit=dev`, which still resolves devDependency metadata from the registry.
  const verificationManifestPath = join(workDir, "package.json");
  const verificationManifest = JSON.parse(readFileSync(verificationManifestPath, "utf8")) as Record<
    string,
    unknown
  >;
  delete verificationManifest.devDependencies;
  delete verificationManifest.workspaces;
  writeFileSync(verificationManifestPath, `${JSON.stringify(verificationManifest, null, 2)}\n`);

  runChecked("git", ["init", "-q"], { cwd: workDir });
  runChecked("git", ["config", "user.email", "verification@example.invalid"], { cwd: workDir });
  runChecked("git", ["config", "user.name", "Verification"], { cwd: workDir });
  runChecked("git", ["add", "-A"], { cwd: workDir });
  runChecked("git", ["commit", "-q", "-m", "verification package"], { cwd: workDir });
  runChecked("git", ["tag", "v0.1.0"], { cwd: workDir });
  runChecked("git", ["clone", "-q", "--bare", workDir, bareDir]);

  const port = await findFreePort();
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process, javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- local verification script starts a fixed git daemon
  const daemon = spawn(
    "git",
    [
      "daemon",
      "--reuseaddr",
      "--export-all",
      `--base-path=${baseDir}`,
      "--listen=127.0.0.1",
      `--port=${port}`,
    ],
    { stdio: "ignore" },
  );
  await waitForTcp(port, 10_000);
  return {
    source: `git:git://127.0.0.1:${port}/owner/repo@v0.1.0`,
    close: () => {
      daemon.kill();
    },
  };
}

function findInstalledPackage(root: string): string | null {
  const visited = new Set<string>();
  const search = (directory: string, depth: number): string | null => {
    if (depth > 10) {
      return null;
    }
    let real: string;
    try {
      real = realpathSync(directory);
    } catch {
      return null;
    }
    if (visited.has(real)) {
      return null;
    }
    visited.add(real);
    const manifestPath = join(directory, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
        if (
          manifest.name === "pi-skydive" &&
          existsSync(join(directory, "src", "integrity", "startup.ts"))
        ) {
          return directory;
        }
      } catch {
        // Ignore unreadable manifests in dependency caches.
      }
    }
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const child = search(join(directory, entry.name), depth + 1);
      if (child !== null) {
        return child;
      }
    }
    return null;
  };
  return search(root, 0);
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

interface RouteResult {
  route: string;
  installedRoot: string;
  assetRoot: string;
  verifyMs: number;
  tamperRejected: boolean;
}

function verifyRoute(route: string, agentDirectory: string): RouteResult {
  const installedRoot = findInstalledPackage(agentDirectory);
  if (installedRoot === null) {
    throw new Error(`${route}: installed package was not found under ${agentDirectory}`);
  }
  const verifier = join(installedRoot, "scripts", "verify-integrity.ts");
  if (!existsSync(verifier)) {
    throw new Error(`${route}: installed package does not contain ${verifier}`);
  }
  const verifyResult = runChecked("bun", [verifier], { cwd: installedRoot });
  console.log(`${route}: ${verifyResult.stdout.trim()}`);

  const durations: number[] = [];
  for (let index = 0; index < 10; index += 1) {
    const startedAt = performance.now();
    runChecked("bun", [verifier], { cwd: installedRoot });
    durations.push(performance.now() - startedAt);
  }
  const verifyMs = median(durations);

  const require = createRequire(join(installedRoot, "package.json"));
  const assetRoot = dirname(require.resolve("pi-skydive-win32-x64/package.json"));
  const normalizedAssetRoot = assetRoot.replaceAll("\\", "/");
  if (!normalizedAssetRoot.includes("/node_modules/")) {
    throw new Error(`${route}: asset package was not resolved from node_modules (${assetRoot})`);
  }

  const tamperedRoot = join(agentDirectory, "tampered-assets");
  rmSync(tamperedRoot, { recursive: true, force: true });
  cpSync(assetRoot, tamperedRoot, { recursive: true });
  const originalProbe = readFileSync(join(assetRoot, "assets", "probe.bin"));
  writeFileSync(join(tamperedRoot, "assets", "probe.bin"), Buffer.alloc(originalProbe.length, "A"));
  const tamperResult = run("bun", [verifier, "--asset-root", tamperedRoot], { cwd: installedRoot });
  const tamperRejected =
    tamperResult.status !== 0 && tamperResult.stderr.includes("asset_hash_mismatch");
  if (!tamperRejected) {
    throw new Error(
      `${route}: tampered asset was not rejected (status=${tamperResult.status})\n${tamperResult.stderr}`,
    );
  }
  return { route, installedRoot, assetRoot, verifyMs, tamperRejected };
}

async function main(): Promise<number> {
  const tempRoot = mkdtempSync(join(tmpdir(), "skydive-install-routes-"));
  let registry: RegistryServer | null = null;
  let gitServer: GitServer | null = null;
  try {
    const packsDirectory = join(tempRoot, "packs");
    mkdirSync(packsDirectory, { recursive: true });
    const assetPackage = packPackage(join(repoRoot, "packages", "win32-x64"), packsDirectory);
    const rootPackage = packPackage(repoRoot, packsDirectory);
    registry = startRegistry([assetPackage, rootPackage]);
    gitServer = await startGitServer(tempRoot);

    const baseEnv = {
      npm_config_registry: registry.url,
      NPM_CONFIG_REGISTRY: registry.url,
      npm_config_cache: join(tempRoot, "npm-cache"),
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    };

    const npmAgent = join(tempRoot, "agent-npm");
    await runCheckedAsync("pi", ["install", "npm:pi-skydive@0.1.0"], {
      cwd: tempRoot,
      env: { ...baseEnv, PI_CODING_AGENT_DIR: npmAgent },
    });
    const gitAgent = join(tempRoot, "agent-git");
    await runCheckedAsync("pi", ["install", gitServer.source], {
      cwd: tempRoot,
      env: { ...baseEnv, PI_CODING_AGENT_DIR: gitAgent },
    });

    const results = [verifyRoute("npm", npmAgent), verifyRoute("git", gitAgent)];
    for (const result of results) {
      if (result.verifyMs > 2000) {
        throw new Error(
          `${result.route}: integrity verification median ${result.verifyMs} ms exceeds 2000 ms`,
        );
      }
      console.log(
        `${result.route}: integrity median ${result.verifyMs.toFixed(1)} ms, tamper rejected=${result.tamperRejected}`,
      );
      console.log(
        `${result.route}: installed at ${relative(tempRoot, result.installedRoot) || "."}`,
      );
    }
    console.log(`OK both install routes verified under ${tempRoot}`);
    return 0;
  } finally {
    registry?.close();
    gitServer?.close();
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
