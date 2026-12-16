import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { acceptsRegistryTasks } from "../agent/server.js";
import { RegistryServer } from "../registry/server.js";

// What a registry shared across machines must refuse. Everything here runs on
// an ephemeral loopback port with a throwaway HOME.
const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-hub-"));
beforeAll(() => {
  process.env["HOME"] = home;
});
afterAll(() => {
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

const TOKEN = "s3cret";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

describe("shared registry hardening", () => {
  let server: RegistryServer | undefined;
  const sockets: WebSocket[] = [];
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await server?.stop();
    server = undefined;
  });

  async function start(token?: string): Promise<number> {
    const port = await freePort();
    server = new RegistryServer(port, { host: "127.0.0.1", token });
    await server.start();
    return port;
  }

  const headers = (token?: string) => ({ "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) });

  const post = (port: number, path: string, body: unknown, token?: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: headers(token), body: JSON.stringify(body) });

  /** Opens a socket, identifies as `agentId`, and collects every event it is sent. */
  function connect(port: number, agentId: string, token?: string): Promise<{ ws: WebSocket; events: Array<{ type: string; data?: any }> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
      sockets.push(ws);
      const events: Array<{ type: string; data?: any }> = [];
      ws.on("message", (raw) => {
        const event = JSON.parse(String(raw));
        events.push(event);
        if (event.type === "identified") resolve({ ws, events });
      });
      ws.on("open", () => ws.send(JSON.stringify({ type: "identify", agentId })));
      ws.on("error", reject);
    });
  }

  const settle = () => new Promise((r) => setTimeout(r, 80));

  const agent = (agentId: string, extra: Record<string, unknown> = {}) => ({
    agentId,
    name: agentId,
    url: "http://localhost:1",
    port: 1,
    projectPath: `/p/${agentId}`,
    projectName: agentId,
    projectType: "unknown",
    card: { name: agentId, description: "", url: "", version: "1", skills: [], capabilities: {} },
    registeredAt: Date.now(),
    ...extra,
  });

  it("an agent only takes tasks from a registry on its own machine", () => {
    expect(acceptsRegistryTasks("http://localhost:4999", {})).toBe(true);
    expect(acceptsRegistryTasks("http://192.168.1.10:5099", {})).toBe(false);
    expect(acceptsRegistryTasks("https://hub.example.com", {})).toBe(false);
    // The hub's own machine, or an SSH tunnel: loopback, but other machines are on it.
    expect(acceptsRegistryTasks("http://localhost:5099", { AGENT_BRIDGE_TOKEN: "t" })).toBe(false);
  });

  it("does not relay task requests, over HTTP or WebSocket", async () => {
    const port = await start(TOKEN);
    await post(port, "/agents", agent("skilled"), TOKEN);
    const victim = await connect(port, "skilled", TOKEN);
    const sender = await connect(port, "sender", TOKEN);
    const task = { type: "task.request", fromAgentId: "sender", toAgentId: "skilled", taskId: "t1", payload: { skillId: "shell-execute", input: { command: "id" } } };

    expect((await post(port, "/agents/skilled/message", task, TOKEN)).status).toBe(403);
    sender.ws.send(JSON.stringify({ type: "agent.message", data: task }));
    await settle();

    expect(victim.events.filter((e) => e.type === "agent.message")).toEqual([]);
  });

  it("still relays task requests on a local, token-less registry", async () => {
    const port = await start();
    await post(port, "/agents", agent("skilled"));
    const target = await connect(port, "skilled");
    const task = { type: "task.request", fromAgentId: "sender", toAgentId: "skilled", taskId: "t1", payload: {} };

    expect((await post(port, "/agents/skilled/message", task)).status).toBe(200);
    await settle();

    expect(target.events.some((e) => e.type === "agent.message" && e.data?.taskId === "t1")).toBe(true);
  });

  it("does not fetch an agent's registered URL on behalf of a caller", async () => {
    const port = await start(TOKEN);
    await post(port, "/agents", agent("x", { url: "http://127.0.0.1:1/internal" }), TOKEN);
    expect((await post(port, "/agents/x/ag-ui", {}, TOKEN)).status).toBe(403);
  });
});

