// Shared runtime helpers for the CLI: registry daemon lifecycle + PATH probing.
//
// The registry is the hub every client connects to. Historically it could only
// run in the foreground (blocking a terminal). These helpers let us run it as a
// detached background daemon with a PID file, so `oab up`/`oab down`/`oab status`
// and the launchers can manage it without a dedicated terminal.
import { spawn, execFileSync } from "node:child_process";
import { openSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RegistryClient } from "../../client/registry-client.js";
import { defaultRegistryUrl, isLoopbackUrl } from "../../client/remote-config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_REGISTRY_PORT = 4999;
export const DEFAULT_REGISTRY_URL = `http://localhost:${DEFAULT_REGISTRY_PORT}`;

/** Port of the local registry this shell's sessions connect to. Starting :4999
 *  while $AGENT_BRIDGE_REGISTRY_URL names another local port leaves a decoy. */
export function defaultRegistryPort(env: NodeJS.ProcessEnv = process.env): number {
  const url = defaultRegistryUrl(env);
  return (isLoopbackUrl(url) && Number(new URL(url).port)) || DEFAULT_REGISTRY_PORT;
}

/** Absolute path to the compiled CLI entry (dist/cli/index.js).
 *  Resolved from THIS module's location — never `process.argv[1]`, which points
 *  at the global bin shim when installed via `npm i -g` / `pnpm link`. */
export function resolveCliEntry(): string {
  // dist/cli/lib/runtime.js → ../index.js  ⇒  dist/cli/index.js
  return resolve(__dirname, "../index.js");
}

/** Runtime state directory (PID file, SQLite, session markers). Relative to the
 *  given cwd because ChannelStore resolves its SQLite path against process.cwd();
 *  the daemon must be launched with a stable cwd so all three stay coherent. */
export function stateDir(cwd: string = process.cwd()): string {
  return join(resolve(cwd), ".open-agent-bridge");
}

export function metaFilePath(cwd: string = process.cwd()): string {
  return join(stateDir(cwd), "registry.json");
}

export function logFilePath(cwd: string = process.cwd()): string {
  return join(stateDir(cwd), "registry.log");
}

export interface DaemonMeta {
  pid: number;
  port: number;
}

/** Read the daemon meta (pid + port) written by `startDaemon`. */
export function readDaemonMeta(cwd: string = process.cwd()): DaemonMeta | null {
  const file = metaFilePath(cwd);
  if (!existsSync(file)) return null;
  try {
    const meta = JSON.parse(readFileSync(file, "utf-8")) as Partial<DaemonMeta>;
    if (!Number.isInteger(meta.pid) || (meta.pid as number) <= 0) return null;
    return { pid: meta.pid as number, port: meta.port ?? DEFAULT_REGISTRY_PORT };
  } catch {
    return null;
  }
}

/** Per-user record of the daemon on a port. The cwd one above is only found
 *  from the directory the daemon was started in; a hub started from a repo and
 *  stopped from a home directory was reported as "not running". */
function userMetaPath(port: number): string {
  return join(homedir(), ".open-agent-bridge", `daemon-${port}.json`);
}

function readUserMeta(port: number): DaemonMeta | null {
  try {
    const meta = JSON.parse(readFileSync(userMetaPath(port), "utf-8")) as Partial<DaemonMeta>;
    return Number.isInteger(meta.pid) && (meta.pid as number) > 0 ? { pid: meta.pid as number, port } : null;
  } catch {
    return null;
  }
}

/** Convenience: just the daemon PID, or null. */
export function readPid(cwd: string = process.cwd()): number | null {
  return readDaemonMeta(cwd)?.pid ?? null;
}

export function writeDaemonMeta(cwd: string, meta: DaemonMeta): void {
  mkdirSync(stateDir(cwd), { recursive: true });
  writeFileSync(metaFilePath(cwd), JSON.stringify(meta) + "\n", "utf-8");
  try {
    mkdirSync(dirname(userMetaPath(meta.port)), { recursive: true });
    writeFileSync(userMetaPath(meta.port), JSON.stringify(meta) + "\n", "utf-8");
  } catch {
    /* the cwd record still works from the start directory */
  }
}

export function clearDaemonMeta(cwd: string = process.cwd()): void {
  try {
    rmSync(metaFilePath(cwd), { force: true });
  } catch {
    /* ignore */
  }
}

/** True if a process with this PID exists. EPERM means it exists but is owned by
 *  another user — still "alive" for our purposes. ESRCH means it's gone. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True only if `pid` is the registry daemon of `port`: pids get reused, so a
 *  recorded one may belong to any other program by now. The command line also
 *  recognises a hung daemon; Windows has no cheap way to read it, so there the
 *  registry must answer. */
async function isRegistryProcess(pid: number, port: number, registryUrl: string): Promise<boolean> {
  if (process.platform === "win32") return isPidAlive(pid) && (await isRegistryUp(registryUrl));
  try {
    const command = process.platform === "linux"
      ? readFileSync(`/proc/${pid}/cmdline`, "utf-8").replaceAll("\0", " ")
      : execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    return `${command.trim()} `.includes(` registry start --port ${port} `);
  } catch {
    return false;
  }
}

export function isRegistryUp(registryUrl: string = DEFAULT_REGISTRY_URL): Promise<boolean> {
  return new RegistryClient(registryUrl).isAvailable();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll until the registry reaches the desired up/down state, or the timeout. */
export async function waitForRegistry(
  registryUrl: string,
  opts: { up: boolean; timeoutMs?: number; intervalMs?: number },
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await isRegistryUp(registryUrl)) === opts.up) return true;
    await sleep(intervalMs);
  }
  return false;
}

