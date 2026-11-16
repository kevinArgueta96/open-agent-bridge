import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { RegistryServer } from "../registry/server.js";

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

  it("refuses a non-loopback bind without a token", () => {
    expect(() => new RegistryServer(4996, { host: "0.0.0.0" })).toThrow(/without a token/);
    expect(() => new RegistryServer(4996, { host: "0.0.0.0", token: "s3cret" })).not.toThrow();
  });
});
