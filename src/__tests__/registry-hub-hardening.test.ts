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
    expect(acceptsRegistryTasks("http://localhost:4999")).toBe(true);
    expect(acceptsRegistryTasks("http://127.0.0.1:5099")).toBe(true);
    expect(acceptsRegistryTasks("http://192.168.1.37:5099")).toBe(false);
    expect(acceptsRegistryTasks("https://hub.example.com")).toBe(false);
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

describe("registry database", () => {
  it("is separate for a registry on a non-default port", async () => {
    const { registryDbPath } = await import("../registry/channel-store.js");
    expect(registryDbPath(4999)).toMatch(/registry\.sqlite$/);
    expect(registryDbPath(5099)).toMatch(/registry-5099\.sqlite$/);
  });
});