export interface DaemonOptions {
  cwd?: string;
  port?: number;
  registryUrl?: string;
  /** Extra `registry start` flags (--host, --token-file). */
  extraArgs?: string[];
}

export interface StartDaemonResult {
  pid: number;
  alreadyRunning: boolean;
}

/** Start the registry as a detached background daemon. Idempotent: if a registry
 *  is already answering, returns without spawning a second one. */
export async function startDaemon(opts: DaemonOptions = {}): Promise<StartDaemonResult> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const port = opts.port ?? DEFAULT_REGISTRY_PORT;
  const registryUrl = opts.registryUrl ?? `http://localhost:${port}`;

  if (await isRegistryUp(registryUrl)) {
    return { pid: readPid(cwd) ?? -1, alreadyRunning: true };
  }

  // Ours but silent: still starting, or hung. A second one could not take the
  // port, and its record would replace the only way to stop the first.
  for (const meta of [readDaemonMeta(cwd), readUserMeta(port)]) {
    if (meta?.port !== port || !(await isRegistryProcess(meta.pid, port, registryUrl))) continue;
    if (await waitForRegistry(registryUrl, { up: true, timeoutMs: 10_000 })) return { pid: meta.pid, alreadyRunning: true };
    throw new Error(`The registry (pid ${meta.pid}) is running but does not answer on ${registryUrl}. Restart it with: oab registry stop --port ${port} && oab up --port ${port}`);
  }

  mkdirSync(stateDir(cwd), { recursive: true });
  const logFd = openSync(logFilePath(cwd), "a");

  const child = spawn(
    process.execPath,
    [resolveCliEntry(), "registry", "start", "--port", String(port), ...(opts.extraArgs ?? [])],
    { cwd, detached: true, stdio: ["ignore", logFd, logFd] },
  );
  child.unref();
  if (child.pid) writeDaemonMeta(cwd, { pid: child.pid, port });

  const ready = await waitForRegistry(registryUrl, { up: true, timeoutMs: 10_000 });
  if (!ready) {
    throw new Error(
      `Registry daemon did not become ready on ${registryUrl}. See ${logFilePath(cwd)}`,
    );
  }
  return { pid: child.pid ?? -1, alreadyRunning: false };
}

export type StopReason =
  | "stopped"
  | "not-running"
  | "stale-pid-cleared"
  | "running-without-pidfile";

/** Stop the daemon via its meta file. Always clears a stale meta file, and never
 *  signals a pid that is not the registry (`pid` in the result is that stale one).
 *  The down-poll targets the port the daemon was actually started on. */
export async function stopDaemon(
  opts: { cwd?: string; registryUrl?: string; port?: number } = {},
): Promise<{ stopped: boolean; reason: StopReason; pid?: number }> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const local = readDaemonMeta(cwd);
  const port = opts.port ?? local?.port ?? DEFAULT_REGISTRY_PORT;
  const fromCwd = local?.port === port;
  const meta = fromCwd ? local : readUserMeta(port);
  const clear = () => {
    if (fromCwd) clearDaemonMeta(cwd);
    // The per-user record may name a different, live daemon: keep that one.
    if (readUserMeta(port)?.pid === meta?.pid) rmSync(userMetaPath(port), { force: true });
  };
  const registryUrl = opts.registryUrl ?? `http://localhost:${port}`;

  if (meta === null) {
    if (await isRegistryUp(registryUrl)) return { stopped: false, reason: "running-without-pidfile" };
    return { stopped: false, reason: "not-running" };
  }

  if (!(await isRegistryProcess(meta.pid, port, registryUrl))) {
    clear();
    return { stopped: false, reason: "stale-pid-cleared", pid: meta.pid };
  }

  try {
    process.kill(meta.pid, "SIGTERM");
  } catch {
    /* already gone */
  }

  await waitForRegistry(registryUrl, { up: false, timeoutMs: 8_000 });
  // Not answering is not proof of exit: a hung daemon never answered. Give the
  // process a moment to go, then force it, if it is still the registry.
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && (await isRegistryProcess(meta.pid, port, registryUrl))) await sleep(100);
  if (await isRegistryProcess(meta.pid, port, registryUrl)) {
    try {
      process.kill(meta.pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
  clear();
  return { stopped: true, reason: "stopped" };
}

/** Ensure a registry is reachable; start a daemon if not. Health-first, so it
 *  reuses a registry already started elsewhere (e.g. by `mcp start`/`codex start`). */
export async function ensureRegistry(opts: DaemonOptions = {}): Promise<{ started: boolean }> {
  const port = opts.port ?? defaultRegistryPort();
  // A configured remote hub wins over the local port: this machine's sessions
  // will talk to it, so a local daemon would only be a decoy.
  const remote = defaultRegistryUrl();
  const registryUrl = opts.registryUrl ?? (isLoopbackUrl(remote) ? `http://localhost:${port}` : remote);
  if (await isRegistryUp(registryUrl)) return { started: false };
  if (!isLoopbackUrl(registryUrl)) {
    throw new Error(`Remote registry not reachable: ${registryUrl}. Check the network, or run: oab remote show`);
  }
  await startDaemon({ ...opts, port, registryUrl });
  return { started: true };
}

/** Resolve a binary's absolute path from PATH, or null if not found. */
export function whichBinary(name: string): string | null {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, [name], { encoding: "utf8" });
    const first = out.split(/\r?\n/).find((line) => line.trim().length > 0);
    return first ? first.trim() : null;
  } catch {
    return null;
  }
}

export function isOnPath(name: string): boolean {
  return whichBinary(name) !== null;
}
