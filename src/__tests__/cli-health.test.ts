// Runs the compiled `health` (CI builds before the tests) against a real
// registry on a free port, with a temp HOME.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChannelTransport } from "../client/channel-transport.js";
import { RegistryClient } from "../client/registry-client.js";
import { RegistryServer } from "../registry/server.js";

const CLI = resolve("dist/cli/index.js");
type Result = { code: number | null; stdout: string; stderr: string; ms: number };

// The registry keeps its SQLite under $HOME: never the real one.
const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-health-"));
let registryServer: RegistryServer;
let url: string;
let ws: WebSocket;
let alive: Server;
let hung: Server;
let aliveUrl: string;
let hungUrl: string;
let empty: Result;
let emptyJson: Result;
let all: Result;
let allJson: Result;

function health(...args: string[]): Promise<Result> {
  const start = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, "health", ...args, "--registry-url", url], {
      cwd: home,
      env: { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => done({ code, stdout, stderr, ms: Date.now() - start }));
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const register = (agentId: string, name: string, entryType: "client" | "agent", agentUrl = "") =>
  fetch(`${url}/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentId, name, projectName: name, projectPath: `/w/${agentId}`, projectType: "node", url: agentUrl, wsUrl: "", port: 0, skills: [], entryType }),
  });

beforeAll(async () => {
  process.env["HOME"] = home;
  const probe = createServer();
  url = await listen(probe);
  await new Promise((closed) => probe.close(closed));
  registryServer = new RegistryServer(Number(new URL(url).port), { host: "127.0.0.1" });
  await registryServer.start();

  [empty, emptyJson] = await Promise.all([health(), health("--json")]);

  alive = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, agentId: "agent-alive" }));
  });
  hung = createServer(() => {}); // accepts the request and never answers
  aliveUrl = await listen(alive);
  hungUrl = await listen(hung);
  await register("client-codex-on", "shop", "client");
  await register("client-codex-off", "blog", "client");
  await register("agent-alive", "worker", "agent", aliveUrl);
  await register("agent-hung", "stuck", "agent", hungUrl);
  await new Promise<void>((identified) => {
    ws = new ChannelTransport({ registryUrl: url }).connectWebSocket({
      agentId: "client-codex-on",
      onMessage: (raw) => { if (JSON.parse(raw).type === "identified") identified(); },
    });
  });

  // Each of these waits out the agent that does not answer: run them together.
  [all, allJson] = await Promise.all([health(), health("--json")]);
}, 20_000);

afterAll(async () => {
  ws?.close();
  hung?.closeAllConnections();
  hung?.close();
  alive?.close();
  await registryServer?.stop();
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

describe("health", () => {
  it("says so when nothing is registered", () => {
    expect(empty).toMatchObject({ code: 0, stdout: "No agents registered\n", stderr: "" });
    expect(emptyJson).toMatchObject({ code: 0, stdout: "[]\n", stderr: "" });
  });

  it("reports sessions by their connection and agents by their answer", () => {
    expect(all).toMatchObject({ code: 0, stderr: "" });
    expect(all.stdout).toContain("✓ shop (client-codex-on)\n  Status: connected\n");
    expect(all.stdout).toContain("✗ blog (client-codex-off)\n  Status: not connected\n");
    expect(all.stdout).toContain(`✓ worker (agent-alive)\n  Status: alive\n  URL:    ${aliveUrl}\n`);
    expect(all.stdout).toContain(`✗ stuck (agent-hung)\n  Status: unreachable\n  URL:    ${hungUrl}\n`);
    expect(all.stdout.match(/URL:/g)).toHaveLength(2); // none for the sessions
  });

  it("stops waiting for an agent that never answers after 5 seconds", () => {
    expect(all.ms).toBeGreaterThanOrEqual(5_000);
    expect(all.ms).toBeLessThan(9_000);
  });

  it("--json gives the same facts and keeps the registry's fields", async () => {
    expect(allJson).toMatchObject({ code: 0, stderr: "" });
    const results = JSON.parse(allJson.stdout) as Array<Record<string, unknown>>;
    const facts = results.map((r) => [r["agentId"], r["reachable"], r["liveStatus"]]);
    expect(facts.sort()).toEqual([
      ["agent-alive", true, "alive"],
      ["agent-hung", false, "unreachable"],
      ["client-codex-off", false, "disconnected"],
      ["client-codex-on", true, "connected"],
    ]);
    const listed = (await new RegistryClient(url).listAgents())[0] as object;
    for (const result of results) expect(Object.keys(result)).toEqual(expect.arrayContaining(Object.keys(listed)));
  });

  it.each([
    ["its ID", "client-codex-on"],
    ["its name", "shop"],
    ["a part of the name", "SHO"],
  ])("finds one session by %s", async (_how, target) => {
    expect(await health(target)).toMatchObject({ code: 0, stdout: "✓ shop (client-codex-on)\n  Status: connected\n", stderr: "" });
  });

  it("lists the candidates instead of choosing one", async () => {
    const res = await health("client-codex");
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).toContain('"client-codex" matches 2 agents');
    expect(res.stderr).toContain("client-codex-on");
    expect(res.stderr).toContain("client-codex-off");
  });

  it("rejects an unknown or empty target", async () => {
    expect(await health("nope")).toMatchObject({ code: 1, stdout: "", stderr: '✗ Agent "nope" not found\n' });
    expect(await health("")).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Say which agent") });
  });
});
