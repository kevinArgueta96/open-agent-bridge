import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRemoteConfig,
  isLoopbackUrl,
  machineKey,
  LOCAL_REGISTRY_URL,
  registryAuthHeaders,
  registryFetch,
  remoteConfigPath,
  resolveRemote,
  writeRemoteConfig,
} from "../client/remote-config.js";
import { defaultRegistryPort, ensureRegistry } from "../cli/lib/runtime.js";

describe("remote registry config", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oab-remote-"));
    env = { XDG_CONFIG_HOME: dir };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("resolves env, then the saved file, then the local registry", () => {
    expect(resolveRemote(env)).toEqual({ registryUrl: LOCAL_REGISTRY_URL, token: undefined });

    writeRemoteConfig({ registryUrl: "https://hub.example/", token: "saved" }, env);
    expect(resolveRemote(env)).toEqual({ registryUrl: "https://hub.example", token: "saved" });

    env.AGENT_BRIDGE_REGISTRY_URL = "http://10.0.0.5:4999";
    expect(resolveRemote(env)).toEqual({ registryUrl: "http://10.0.0.5:4999", token: undefined });

    env.AGENT_BRIDGE_TOKEN = "from-env";
    expect(resolveRemote(env).token).toBe("from-env");

    expect(clearRemoteConfig(env)).toBe(true);
    expect(clearRemoteConfig(env)).toBe(false);
  });

  it("starts the local registry on the port this shell's sessions use", () => {
    expect(defaultRegistryPort(env)).toBe(4999);
    env.AGENT_BRIDGE_REGISTRY_URL = "http://localhost:5199";
    expect(defaultRegistryPort(env)).toBe(5199);
    env.AGENT_BRIDGE_REGISTRY_URL = "http://10.0.0.5:5099"; // another machine's port says nothing about ours
    expect(defaultRegistryPort(env)).toBe(4999);
  });

  it("keeps the saved file private", () => {
    writeRemoteConfig({ registryUrl: "https://hub.example", token: "saved" }, env);
    expect(statSync(remoteConfigPath(env)).mode & 0o777).toBe(0o600);
  });

  it("only sends the saved token to the registry it was saved for", () => {
    writeRemoteConfig({ registryUrl: "https://hub.example", token: "saved" }, env);
    expect(registryAuthHeaders("https://hub.example/agents", env)).toMatchObject({ Authorization: "Bearer saved" });
    expect(registryAuthHeaders("wss://hub.example/ws", env)).toMatchObject({ Authorization: "Bearer saved" });
    expect(registryAuthHeaders("https://elsewhere.example/agents", env)).toEqual({});
    expect(registryAuthHeaders("http://localhost:4999/agents", env)).toEqual({});
  });

  it("presents one stable machine key next to the token, and never without it", () => {
    writeRemoteConfig({ registryUrl: "https://hub.example", token: "saved" }, env);
    const key = registryAuthHeaders("https://hub.example/agents", env)["X-OAB-Machine"];
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain("saved");
    expect(registryAuthHeaders("wss://hub.example/ws", env)["X-OAB-Machine"]).toBe(key);
    expect(machineKey(env)).toBe(key);
    expect(registryAuthHeaders("https://elsewhere.example/agents", env)).toEqual({});
  });

  it("tells loopback from the network", () => {
    expect(isLoopbackUrl("http://localhost:4999")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:4997")).toBe(true);
    expect(isLoopbackUrl("https://hub.example")).toBe(false);
    expect(isLoopbackUrl("http://192.168.1.10:4999")).toBe(false);
  });
});

describe("registry requests", () => {
  const realToken = process.env.AGENT_BRIDGE_TOKEN;
  let server: Server | undefined;
  afterEach(() => {
    if (realToken === undefined) delete process.env.AGENT_BRIDGE_TOKEN;
    else process.env.AGENT_BRIDGE_TOKEN = realToken;
    server?.close();
  });

  it("carry the token and keep the caller's headers", async () => {
    const seen: Array<Record<string, unknown>> = [];
    server = createServer((req, res) => {
      seen.push(req.headers);
      res.end("{}");
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/agents`;

    delete process.env.AGENT_BRIDGE_TOKEN;
    await registryFetch(url, { headers: { "Content-Type": "application/json" } });
    process.env.AGENT_BRIDGE_TOKEN = "t0k";
    await registryFetch(url, { headers: { "Content-Type": "application/json" } });

    expect(seen[0]?.authorization).toBeUndefined();
    expect(seen[1]?.authorization).toBe("Bearer t0k");
    expect(seen[1]?.["content-type"]).toBe("application/json");
  });

  it("never start a local daemon in place of an unreachable remote registry", async () => {
    // .invalid never resolves; a loopback URL here would spawn a real daemon.
    await expect(ensureRegistry({ registryUrl: "http://hub.invalid:4999" })).rejects.toThrow(/Remote registry not reachable/);
  });
});
