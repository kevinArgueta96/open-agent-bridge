// Runs the compiled MCP adapter (CI builds before the tests) as two sessions on
// one registry: what one receives must not be offered to, or cleared by, the other.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RegistryClient } from "../client/registry-client.js";
import { localHostName } from "../client/remote-config.js";
import { inferExpectsResponse } from "../mcp/adapter.js";
import { delegationTemplates } from "../mcp/delegation-guide.js";
import { RegistryServer } from "../registry/server.js";
import type { RegistryEntry } from "../types/messages.js";

const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-inbox-"));
let registry: RegistryServer;
let url: string;
let alice: Client;
let bob: Client;
let aliceId: string;

async function session(name: string, program = "claude-code"): Promise<Client> {
  const client = new Client({ name: program, version: "2.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/cli/index.js"), "mcp", "start"],
      cwd: home,
      env: { PATH: process.env["PATH"] ?? "", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), AGENT_BRIDGE_REGISTRY_URL: url, AGENT_BRIDGE_PROJECT: join(home, name) },
      stderr: "ignore",
    }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await client.callTool({ name, arguments: args });
  return (res.content as Array<{ text: string }>)[0].text;
}

async function send(conversationId: string, extra: object = {}) {
  const res = await fetch(`${url}/channel/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fromAgentId: "tester", fromAgentName: "tester", toAgentId: aliceId, kind: "chat", content: `for alice ${conversationId}`, conversationId, messageId: `m-${conversationId}`, expectsResponse: true, requiresAck: true, ...extra }),
  });
  expect(res.ok).toBe(true);
}

beforeAll(async () => {
  process.env["HOME"] = home;
  const port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => done(free));
    });
  });
  registry = new RegistryServer(port);
  await registry.start();
  url = `http://localhost:${port}`;
  [alice, bob] = await Promise.all([session("alice"), session("bob")]);
  const find = async (name: string) => (await new RegistryClient(url).listAgents()).find((a: RegistryEntry) => a.projectPath === join(home, name));
  await vi.waitUntil(async () => (await find("alice")) && (await find("bob")), { timeout: 10_000, interval: 100 });
  aliceId = (await find("alice"))!.agentId;
}, 20_000);

afterAll(async () => {
  await Promise.all([alice?.close(), bob?.close()]);
  await registry?.stop();
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

describe("the delegation guide", () => {
  it("is a topic of its own, with templates that ask for an answer", async () => {
    const guide = await call(alice, "agent_bridge_guide", { topic: "delegation" });
    for (const template of Object.values(delegationTemplates)) {
      expect(guide).toContain(template);
      // Sent without `expectsResponse`, a template must not read as a notice.
      expect(inferExpectsResponse(template)).toBe(true);
    }
    for (const recipe of ["Solo", "Build and review", "Parallel research", "Fix loop", "Second opinion", "Chain", "Handoff"]) {
      expect(guide).toContain(`**${recipe}**`);
    }
    const all = await call(alice, "agent_bridge_guide", {});
    expect(all).toContain('topic="delegation"');
    expect(all).not.toContain("ROLE: executor");
  });
});

describe("channel_inbox and channel_clear", () => {
  it("offer a pending request only to the session it is addressed to", async () => {
    await send("c-pending");
    expect(await call(alice, "channel_inbox", {})).toContain('"replyTo": "m-c-pending"');
    expect(await call(bob, "channel_inbox", {})).toBe("No pending channel conversations for this client.");
  });

  it("the global view shows another session's thread without a way to answer it", async () => {
    const all = await call(bob, "channel_inbox", { pendingOnly: false });
    expect(all).toContain("for alice c-pending");
    expect(all).not.toContain("replyWith");
  });

  it("do not clear another session's threads", async () => {
    await send("c-info", { expectsResponse: false, requiresAck: false });
    expect(await call(bob, "channel_clear", { scope: "all" })).toContain("Cleared 0 ");
    expect(await call(bob, "channel_clear", { scope: "c-pending" })).toContain("Cleared 0 ");
    expect(await call(alice, "channel_inbox", { pendingOnly: false })).toContain("c-info");
    expect(await call(alice, "channel_clear", { scope: "all" })).toContain("Cleared 1 ");
  });
});

// Last: a new OpenCode greets every session, which would add threads to the tests above.
describe("a Codex bridge next to other programs", () => {
  it("shares its messages with the Codex session of the project only", async () => {
    const reg = new RegistryClient(url);
    const bridge = "client-codex-bridge-shared";
    const registered = await fetch(`${url}/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
      agentId: bridge, agentName: "shared", projectPath: join(home, "shared"), url: "", skills: [], registeredAt: Date.now(),
      entryType: "client", host: localHostName(), clientInfo: { clientName: "codex", clientVersion: "app-server-bridge" },
      }),
    });
    expect(registered.ok).toBe(true);
    // Sent first: the sessions pick it up on the sync that also finds the bridge.
    await send("for-codex", { toAgentId: bridge });
    const programs = ["codex-mcp-client", "opencode", "pi", "antigravity"];
    const sessions = await Promise.all(programs.map((program) => session("shared", program)));
    try {
      const inbox = (i: number) => call(sessions[i], "channel_inbox", { pendingOnly: true });
      await vi.waitUntil(async () => (await inbox(0)).includes("for-codex"), { timeout: 10_000, interval: 100 });
      for (const i of [1, 2, 3]) expect(await inbox(i), programs[i]).not.toContain("for-codex");
      const { acknowledgements } = (await reg.getChannelConversation("for-codex"))!;
      expect(acknowledgements.filter((a) => /opencode|-pi-|antigravity/.test(a.actorId ?? ""))).toEqual([]);
    } finally {
      await Promise.all(sessions.map((s) => s.close()));
    }
  }, 20_000);
});
