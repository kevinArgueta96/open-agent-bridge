// Runs the compiled `oab broadcast` (CI builds before the tests) against its own
// registry. `broadcast` below always passes --registry-url: the default could be
// a real registry, and every session there would start a turn.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RegistryClient } from "../client/registry-client.js";
import { RegistryServer } from "../registry/server.js";

const CLI = resolve("dist/cli/index.js");
const SESSIONS = ["client-codex-0123456789", "client-claude-0123456789"];

// The registry keeps its SQLite under $HOME: never the real one.
const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-broadcast-"));
let registryServer: RegistryServer;
let agentServer: Server;
let url: string;
let agentUrl: string;
let registry: RegistryClient;
let agentRequests: string[] = [];

function broadcast(...args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [CLI, "broadcast", ...args, "--registry-url", url], {
      cwd: home,
      env: { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

async function register(agentId: string, name: string, entryType: "client" | "agent", agentUrl = "", extra: object = {}) {
  const res = await fetch(`${url}/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agentId, name, projectName: name, projectPath: `/w/${agentId}`, projectType: "node", url: agentUrl, wsUrl: "", port: 0, skills: [], entryType, ...extra }),
  });
  expect(res.ok).toBe(true);
}

// These sessions are registered but have no socket.
const OFFLINE = "sent, but it is not connected: it will see it when it reconnects";

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** Every message stored for a session, whatever its conversation. */
async function inbox(agentId: string) {
  const threads = await registry.listChannelConversations();
  const full = await Promise.all(threads.map((t) => registry.getChannelConversation(t.conversationId)));
  return full.flatMap((t) => t?.messages ?? []).filter((m) => m.toAgentId === agentId);
}

beforeAll(async () => {
  process.env["HOME"] = home;
  agentServer = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const rpc = JSON.parse(body);
      agentRequests.push(`${req.url} ${rpc.params.message.parts[0].text}`);
      const failed = req.url === "/failing";
      const parts = [{ type: "text", text: failed ? "skill not found\ntry another" : "done" }];
      const result = {
        id: rpc.params.id,
        status: { state: failed ? "failed" : "completed", timestamp: "", ...(failed && { message: { role: "agent", parts } }) },
        artifacts: failed ? [] : [{ parts, index: 0 }],
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...(req.url !== "/odd" && { result }) }));
    });
  });
  await new Promise<void>((ready) => agentServer.listen(0, "127.0.0.1", ready));
  agentUrl = `http://127.0.0.1:${(agentServer.address() as AddressInfo).port}`;

  const port = await freePort();
  registryServer = new RegistryServer(port, { host: "127.0.0.1" });
  await registryServer.start();
  url = `http://127.0.0.1:${port}`;
  registry = new RegistryClient(url);
});
beforeEach(() => { agentRequests = []; });
afterAll(async () => {
  await registryServer.stop();
  agentServer.close();
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

// In order: each block adds targets to the same registry.
describe("oab broadcast", () => {
  it("with nobody to write to, keeps stdout for the result", async () => {
    expect(await broadcast("hi")).toEqual({ code: 0, stdout: "", stderr: "No healthy agents to broadcast to\n" });
    expect((await broadcast("hi", "--json")).stdout).toBe("[]\n");
  });

  it("exits 0 when everyone got it", async () => {
    await register(SESSIONS[0], "shop", "client");
    await register(SESSIONS[1], "shop", "client");
    await register("agent-ok", "worker", "agent", `${agentUrl}/ok`);
    const { code, stdout, stderr } = await broadcast("all good");
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout.trimEnd().split("\n").sort()).toEqual([
      `✓ shop (${SESSIONS[1]})  ${OFFLINE}`,
      `✓ shop (${SESSIONS[0]})  ${OFFLINE}`,
      "✓ worker (agent-ok)  answered",
    ]);
  });

  it("writes once to a session with a bridge, and not to the dashboard", async () => {
    const codex = (agentId: string, clientName: string, clientVersion: string) =>
      register(agentId, "cx", "client", "", { projectPath: "/w/cx", clientInfo: { clientName, clientVersion } });
    await codex("client-codex-inner", "codex-mcp-client", "0.170");
    await codex("client-codex-bridge", "codex", "app-server-bridge");
    await register("client-dashboard-ui", "dashboard", "client");
    const { stdout } = await broadcast("just once");
    for (const id of ["client-codex-inner", "client-codex-bridge", "client-dashboard-ui"]) await fetch(`${url}/agents/${id}`, { method: "DELETE" });

    expect(stdout.trimEnd().split("\n")).toHaveLength(4);
    expect(stdout).toContain(`✓ cx (client-codex-inner)  ${OFFLINE}`); // the one `oab list` shows
    expect((await inbox("client-codex-bridge")).map((m) => m.content)).toEqual(["just once"]);
    expect(await inbox("client-codex-inner")).toEqual([]);
    expect(await inbox("client-dashboard-ui")).toEqual([]);
    agentRequests.length = 0;
  });

  describe("when some targets fail", () => {
    beforeAll(async () => {
      await register("agent-failing", "broken", "agent", `${agentUrl}/failing`);
      await register("agent-odd", "odd", "agent", `${agentUrl}/odd`); // answers, but not with a task
      // A closed port, not port 1: fetch blocks that one without connecting.
      await register("agent-gone", "gone", "agent", `http://127.0.0.1:${await freePort()}`);
    });

    it("reports each one on its line, with the reason, and exits 1", async () => {
      const { code, stdout, stderr } = await broadcast("release today");
      expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
      const lines = stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(6);
      expect(lines).toEqual(expect.arrayContaining([
        `✓ shop (${SESSIONS[0]})  ${OFFLINE}`,
        `✓ shop (${SESSIONS[1]})  ${OFFLINE}`,
        "✓ worker (agent-ok)  answered",
        "✗ broken (agent-failing)  skill not found try another",
        "✗ odd (agent-odd)  The answer is not an A2A task",
      ]));
      expect(lines.find((l) => l.includes("agent-gone"))).toMatch(/^✗ gone \(agent-gone\) {2}connect ECONNREFUSED/);

      expect(agentRequests.sort()).toEqual(["/failing release today", "/odd release today", "/ok release today"]);
      for (const id of SESSIONS) {
        const got = (await inbox(id)).filter((m) => m.content === "release today");
        expect(got.map((m) => m.expectsResponse)).toEqual([false]);
      }
    });

    it("--json prints only the JSON and still exits 1", async () => {
      const { code, stdout, stderr } = await broadcast("as json", "--json");
      expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
      const byId = Object.fromEntries(JSON.parse(stdout).map((r: { agentId: string }) => [r.agentId, r]));
      expect(Object.keys(byId)).toHaveLength(6);
      expect(byId[SESSIONS[0]]).toMatchObject({ agent: "shop", status: "fulfilled", result: { status: { state: "submitted" } } });
      expect(byId["agent-ok"]).toMatchObject({ status: "fulfilled", result: { status: { state: "completed" } } });
      expect(byId["agent-failing"]).toMatchObject({ status: "rejected", error: "skill not found\ntry another", result: { status: { state: "failed" } } });
      expect(byId["agent-gone"]).toMatchObject({ status: "rejected", error: expect.stringContaining("ECONNREFUSED") });
    });

    it.each(["", "  "])("sends nothing when the message is %j", async (message) => {
      const before = await Promise.all(SESSIONS.map(inbox));
      expect(await broadcast(message)).toEqual({ code: 1, stdout: "", stderr: "✗ The message is empty\n" });
      expect(agentRequests).toEqual([]);
      expect(await Promise.all(SESSIONS.map(inbox))).toEqual(before);
    });
  });

  it("warns in its help that a notice starts a turn", async () => {
    expect((await broadcast("--help")).stdout.replace(/\s+/g, " ")).toContain("each notice starts a turn, which costs tokens");
  });
});
