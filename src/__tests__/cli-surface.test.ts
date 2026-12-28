// Runs the compiled CLI (CI builds before the tests) with its own HOME, away
// from any real registry: every command here gets an explicit --registry-url.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatHelp } from "../cli/lib/help.js";

const CLI = resolve("dist/cli/index.js");
const COMMANDS = [
  "init", "up", "down", "status", "list", "doctor", "dashboard",
  "claude", "codex", "opencode", "antigravity", "pi",
  "ask", "find", "delegate", "broadcast", "prompt",
  "registry", "remote", "health", "prune", "mcp", "start",
];
const ESC = "\u001b[";

let home: string;
let server: Server;
let live: string; // a registry with one agent that does not answer
let locked: string; // a registry that rejects the token
let down: string;

function run(args: string[], { env = {}, node = [] }: { env?: Record<string, string>; node?: string[] } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [...node, CLI, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "oab-surface-"));
  server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = req.url ?? "";
    if (path.startsWith("/locked")) return json(401, {});
    if (path.startsWith("/agents/")) return json(404, {});
    if (path.startsWith("/codex")) {
      const entry = (agentId: string, clientVersion: string) => ({ agentId, name: agentId, entryType: "client", url: "", projectPath: "/p", projectName: "p", projectType: "x", healthy: true, card: { skills: [] }, clientInfo: { clientName: "codex-mcp-client", clientVersion } });
      const bridge = entry("lone-bridge", "app-server-bridge");
      return json(200, path.startsWith("/codex-pair") ? [bridge, entry("inner", "0.179.0")] : [bridge]);
    }
    // Port 1 refuses: the agent is broken, the registry is fine.
    json(200, [{ agentId: "agent-0123456789abcdef", name: "svc", url: "http://127.0.0.1:1", projectPath: "/p", projectName: "p", projectType: "x", healthy: true, card: { skills: [] } }]);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  live = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  locked = `${live}/locked`;
  down = "http://127.0.0.1:1";
});

afterAll(() => {
  server.close();
  rmSync(home, { recursive: true, force: true });
});

describe("startup", () => {
  it("hides the SQLite warning and only that one", async () => {
    const other = `data:text/javascript,setTimeout(()=>process.emitWarning("something else"))`;
    const { stderr } = await run(["prompt", "show"], { node: ["--import", other] });
    expect(stderr).not.toContain("SQLite");
    expect(stderr).toContain("something else");
  });

  it("NO_COLOR turns every color off, whatever its value", async () => {
    const args = ["list", "--registry-url", live];
    expect((await run(args, { env: { FORCE_COLOR: "1" } })).stdout).toContain(ESC);
    expect((await run(args, { env: { FORCE_COLOR: "1", NO_COLOR: "0" } })).stdout).not.toContain(ESC);
  });
});

describe("oab list", () => {
  it("shows a bridge that is the only entry of its session", async () => {
    const { stdout } = await run(["list", "--registry-url", `${live}/codex`]);
    expect(stdout).toContain("Active agents (1)");
    expect(stdout).toContain("lone-bridge");
    expect(stdout).not.toContain("hidden");
  });

  it("hides a bridge listed next to its session", async () => {
    const { stdout } = await run(["list", "--registry-url", `${live}/codex-pair`]);
    expect(stdout).toContain("ID:      inner");
    expect(stdout).not.toContain("lone-bridge");
    expect(stdout).toContain("1 bridge daemon(s) hidden");
  });
});

describe("oab --help", () => {
  it.each([60, 80])("lists every command in four sections at %i columns", async (columns) => {
    const tty = `data:text/javascript,Object.assign(process.stdout,{isTTY:true,columns:${columns}})`;
    const { stdout } = await run(["--help"], { node: ["--import", tty] });
    const lines = stdout.split("\n");
    expect(lines[0]).toBe("Usage: oab [options] [command]");
    expect(lines.filter((l) => /^\S.*:$/.test(l))).toEqual(["Everyday:", "Agents:", "Messages:", "Registry and maintenance:"]);
    expect(lines.flatMap((l) => /^ {2}(\S+) /.exec(l)?.[1] ?? [])).toEqual(COMMANDS);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(columns);
  });

  it("keeps the full help of each subcommand", async () => {
    const { stdout } = await run(["codex", "start", "--help"]);
    expect(stdout).toContain("Usage: oab codex start [options]");
    expect(stdout).toContain("--app-server-port");
  });

  it("still shows a command nobody grouped", () => {
    const program = new Command("oab").configureHelp({ formatHelp });
    program.command("brand-new").description("Not in any section");
    expect(program.helpInformation()).toMatch(/Other:\n {2}brand-new +Not in any section/);
  });
});

describe("registry errors", () => {
  const queries = [["list"], ["find", "x"], ["health"], ["health", "x"], ["ask", "x", "hi"], ["delegate", "x", "hi"], ["broadcast", "hi"]];

  it.each(queries)("%s %s: says the registry is down on stderr and exits 1", async (...args) => {
    const res = await run([...args.filter(Boolean), "--registry-url", down]);
    expect(res).toEqual({ code: 1, stdout: "", stderr: `✗ Registry is not reachable: ${down}\n  Start it with: oab up --port ${new URL(down).port}\n` });
  });

  it("status says the same and keeps its exit code", async () => {
    const res = await run(["status", "--registry-url", down]);
    expect(res).toEqual({ code: 0, stdout: `✗ Registry is not reachable: ${down}\n  Start it with: oab up --port ${new URL(down).port}\n`, stderr: "" });
  });

  it("does not call a rejected token a registry that is down", async () => {
    const { stderr } = await run(["ask", "x", "hi", "--registry-url", locked]);
    expect(stderr).toContain("rejected this machine's token");
    expect(stderr).not.toContain("oab up");
  });

  it("health says an unknown agent does not exist", async () => {
    const res = await run(["health", "nope", "--registry-url", live]);
    expect(res).toEqual({ code: 1, stdout: "", stderr: '✗ Agent "nope" not found\n' });
  });

  it("blames the agent, by its full id, when only the agent fails", async () => {
    const { code, stderr } = await run(["ask", "svc", "hi", "--registry-url", live]);
    expect(code).toBe(1);
    expect(stderr).toContain("agent-0123456789abcdef");
    expect(stderr).toContain("✗ svc: ");
    expect(stderr).not.toContain("Registry");
  });
});
