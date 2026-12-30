// The bundled CLI, copied elsewhere with only what the package ships and no
// node_modules: everything it needs must be inside, and found from there.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "oab package-")); // a space, as in real paths
const pkg = join(home, "pkg");
const cli = join(pkg, "dist/cli/index.js");
const env = { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: "utf8" });

beforeAll(() => {
  mkdirSync(pkg);
  for (const item of ["package.json", "dist", "plugins"]) cpSync(resolve(item), join(pkg, item), { recursive: true });
  // `build:all` puts the dashboard here; the plain build does not.
  mkdirSync(join(pkg, "dist/dashboard"), { recursive: true });
  cpSync(resolve("package.json"), join(pkg, "dist/dashboard/probe.json"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("the packaged CLI", () => {
  it("runs, knows its version and keeps its compile cache in the user's folder", () => {
    const res = run("--version");
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(res.stdout.trim()).not.toBe("0.0.0");
    expect(readdirSync(join(home, ".cache/open-agent-bridge/compile")).length).toBeGreaterThan(0);
  });

  it("finds the plugin files it installs", () => {
    const pi = run("pi", "install-extension", "--project", join(home, "p"));
    expect(pi.status, pi.stderr).toBe(0);
    expect(readdirSync(join(home, "p/.pi/extensions")).length).toBeGreaterThan(0);
    const opencode = run("opencode", "install-plugin", "--project", join(home, "o"));
    expect(opencode.status, opencode.stderr).toBe(0);
    expect(existsSync(join(home, "o/.opencode/plugins"))).toBe(true);
    // No `agy` here: getting as far as running it means the plugin was found.
    const agy = spawnSync(process.execPath, [cli, "antigravity", "install-plugin"], { cwd: home, env: { ...env, PATH: "" }, encoding: "utf8" });
    expect(agy.stderr).not.toContain("Plugin not found");
  });

  it("serves the registry and the dashboard", async () => {
    const port = await new Promise<number>((done) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const free = (probe.address() as AddressInfo).port;
        probe.close(() => done(free));
      });
    });
    const child = spawn(process.execPath, [cli, "registry", "start", "--port", String(port)], { cwd: home, env, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      const status = (path: string) => fetch(`http://localhost:${port}${path}`).then((r) => r.status, () => 0);
      await vi.waitUntil(async () => (await status("/health")) === 200, { timeout: 8_000, interval: 50 });
      expect(await status("/dashboard/probe.json")).toBe(200);
    } finally {
      child.kill();
      await exited; // it writes its compile cache on the way out, into the folder removed next
    }
  }, 12_000);
});
