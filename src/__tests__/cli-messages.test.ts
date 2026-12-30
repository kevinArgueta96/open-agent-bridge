import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveTarget, taskText, waitForReply } from "../cli/lib/messages.js";
import { RegistryClient, RegistryError } from "../client/registry-client.js";
import { RegistryServer } from "../registry/server.js";
import type { Task } from "../types/a2a.js";
import { bridgeFor, type RegistryEntry } from "../types/messages.js";

// The registry keeps its SQLite under $HOME: never the real one.
const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-msg-"));
let server: RegistryServer;
let url: string;
let registry: RegistryClient;

const post = async (path: string, body: unknown) =>
  (await fetch(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const register = (agentId: string, name: string, entryType: "client" | "agent" = "client") =>
  post("/agents", { agentId, name, projectName: name, projectPath: `/w/${agentId}`, projectType: "node", url: "", wsUrl: "", port: 0, skills: [], entryType });

beforeAll(async () => {
  process.env["HOME"] = home;
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address() as { port: number };
      probe.close(() => resolve(address.port));
    });
  });
  server = new RegistryServer(port, { host: "127.0.0.1" });
  await server.start();
  url = `http://127.0.0.1:${port}`;
  registry = new RegistryClient(url);
  await register("client-codex-1", "shop");
  await register("client-codex-2", "shop-api");
  await register("client-claude-3", "blog");
  await register("client-claude-4", "blog");
  await register("agent-5", "worker", "agent");
});
afterAll(async () => {
  await server.stop();
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

describe("resolveTarget", () => {
  it.each([
    ["client-codex-2", "client-codex-2"],
    ["shop", "client-codex-1"], // the exact name wins over shop-api
    ["SHOP-A", "client-codex-2"],
    ["agent", "agent-5"],
  ])("%s → %s", async (target, id) => {
    expect((await resolveTarget(registry, target)).agentId).toBe(id);
  });

  it("lists the candidates instead of choosing one", async () => {
    await expect(resolveTarget(registry, "blog")).rejects.toThrow(/matches 2 agents[\s\S]*client-claude-3[\s\S]*client-claude-4/);
    await expect(resolveTarget(registry, "client-codex")).rejects.toThrow(/matches 2 agents/);
  });

  it("rejects an empty or unknown target", async () => {
    await expect(resolveTarget(registry, " ")).rejects.toThrow(/Say which agent/);
    await expect(resolveTarget(registry, "nope")).rejects.toThrow('Agent "nope" not found');
  });
});

describe("messages to a session", () => {
  it("delivers one message and returns the session's answer", async () => {
    const sent = await registry.sendToSession("client-codex-1", "how is it going?");
    const answer = waitForReply(registry, "client-codex-1", sent, 5_000, 20);
    await post("/channel/messages", {
      conversationId: sent.contextId, replyTo: sent.id, fromAgentId: "client-codex-1", toAgentId: "a2a-gateway", kind: "chat", content: "two done",
    });
    const task = await answer;
    expect(task.status.state).toBe("completed");
    expect(taskText(task)).toBe("two done");
    const thread = await registry.getChannelConversation(sent.contextId as string);
    expect(thread?.messages.map((m) => m.content)).toEqual(["how is it going?", "two done"]);
    expect(thread?.messages[0]?.expectsResponse).toBe(true);
  });

  it("sees the answer soon after it is stored", async () => {
    const sent = await registry.sendToSession("client-codex-1", "quick one");
    const answer = waitForReply(registry, "client-codex-1", sent, 5_000);
    await new Promise((r) => setTimeout(r, 50));
    await post("/channel/messages", {
      conversationId: sent.contextId, replyTo: sent.id, fromAgentId: "client-codex-1", toAgentId: "a2a-gateway", kind: "chat", content: "done",
    });
    const stored = Date.now();
    expect((await answer).status.state).toBe("completed");
    expect(Date.now() - stored).toBeLessThan(400);
  });

  it("survives a registry that is away for a few seconds, but not for good", async () => {
    const sent = { id: "t", status: { state: "submitted" } } as Task;
    const down = () => { throw new RegistryError("down", "down"); };
    let polls = 0;
    const back = { getSessionTask: async () => (++polls <= 20 ? down() : { ...sent, status: { state: "completed" } }) } as unknown as RegistryClient;
    vi.useFakeTimers();
    try {
      const answered = waitForReply(back, "a", sent, 60_000);
      await vi.advanceTimersByTimeAsync(6_000);
      expect((await answered).status.state).toBe("completed");
      const lost = waitForReply({ getSessionTask: async () => down() } as unknown as RegistryClient, "a", sent, 60_000).catch((e) => e);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await lost).toBeInstanceOf(RegistryError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the task back unfinished when time runs out", async () => {
    const sent = await registry.sendToSession("client-codex-1", "anyone?");
    expect((await waitForReply(registry, "client-codex-1", sent, 60, 20)).status.state).toBe("submitted");
  });

  it("marks a notice as not needing an answer", async () => {
    const sent = await registry.sendToSession("client-codex-1", "fyi", { expectsResponse: false });
    const thread = await registry.getChannelConversation(sent.contextId as string);
    expect(thread?.messages[0]?.expectsResponse).toBe(false);
  });

  it("turns a gateway error, which comes with HTTP 200, into an error", async () => {
    await expect(registry.sendToSession("agent-5", "hi")).rejects.toMatchObject({ kind: "failed", message: "No such session" });
  });
});

describe("taskText", () => {
  it("reads the reason of a task that brings no artifacts, as other A2A servers send it", () => {
    const task = { id: "t", status: { state: "failed", message: { role: "agent", parts: [{ type: "text", text: "no disk" }] } } };
    expect(taskText(task as unknown as Task)).toBe("no disk");
  });
});

describe("a session with a bridge", () => {
  const entry = (agentId: string, clientName: string, clientVersion: string) =>
    ({ agentId, name: "cx", projectName: "cx", projectPath: "/w/cx", entryType: "client", clientInfo: { clientName, clientVersion } }) as RegistryEntry;
  const inner = entry("client-codex-9", "codex-mcp-client", "0.170");
  const bridge = entry("client-codex-bridge", "codex", "app-server-bridge");
  const listing = (...agents: RegistryEntry[]) => ({ listAgents: async () => agents }) as unknown as RegistryClient;

  it("is one target by name, not two", async () => {
    expect(await resolveTarget(listing(bridge, inner), "cx")).toBe(inner);
    expect(await resolveTarget(listing(bridge), "cx")).toBe(bridge); // alone, it is the session
    expect(await resolveTarget(listing(bridge, inner), "client-codex-bridge")).toBe(bridge);
  });

  it("is written to through its own bridge, not the one of another identity", () => {
    const mine = { ...inner, identity: "ticket-2" };
    const myBridge = { ...bridge, agentId: "client-codex-bridge-2", identity: "ticket-2" };
    expect(bridgeFor(mine, [bridge, inner, mine, myBridge])).toBe(myBridge);
    expect(bridgeFor(mine, [bridge, inner, mine])).toBeUndefined();
  });
});
