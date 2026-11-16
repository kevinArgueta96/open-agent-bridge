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

  it("refuses a non-loopback bind without a token", () => {
    expect(() => new RegistryServer(4996, { host: "0.0.0.0" })).toThrow(/without a token/);
    expect(() => new RegistryServer(4996, { host: "0.0.0.0", token: "s3cret" })).not.toThrow();
  });
});
