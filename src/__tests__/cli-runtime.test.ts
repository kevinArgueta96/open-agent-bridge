import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveCliEntry,
  readDaemonMeta,
  writeDaemonMeta,
  clearDaemonMeta,
  readPid,
  metaFilePath,
  isPidAlive,
  whichBinary,
  isOnPath,
  startDaemon,
  stopDaemon,
} from "../cli/lib/runtime.js";

describe("resolveCliEntry", () => {
  it("points at the compiled CLI entry", () => {
    expect(resolveCliEntry()).toMatch(/cli[\\/]index\.js$/);
  });
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise((res) => server.close(res));
  return port;
}

/** A process running `script`, whose command line ends in `args`. Ready once it prints. */
async function standIn(script: string, args: string[]): Promise<ChildProcess & { pid: number }> {
  const child = spawn(process.execPath, ["-e", script, ...args], { stdio: ["ignore", "pipe", "ignore"] });
  await once(child.stdout, "data");
  return child as ChildProcess & { pid: number };
}

const daemonArgs = (port: number) => ["registry", "start", "--port", String(port)];
const HEALTHY = (port: number) =>
  `require("http").createServer((q,r)=>{r.setHeader("content-type","application/json");r.end('{"status":"ok","agents":0}')}).listen(${port},"127.0.0.1",()=>console.log("up"))`;
const HUNG = (port: number) =>
  `process.on("SIGTERM",()=>{});require("net").createServer(()=>{}).listen(${port},"127.0.0.1",()=>console.log("up"))`;
const IDLE = `setInterval(()=>{},1000);console.log("up")`;

describe("daemon meta", () => {
  let dir: string;

  // The per-user daemon record lives under HOME: never the real one.
  const realHome = process.env["HOME"];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oab-rt-"));
    process.env["HOME"] = mkdtempSync(join(tmpdir(), "oab-rt-home-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(process.env["HOME"] as string, { recursive: true, force: true });
    process.env["HOME"] = realHome;
  });

  it("stops a daemon from a directory other than the one it was started in", async () => {
    // Stand-in daemon: answers /health on a free port, like a registry would.
    const port = await freePort();
    const child = await standIn(HEALTHY(port), daemonArgs(port));
    const exited = new Promise<void>((res) => child.once("exit", () => res()));
    try {
      writeDaemonMeta(dir, { pid: child.pid, port });
      const elsewhere = mkdtempSync(join(tmpdir(), "oab-rt-other-"));

      expect(await stopDaemon({ cwd: elsewhere, port })).toEqual({ stopped: true, reason: "stopped" });
      await exited;
      expect(isPidAlive(child.pid)).toBe(false);
      rmSync(elsewhere, { recursive: true, force: true });
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("does not signal a recorded pid when nothing answers on that port", async () => {
    writeDaemonMeta(dir, { pid: process.pid, port: 1 });
    const elsewhere = mkdtempSync(join(tmpdir(), "oab-rt-other-"));
    expect(await stopDaemon({ cwd: elsewhere, port: 1 })).toEqual({ stopped: false, reason: "stale-pid-cleared", pid: process.pid });
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it("never signals a recorded pid that now belongs to another program", async () => {
    const port = await freePort();
    const other = await standIn(IDLE, []);
    try {
      writeDaemonMeta(dir, { pid: other.pid, port });
      expect(await stopDaemon({ cwd: dir, port })).toEqual({ stopped: false, reason: "stale-pid-cleared", pid: other.pid });
      expect(existsSync(metaFilePath(dir))).toBe(false);
      await new Promise((res) => setTimeout(res, 200)); // a signal would have landed by now
      expect([other.exitCode, other.signalCode]).toEqual([null, null]);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("keeps the record of the live daemon when the cwd one is stale", async () => {
    const port = await freePort();
    const daemon = await standIn(HEALTHY(port), daemonArgs(port));
    try {
      const stale = mkdtempSync(join(tmpdir(), "oab-rt-stale-"));
      writeDaemonMeta(stale, { pid: 2_147_483_646, port });
      writeDaemonMeta(dir, { pid: daemon.pid, port }); // the per-user record now names the daemon
      expect((await stopDaemon({ cwd: stale, port })).reason).toBe("stale-pid-cleared");
      expect((await stopDaemon({ cwd: stale, port })).reason).toBe("stopped");
      rmSync(stale, { recursive: true, force: true });
    } finally {
      daemon.kill("SIGKILL");
    }
  });

  it.runIf(process.platform === "linux")("stops its own daemon even when it is hung", async () => {
    const port = await freePort();
    const daemon = await standIn(HUNG(port), daemonArgs(port));
    const exited = once(daemon, "exit");
    try {
      writeDaemonMeta(dir, { pid: daemon.pid, port });
      expect(await stopDaemon({ cwd: dir, port })).toEqual({ stopped: true, reason: "stopped" });
      expect((await exited)[1]).toBe("SIGKILL");
    } finally {
      daemon.kill("SIGKILL");
    }
  }, 20_000);

  it.runIf(process.platform === "linux")("does not start over a hung daemon, nor lose its record", async () => {
    const port = await freePort();
    const daemon = await standIn(IDLE, daemonArgs(port));
    try {
      writeDaemonMeta(dir, { pid: daemon.pid, port });
      await expect(startDaemon({ cwd: dir, port })).rejects.toThrow(`pid ${daemon.pid}`);
      expect(readDaemonMeta(dir)?.pid).toBe(daemon.pid);
    } finally {
      daemon.kill("SIGKILL");
    }
  }, 30_000);

  it("on macOS, tells its daemon from another program with ps", async () => {
    const platform = process.platform;
    const port = await freePort();
    const silent = await standIn(IDLE, []);
    const daemon = await standIn(HEALTHY(port), daemonArgs(port));
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const deadPort = await freePort();
      writeDaemonMeta(dir, { pid: silent.pid, port: deadPort });
      expect((await stopDaemon({ cwd: dir, port: deadPort })).reason).toBe("stale-pid-cleared");
      expect(silent.signalCode).toBeNull();

      writeDaemonMeta(dir, { pid: daemon.pid, port });
      expect((await stopDaemon({ cwd: dir, port })).reason).toBe("stopped");
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      silent.kill("SIGKILL");
      daemon.kill("SIGKILL");
    }
  });

  it("round-trips pid + port", () => {
    writeDaemonMeta(dir, { pid: 12345, port: 4998 });
    expect(readDaemonMeta(dir)).toEqual({ pid: 12345, port: 4998 });
    expect(readPid(dir)).toBe(12345);
  });

  it("returns null when no meta file exists", () => {
    expect(readDaemonMeta(dir)).toBeNull();
    expect(readPid(dir)).toBeNull();
  });

  it("clears the meta file", () => {
    writeDaemonMeta(dir, { pid: 1, port: 4999 });
    expect(existsSync(metaFilePath(dir))).toBe(true);
    clearDaemonMeta(dir);
    expect(existsSync(metaFilePath(dir))).toBe(false);
    expect(readDaemonMeta(dir)).toBeNull();
  });

  it("treats a corrupt/invalid meta file as absent", () => {
    writeDaemonMeta(dir, { pid: -1, port: 4999 });
    expect(readDaemonMeta(dir)).toBeNull();
  });
});

describe("isPidAlive", () => {
  it("is true for the current process", () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it("is false for an almost-certainly-dead PID", () => {
    expect(isPidAlive(2_147_483_646)).toBe(false);
  });
});

describe("whichBinary / isOnPath", () => {
  it("resolves a binary that exists (node)", () => {
    expect(whichBinary("node")).not.toBeNull();
    expect(isOnPath("node")).toBe(true);
  });

  it("returns null for a non-existent binary", () => {
    expect(whichBinary("oab-definitely-not-a-real-binary-xyz")).toBeNull();
    expect(isOnPath("oab-definitely-not-a-real-binary-xyz")).toBe(false);
  });
});