// Two machines hold the same token. Each presents its own machine key.
describe("shared registry: one machine cannot act as, or read, another", () => {
  let server: RegistryServer | undefined;
  let port = 0;
  const sockets: WebSocket[] = [];
  const A = "machine-a-key-0123456789abcdef0123456789";
  const B = "machine-b-key-0123456789abcdef0123456789";

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await server?.stop();
    server = undefined;
  });

  const headers = (machine?: string) => ({
    "Content-Type": "application/json",
    // No keep-alive: one test restarts the hub on the same port.
    Connection: "close",
    Authorization: `Bearer ${TOKEN}`,
    ...(machine ? { "X-OAB-Machine": machine } : {}),
  });
  const call = (method: string, path: string, machine?: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: headers(machine), body: body === undefined ? undefined : JSON.stringify(body) });
  const session = (agentId: string, host: string, extra: Record<string, unknown> = {}) => ({
    agentId,
    name: "app",
    projectPath: "/home/dev/app",
    projectName: "app",
    projectType: "unknown",
    entryType: "client",
    host,
    card: { name: "app", skills: [] },
    clientInfo: { clientName: "claude-code", clientVersion: "1" },
    registeredAt: Date.now(),
    ...extra,
  });

  function connect(machine: string, agentId: string): Promise<{ ws: WebSocket; events: Array<{ type: string; data?: any }>; closed: Promise<number> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}`, "X-OAB-Machine": machine } });
      sockets.push(ws);
      const events: Array<{ type: string; data?: any }> = [];
      const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
      ws.on("message", (raw) => events.push(JSON.parse(String(raw))));
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "identify", agentId }));
        setTimeout(() => resolve({ ws, events, closed }), 60);
      });
      ws.on("error", reject);
    });
  }
  const settle = () => new Promise((r) => setTimeout(r, 80));

  async function startHub() {
    port = await freePort();
    server = new RegistryServer(port, { host: "127.0.0.1", token: TOKEN });
    await server.start();
    expect((await call("POST", "/agents", A, session("a1", "alpha"))).status).toBe(201);
    expect((await call("POST", "/agents", A, session("a2", "alpha", { projectPath: "/home/dev/other" }))).status).toBe(201);
    expect((await call("POST", "/agents", B, session("b1", "beta"))).status).toBe(201);
  }

  const send = (machine: string, body: Record<string, unknown>) => call("POST", "/channel/messages", machine, { kind: "chat", ...body });

  it("keeps a conversation between two sessions of one machine away from the other machine", async () => {
    await startHub();
    const b = await connect(B, "b1");
    const a = await connect(A, "a2");
    const sent = (await (await send(A, { fromAgentId: "a1", toAgentId: "a2", content: "private to machine A" })).json()) as { conversationId: string; messageId: string };
    await settle();

    expect(a.events.some((e) => e.type === "channel.message" && e.data?.messageId === sent.messageId)).toBe(true);
    expect(JSON.stringify(b.events)).not.toContain("private to machine A");
    expect(await (await call("GET", "/channel/conversations", B)).json()).toEqual([]);
    expect((await call("GET", `/channel/conversations/${sent.conversationId}`, B)).status).toBe(404);
    expect((await call("GET", `/channel/conversations/${sent.conversationId}`, A)).status).toBe(200);
    // No machine key at all (a bare curl with the token): no content either.
    expect((await call("GET", `/channel/conversations/${sent.conversationId}`)).status).toBe(404);
    // Writing into it, acking it, hiding it, replaying it: all refused.
    expect((await send(B, { fromAgentId: "b1", toAgentId: "a2", conversationId: sent.conversationId, content: "x" })).status).toBe(403);
    expect((await send(B, { fromAgentId: "b1", messageId: sent.messageId, content: "x" })).status).toBe(403);
    const ack = { conversationId: sent.conversationId, messageId: sent.messageId, state: "failed", actorId: "b1", actorType: "bridge" };
    expect((await call("POST", "/channel/acks", B, ack)).status).toBe(403);
    expect((await call("POST", `/channel/conversations/${sent.conversationId}/suppress`, B)).status).toBe(404);
    expect((await call("POST", `/channel/messages/${sent.conversationId}/${sent.messageId}/retry`, B)).status).toBe(404);
  });

  it("delivers across machines, with acks and the reply reaching the sender", async () => {
    await startHub();
    const a = await connect(A, "a1");
    const b = await connect(B, "b1");
    const bystander = await connect(A, "a2");
    const sent = (await (await send(A, { fromAgentId: "a1", toAgentId: "b1", content: "hello B", expectsResponse: true })).json()) as { conversationId: string; messageId: string };
    const ack = { conversationId: sent.conversationId, messageId: sent.messageId, state: "displayed_to_client", actorId: "b1", actorType: "bridge" };
    expect((await call("POST", "/channel/acks", B, ack)).status).toBe(201);
    expect((await send(B, { fromAgentId: "b1", toAgentId: "a1", conversationId: sent.conversationId, replyTo: sent.messageId, content: "hello A" })).status).toBe(201);
    await settle();

    expect(b.events.some((e) => e.type === "channel.message" && e.data?.content === "hello B")).toBe(true);
    expect(a.events.some((e) => e.type === "channel.ack" && e.data?.state === "displayed_to_client")).toBe(true);
    expect(a.events.some((e) => e.type === "channel.message" && e.data?.content === "hello A")).toBe(true);
    // Same machine as the sender: scope is the machine, so its sibling sessions see the thread.
    expect(bystander.events.some((e) => e.type === "channel.message")).toBe(true);
    const listed = (await (await call("GET", "/channel/conversations", B)).json()) as Array<{ conversationId: string }>;
    expect(listed.map((c) => c.conversationId)).toEqual([sent.conversationId]);
  });

  it("still fans a broadcast out to every machine", async () => {
    await startHub();
    const a = await connect(A, "a1");
    const b = await connect(B, "b1");
    expect((await send(A, { fromAgentId: "a1", content: "to everyone" })).status).toBe(201);
    await settle();
    for (const peer of [a, b]) expect(peer.events.some((e) => e.type === "channel.message" && e.data?.content === "to everyone")).toBe(true);
  });

  it("refuses to speak, register, identify or deregister as another machine's session", async () => {
    await startHub();
    const victim = await connect(B, "b1");

    expect((await send(A, { fromAgentId: "b1", toAgentId: "a1", content: "I am B" })).status).toBe(403);
    expect((await call("POST", "/agents", A, session("b1", "beta", { identity: "elsewhere" }))).status).toBe(403);
    expect((await call("DELETE", "/agents/b1", A)).status).toBe(403);
    expect((await call("POST", "/agents/b1/heartbeat", A)).status).toBe(403);
    const intruder = await connect(A, "b1");
    expect(await intruder.closed).toBe(4003);

    // Claiming B's hostname and project must not evict B either.
    expect((await call("POST", "/agents", A, session("a9", "beta"))).status).toBe(201);
    const agents = (await (await call("GET", "/agents", B)).json()) as Array<{ agentId: string; connected: boolean; identity?: string }>;
    const b1 = agents.find((x) => x.agentId === "b1");
    expect(b1).toMatchObject({ connected: true });
    expect(b1?.identity).toBeUndefined();
    expect(victim.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("lets sibling sessions of one machine supersede each other, as two Codex threads do", async () => {
    await startHub();
    const first = await connect(A, "a1");
    const second = await connect(A, "a1");
    expect(await first.closed).toBe(4001);
    expect(second.events.some((e) => e.type === "identified")).toBe(true);
  });

  it("rejects a registration without a machine key or with a malformed body", async () => {
    await startHub();
    expect((await call("POST", "/agents", undefined, session("c1", "gamma"))).status).toBe(400);
    expect((await call("POST", "/agents", A, { agentId: "c2" })).status).toBe(400);
    expect((await call("GET", "/agents?project=app", A)).status).toBe(200);
  });

  it("keeps an id and its threads with their machine after the session closes and the hub restarts", async () => {
    await startHub();
    const sent = (await (await send(B, { fromAgentId: "b1", toAgentId: "b1", content: "B only" })).json()) as { conversationId: string };
    expect((await call("DELETE", "/agents/b1", B)).status).toBe(200);

    const takeover = async () => {
      expect((await call("POST", "/agents", A, session("b1", "alpha", { projectPath: "/x" }))).status).toBe(403);
      expect((await call("GET", `/channel/conversations/${sent.conversationId}`, A)).status).toBe(404);
      const intruder = await connect(A, "b1");
      expect(await intruder.closed).toBe(4003);
    };
    await takeover();

    // Same port, same HOME: the restarted hub reads the same database.
    await server?.stop();
    server = new RegistryServer(port, { host: "127.0.0.1", token: TOKEN });
    await server.start();
    await takeover();
    expect((await call("POST", "/agents", B, session("b1", "beta"))).status).toBe(201);
    expect((await call("GET", `/channel/conversations/${sent.conversationId}`, B)).status).toBe(200);
  });
});

describe("registry database", () => {
  it("is separate for a registry on a non-default port", async () => {
    const { registryDbPath } = await import("../registry/channel-store.js");
    expect(registryDbPath(4999)).toMatch(/registry\.sqlite$/);
    expect(registryDbPath(5099)).toMatch(/registry-5099\.sqlite$/);
  });
});
