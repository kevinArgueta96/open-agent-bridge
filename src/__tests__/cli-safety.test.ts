// Commands driven through commander: what they print, their exit code, and that
// they never hang. Free ports and a temporary HOME only, never the real registry.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerInitCommand } from "../cli/commands/init.js";
import { registerLaunchCommand } from "../cli/commands/launch.js";
import { registerMcpCommand } from "../cli/commands/mcp.js";
import { registerPruneCommand } from "../cli/commands/prune.js";
import { registerUpCommand } from "../cli/commands/up.js";
import { describeError } from "../cli/lib/errors.js";
import { startDaemon, stopDaemon } from "../cli/lib/runtime.js";
import { RegistryClient } from "../client/registry-client.js";

const realHome = process.env["HOME"];
const realCwd = process.cwd();
let dir: string;
let stdout: string;
let stderr: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oab-safety-"));
  process.env["HOME"] = dir;
  process.chdir(dir);
  stdout = "";
  stderr = "";
  vi.spyOn(console, "log").mockImplementation((...a) => {
    stdout += `${a.join(" ")}\n`;
  });
  vi.spyOn(console, "error").mockImplementation((...a) => {
    stderr += `${a.join(" ")}\n`;
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(realCwd);
  process.env["HOME"] = realHome;
  rmSync(dir, { recursive: true, force: true });
});

function run(register: (program: Command) => void, ...args: string[]): Promise<unknown> {
  const program = new Command();
  register(program);
  return program.parseAsync(args, { from: "user" });
}

async function listen(server: Server | ReturnType<typeof createTcpServer>): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("prune with an empty target", () => {
  it.each([[[""]], [["  "]], [["demo", ""]]])("refuses %j before asking the registry anything", async (targets) => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.setHeader("content-type", "application/json");
      res.end("[]");
    });
    const url = await listen(server);
    await expect(run(registerPruneCommand, "prune", ...targets, "-y", "--registry-url", url)).rejects.toThrow("exit 1");
    server.close();
    expect(stderr).toContain("✗ Empty target");
    expect(stdout).toBe("");
    expect(requests).toBe(0);
  });
});

describe("an .mcp.json that is not strict JSON", () => {
  const content = '{\n  // mine\n  "mcpServers": { "other": { "command": "foo" } }\n}';

  // Port 1 never answers: if a command got past the check it would fail differently.
  it.each([
    ["mcp config --write", registerMcpCommand, ["mcp", "config", "--write", "--local"]],
    ["init", registerInitCommand, ["init", "-y", "--mode", "local", "--port", "1"]],
    ["claude", registerLaunchCommand, ["claude", "--port", "1"]],
  ])("%s reports it, exits 1 and leaves it alone", async (_name, register, args) => {
    writeFileSync(".mcp.json", content);
    await expect(run(register, ...args)).rejects.toThrow("exit 1");
    expect(stderr).toMatch(/^✗ .*\.mcp\.json is not valid JSON\n {2}\S/);
    expect(readFileSync(".mcp.json", "utf-8")).toBe(content);
  });
});

describe("registry errors", () => {
  it.each([
    ["mcp status", registerMcpCommand, ["mcp", "status"]],
    ["prune", registerPruneCommand, ["prune"]],
  ])("%s does not call a rejected token a registry that is down", async (_name, register, args) => {
    const server = createServer((_req, res) => res.writeHead(401).end());
    const url = await listen(server);
    await expect(run(register, ...args, "--registry-url", url)).rejects.toThrow("exit 1");
    server.close();
    expect(stderr).toContain("✗ Registry rejected this machine's token");
    expect(stderr).not.toContain("oab up");
  });

  it.each([200, 500])("does not take any JSON answer for a registry (HTTP %i)", async (status) => {
    const server = createServer((_req, res) => res.writeHead(status, { "content-type": "application/json" }).end("{}"));
    const client = new RegistryClient(await listen(server));
    await expect(client.health()).rejects.toMatchObject({ kind: "failed" });
    expect(await client.isAvailable()).toBe(false);
    server.close();
  });

  it("says how to start a registry that is down", async () => {
    const server = createServer();
    const url = await listen(server);
    await new Promise((res) => server.close(res));
    const err = await new RegistryClient(url).listAgents().catch((e: unknown) => e);
    expect(describeError(err, url)).toEqual({ message: `Registry is not reachable: ${url}`, hint: `Start it with: oab up --port ${new URL(url).port}` });
    expect(describeError(err, "http://localhost:4999").hint).toBe("Start it with: oab up");
    expect(describeError(err, "http://10.0.0.9:4999").hint).toMatch(/shared registry/);
    process.env.AGENT_BRIDGE_TOKEN = "t";
    try {
      expect(describeError(err, "http://127.0.0.1:4777").hint).toMatch(/shared registry/);
    } finally {
      delete process.env.AGENT_BRIDGE_TOKEN;
    }
  });
});

describe("a port that accepts the connection and never answers", () => {
  it("does not hang status, up or down", async () => {
    const server = createTcpServer(() => {});
    const url = await listen(server);
    const port = Number(new URL(url).port);
    const timed = async (work: Promise<unknown>) => {
      const start = Date.now();
      await work.catch(() => {});
      return Date.now() - start;
    };
    const [status, up, down] = await Promise.all([
      timed(run(registerUpCommand, "status", "--registry-url", url)),
      // The daemon it spawns cannot start (there is no compiled CLI next to src).
      timed(startDaemon({ cwd: dir, port, registryUrl: url })),
      timed(stopDaemon({ cwd: join(dir, "elsewhere"), port, registryUrl: url })),
    ]);
    server.close();
    expect(status).toBeLessThan(7_000);
    expect(down).toBeLessThan(7_000);
    expect(up).toBeLessThan(22_000);
  }, 30_000);
});
