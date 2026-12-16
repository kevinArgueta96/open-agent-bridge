import { spawn } from "node:child_process";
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
  stopDaemon,
} from "../cli/lib/runtime.js";

describe("resolveCliEntry", () => {
  it("points at the compiled CLI entry", () => {
    expect(resolveCliEntry()).toMatch(/cli[\\/]index\.js$/);
  });
});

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
    const child = spawn(
      process.execPath,
      ["-e", `const s=require("http").createServer((q,r)=>{r.setHeader("content-type","application/json");r.end('{"status":"ok","agents":0}')}).listen(0,"127.0.0.1",()=>console.log(s.address().port));process.on("SIGTERM",()=>process.exit(0))`],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const port = await new Promise<number>((res) => child.stdout.once("data", (d) => res(Number(String(d).trim()))));
    const exited = new Promise<void>((res) => child.once("exit", () => res()));
    try {
      writeDaemonMeta(dir, { pid: child.pid as number, port });
      const elsewhere = mkdtempSync(join(tmpdir(), "oab-rt-other-"));

      expect(await stopDaemon({ cwd: elsewhere, port })).toEqual({ stopped: true, reason: "stopped" });
      await exited;
      expect(isPidAlive(child.pid as number)).toBe(false);
      rmSync(elsewhere, { recursive: true, force: true });
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("does not signal a recorded pid when nothing answers on that port", async () => {
    writeDaemonMeta(dir, { pid: process.pid, port: 1 });
    const elsewhere = mkdtempSync(join(tmpdir(), "oab-rt-other-"));
    expect(await stopDaemon({ cwd: elsewhere, port: 1 })).toEqual({ stopped: false, reason: "stale-pid-cleared" });
    rmSync(elsewhere, { recursive: true, force: true });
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
