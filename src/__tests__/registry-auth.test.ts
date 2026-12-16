import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ChannelTransport } from "../client/channel-transport.js";
import { RegistryServer } from "../registry/server.js";
import type { AgentRegistration } from "../types/messages.js";

// The registry keeps its SQLite under $HOME — point it at a throwaway dir so
// the test never touches the user's real registry state.
const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-auth-"));
beforeAll(() => {
  process.env["HOME"] = home;
});
afterAll(() => {
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function wsOpens(port: number, token?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
    ws.on("open", () => {
      ws.close();
      resolve(true);
    });
    ws.on("error", () => resolve(false));
  });
}

describe("registry token", () => {
  let server: RegistryServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  async function start(token?: string): Promise<number> {
    const port = await freePort();
    server = new RegistryServer(port, { host: "127.0.0.1", token });
    await server.start();
    return port;
  }

  it("stays open on loopback when no token is configured", async () => {
    const port = await start();
    expect((await fetch(`http://127.0.0.1:${port}/agents`)).status).toBe(200);
    expect(await wsOpens(port)).toBe(true);
  });

  it("rejects HTTP requests without the right token", async () => {
    const port = await start("s3cret");
    const get = (auth?: string) => fetch(`http://127.0.0.1:${port}/agents`, auth ? { headers: { Authorization: auth } } : {});
    expect((await get()).status).toBe(401);
    expect((await get("Bearer nope")).status).toBe(401);
    expect((await get("s3cret")).status).toBe(401);
    expect((await get("Bearer s3cret")).status).toBe(200);
  });

  it("keeps /health open and drops CORS when a token is set", async () => {
    const port = await start("s3cret");
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rejects WebSocket upgrades without the right token", async () => {
    const port = await start("s3cret");
    expect(await wsOpens(port)).toBe(false);
    expect(await wsOpens(port, "nope")).toBe(false);
    expect(await wsOpens(port, "s3cret")).toBe(true);
  });

  it("carries a message between two machines sharing the registry", async () => {
    const port = await start("s3cret");
    const realToken = process.env["AGENT_BRIDGE_TOKEN"];
    const realHost = process.env["AGENT_BRIDGE_HOST"];
    process.env["AGENT_BRIDGE_TOKEN"] = "s3cret";
    try {
      const transport = new ChannelTransport({ registryUrl: `http://127.0.0.1:${port}` });
      const session = (agentId: string): AgentRegistration =>
        ({
          agentId,
          name: "app",
          url: "",
          wsUrl: "",
          port: 0,
          projectPath: "/home/dev/app",
          projectName: "app",
          projectType: "node",
          card: { name: "app", skills: [] },
          registeredAt: Date.now(),
          entryType: "client",
          clientInfo: { clientName: "claude-code", clientVersion: "1" },
        }) as unknown as AgentRegistration;

      // Same client and project path, two machines: both must stay registered.
      process.env["AGENT_BRIDGE_HOST"] = "laptop";
      await transport.registerClient(session("client-laptop"));
      process.env["AGENT_BRIDGE_HOST"] = "desktop";
      await transport.registerClient(session("client-desktop"));

      const received = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no delivery")), 3000);
        const ws = transport.connectWebSocket({
          agentId: "client-desktop",
          onMessage: (raw) => {
            if (!raw.includes("hello from the laptop")) return;
            clearTimeout(timer);
            ws.close();
            resolve(raw);
          },
          onOpen: () => {
            // identify is sent on open; give the registry a tick to route by it
            setTimeout(() => {
              void transport.postChannelMessage({
                fromAgentId: "client-laptop",
                toAgentId: "client-desktop",
                kind: "chat",
                content: "hello from the laptop",
              });
            }, 50);
          },
        });
      });
      expect(await received).toContain("client-laptop");

      const agents = (await (await fetch(`http://127.0.0.1:${port}/agents`, { headers: { Authorization: "Bearer s3cret" } })).json()) as Array<{ agentId: string; host: string }>;
      expect(agents.map((a) => `${a.agentId}@${a.host}`).sort()).toEqual(["client-desktop@desktop", "client-laptop@laptop"]);
    } finally {
      for (const [key, value] of [["AGENT_BRIDGE_TOKEN", realToken], ["AGENT_BRIDGE_HOST", realHost]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("lets an A2A client message a session and poll for its reply", async () => {
    const port = await start("s3cret");
    const base = `http://127.0.0.1:${port}`;
    const auth = { Authorization: "Bearer s3cret", "Content-Type": "application/json", "X-OAB-Machine": "desktop-machine-key-0123456789abcdef" };
    const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
      fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const rpc = async (method: string, params: unknown, agentId = "client-desktop") =>
      (await (await post(`/a2a/${agentId}`, { jsonrpc: "2.0", id: 1, method, params })).json()) as {
        result?: { kind: string; id: string; contextId: string; status: { state: string; message?: { parts: Array<{ text: string }> } } };
        error?: { code: number };
      };

    await post("/agents", {
      agentId: "client-desktop",
      name: "app",
      projectPath: "/home/dev/app",
      projectName: "app",
      entryType: "client",
      identity: "team",
      host: "desktop",
      card: { name: "app", skills: [] },
      clientInfo: { clientName: "claude-code", clientVersion: "1" },
    });

    // The card is behind the token like everything else, and points back at the hub.
    expect((await fetch(`${base}/a2a/client-desktop/.well-known/agent-card.json`)).status).toBe(401);
    const card = (await (await fetch(`${base}/a2a/client-desktop/.well-known/agent-card.json`, { headers: auth })).json()) as {
      name: string;
      url: string;
      protocolVersion: string;
      securitySchemes?: unknown;
    };
    expect(card).toMatchObject({ name: "app@desktop", url: `${base}/a2a/client-desktop`, protocolVersion: "0.3.0" });
    expect(card.securitySchemes).toBeDefined();

    const sent = await rpc("message/send", { message: { role: "user", parts: [{ kind: "text", text: "What time is it?" }] } });
    expect(sent.result).toMatchObject({ kind: "task", status: { state: "submitted" } });
    const taskId = sent.result?.id as string;

    // What the session receives is an ordinary channel message in its namespace.
    const conversation = (await (await fetch(`${base}/channel/conversations/${sent.result?.contextId}`, { headers: auth })).json()) as {
      messages: Array<{ toAgentId: string; identity: string; expectsResponse: boolean }>;
    };
    expect(conversation.messages[0]).toMatchObject({ toAgentId: "client-desktop", identity: "team", expectsResponse: true });

    // The session answers with its usual reply: a channel message with replyTo.
    await post("/channel/messages", {
      conversationId: sent.result?.contextId,
      replyTo: taskId,
      fromAgentId: "client-desktop",
      toAgentId: "a2a-gateway",
      kind: "chat",
      content: "It is 18:50.",
    });
    const done = await rpc("tasks/get", { id: taskId });
    expect(done.result?.status.state).toBe("completed");
    expect(done.result?.status.message?.parts[0]?.text).toBe("It is 18:50.");

    // Errors: unknown session, another session's task, a non-gateway message, no text, unknown method.
    expect((await rpc("message/send", { message: { parts: [{ kind: "text", text: "hi" }] } }, "nobody")).error?.code).toBe(-32602);
    expect((await rpc("tasks/get", { id: taskId }, "someone-else")).error?.code).toBe(-32000);
    const replyId = ((await (await fetch(`${base}/channel/conversations/${sent.result?.contextId}`, { headers: auth })).json()) as { messages: Array<{ messageId: string }> }).messages[1]?.messageId;
    expect((await rpc("tasks/get", { id: replyId })).error?.code).toBe(-32000);
    expect((await rpc("message/send", { message: { parts: [] } })).error?.code).toBe(-32602);
    expect((await rpc("message/stream", {})).error?.code).toBe(-32601);
  });

  it("refuses a non-loopback bind without a token", () => {
    expect(() => new RegistryServer(4996, { host: "0.0.0.0" })).toThrow(/without a token/);
    expect(() => new RegistryServer(4996, { host: "0.0.0.0", token: "s3cret" })).not.toThrow();
  });
});
