// Runs the compiled `ask` and `delegate` (CI builds before the tests) against a
// real registry on its own port, everything with a temporary HOME.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { RegistryClient } from "../client/registry-client.js";
import { RegistryServer } from "../registry/server.js";
import type { ChannelMessage } from "../types/messages.js";

const CLI = resolve("dist/cli/index.js");
const TTY = "data:text/javascript,process.stderr.isTTY=true";
const realHome = process.env["HOME"];
const home = mkdtempSync(join(tmpdir(), "oab-ask-"));
let server: RegistryServer;
let agent: Server;
let socket: WebSocket;
let url: string;
let registry: RegistryClient;
const agentGot: string[] = [];

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  expect(res.ok).toBe(true);
};
const register = (agentId: string, name: string, extra: object = {}) =>
  post("/agents", {
    agentId, name, projectName: name, projectPath: `/w/${agentId}`, projectType: "node", url: "", wsUrl: "", port: 0,
    card: { skills: [] }, entryType: "client", ...extra,
  });

// The only way these tests start the CLI: always aimed at the test registry.
function run(args: string[], { node = [], onStart, onStderr }: { node?: string[]; onStart?: (child: ChildProcess) => void; onStderr?: (child: ChildProcess, text: string) => void } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [...node, CLI, args[0] as string, "--registry-url", url, ...args.slice(1)], {
      cwd: home,
      env: { PATH: process.env["PATH"], HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    onStart?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; onStderr?.(child, stderr); });
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

/** Messages the registry stored with this text. */
const stored = async (text: string): Promise<ChannelMessage[]> => {
  const threads = await Promise.all((await registry.listChannelConversations()).map((c) => registry.getChannelConversation(c.conversationId)));
  return threads.flatMap((t) => t?.messages ?? []).filter((m) => m.content === text);
};
const arrival = (text: string) => vi.waitUntil(async () => (await stored(text)).length === 1, { timeout: 4_000, interval: 50 });
const answer = async (text: string, content: string) => {
  await arrival(text);
  const [message] = await stored(text);
  await post("/channel/messages", {
    conversationId: message?.conversationId, replyTo: message?.messageId, fromAgentId: message?.toAgentId, toAgentId: "a2a-gateway", kind: "chat", content,
  });
};

beforeAll(async () => {
  process.env["HOME"] = home; // the registry keeps its SQLite there
  // An agent of `oab start`: what it answers depends on the text it gets.
  agent = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const rpc = JSON.parse(raw);
      const text: string = rpc.params.message.parts[0].text;
      agentGot.push(text);
      if (text.startsWith("silence")) return;
      if (text.startsWith("half")) { res.write('{"jsonrpc":'); return; }
      const failed = text.startsWith("fail");
      const result = {
        id: rpc.params.id, history: [],
        status: { state: failed ? "failed" : "completed", ...(failed ? { message: { role: "agent", parts: [{ type: "text", text: "no such skill" }] } } : {}) },
        artifacts: failed ? [] : [{ index: 0, parts: [{ type: "text", text: `skill ${rpc.params.metadata?.skillId}` }] }],
      };
      res.setHeader("Content-Type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  await new Promise<void>((ready) => agent.listen(0, "127.0.0.1", ready));
  const port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => done(free));
    });
  });
  server = new RegistryServer(port, { host: "127.0.0.1" });
  await server.start();
  url = `http://127.0.0.1:${port}`;
  registry = new RegistryClient(url);
  await register("client-on", "shop");
  await register("client-off", "blog");
  await register("client-twin-1", "twin");
  await register("client-twin-2", "twin");
  await register("agent-worker", "worker", {
    entryType: "agent", url: `http://127.0.0.1:${(agent.address() as AddressInfo).port}`, card: { skills: [{ id: "build", tags: [] }] },
  });
  socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((open) => socket.once("open", open));
  const identified = new Promise<void>((done) => socket.on("message", (raw) => { if (JSON.parse(String(raw)).type === "identified") done(); }));
  socket.send(JSON.stringify({ type: "identify", agentId: "client-on" }));
  await identified;
});

afterAll(async () => {
  socket.close();
  agent.closeAllConnections();
  agent.close();
  await server.stop();
  process.env["HOME"] = realHome;
  rmSync(home, { recursive: true, force: true });
});

const DELEGATING = "Delegating to worker (build)...\n";
const OFFLINE = "⚠ blog is not connected right now. It will see the message when it reconnects\n";
const delivered = (id?: string) => `The message was already delivered: sending it again starts another turn. A later answer will not show here. Task: ${id}\n`;

describe.concurrent("ask a session", () => {
  it("prints only the answer", async () => {
    const [res] = await Promise.all([run(["ask", "shop", "q-answer"]), answer("q-answer", "two done")]);
    expect(res).toEqual({ code: 0, stdout: "two done\n", stderr: "" });
  });

  it("warns that it is not connected, and still waits", async () => {
    const [res] = await Promise.all([run(["ask", "blog", "q-offline"]), answer("q-offline", "back")]);
    expect(res).toEqual({ code: 0, stdout: "back\n", stderr: OFFLINE });
  });

  it("shows progress on a terminal, away from the answer", async () => {
    const [res] = await Promise.all([run(["ask", "shop", "q-tty"], { node: ["--import", TTY] }), answer("q-tty", "seen")]);
    expect(res).toMatchObject({ code: 0, stdout: "seen\n" });
    expect(res.stderr).toContain("Waiting for shop [0s]");
  });

  it("gives up after --timeout and says where the message is", async () => {
    const res = await run(["ask", "shop", "q-late", "--timeout", "0.3"]);
    const [message] = await stored("q-late");
    expect(res).toEqual({ code: 1, stdout: "", stderr: `✗ shop did not answer in 0.3s\n  ${delivered(message?.messageId)}` });
  });

  it("says that the session went away while it waited", async () => {
    await register("client-leaving", "leaving");
    const leaving = new WebSocket(`${url.replace("http", "ws")}/ws`);
    await new Promise((open) => leaving.once("open", open));
    const identified = new Promise<void>((done) => leaving.on("message", (raw) => { if (JSON.parse(String(raw)).type === "identified") done(); }));
    leaving.send(JSON.stringify({ type: "identify", agentId: "client-leaving" }));
    await identified;
    const [res] = await Promise.all([run(["ask", "leaving", "q-leaving", "--timeout", "1"]), arrival("q-leaving").then(() => leaving.terminate())]);
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).toContain("✗ leaving did not answer in 1s\n⚠ leaving closed or lost its connection while waiting\n");
  });

  it("--no-wait prints only the task id on stdout", async () => {
    const res = await run(["ask", "blog", "q-nowait", "--no-wait"]);
    const [message] = await stored("q-nowait");
    expect(res).toEqual({ code: 0, stdout: `${message?.messageId}\n`, stderr: OFFLINE });
  });

  it("Ctrl-C exits 130 and says the message was sent", async () => {
    let hit = false;
    const res = await run(["ask", "blog", "q-ctrlc"], {
      onStderr: (child, text) => {
        if (hit || !text.includes("⚠")) return;
        hit = true;
        child.kill("SIGINT");
      },
    });
    const [message] = await stored("q-ctrlc");
    expect(res).toEqual({ code: 130, stdout: "", stderr: OFFLINE + delivered(message?.messageId) });
  });

  it("reports a failed task", async () => {
    const fails = async () => {
      await arrival("q-failed");
      const [message] = await stored("q-failed");
      await post("/channel/acks", { conversationId: message?.conversationId, messageId: message?.messageId, state: "failed", actorId: "client-on", actorType: "client", detail: "quota exceeded" });
    };
    const [res] = await Promise.all([run(["ask", "shop", "q-failed", "--json"]), fails()]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout).status.state).toBe("failed");
    expect(res.stderr).toBe("✗ shop: quota exceeded\n");
  });

  it("takes an answer of several hundred KB whole", async () => {
    const long = "line\n".repeat(80_000).trim();
    const [res] = await Promise.all([run(["ask", "shop", "q-long"]), answer("q-long", long)]);
    expect(res).toEqual({ code: 0, stdout: `${long}\n`, stderr: "" });
  });

  describe("when the registry is slow to take the message", () => {
    // Passes everything on, but keeps the answer to the send.
    const slow = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const got = await fetch(`${url}${req.url}`, { method: req.method, headers: { "Content-Type": "application/json" }, body: body || undefined });
      if (req.method === "POST") slow.emit("taken");
      else res.setHeader("Content-Type", "application/json").end(await got.text());
    });
    let slowUrl: string;
    beforeAll(async () => {
      await new Promise<void>((ready) => slow.listen(0, "127.0.0.1", ready));
      slowUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    });
    afterAll(() => { slow.closeAllConnections(); slow.close(); });

    it("Ctrl-C and the 5 s limit both say it may be there", async () => {
      const limit = await run(["ask", "shop", "q-slow", "--registry-url", slowUrl]);
      expect(limit).toMatchObject({ code: 1, stdout: "" });
      expect(limit.stderr).toContain("The message may have been delivered: check before sending it again");
      expect(await stored("q-slow")).toHaveLength(1);

      const stopped = run(["ask", "shop", "q-slow-c", "--registry-url", slowUrl], { onStart: (child) => slow.once("taken", () => child.kill("SIGINT")) });
      expect(await stopped).toEqual({ code: 130, stdout: "", stderr: "The message may have been delivered to the registry\n" });
    }, 15_000);
  });

  it("--json prints the whole task, also when time runs out", async () => {
    const [ok, late] = await Promise.all([
      run(["ask", "shop", "q-json", "--json"]),
      run(["ask", "shop", "q-json-late", "--json", "--timeout", "0.3"]),
      answer("q-json", "fine"),
    ]);
    expect(ok).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(ok.stdout)).toMatchObject({ status: { state: "completed" }, artifacts: [{ parts: [{ text: "fine" }] }] });
    expect(late.code).toBe(1);
    expect(JSON.parse(late.stdout).status.state).toBe("submitted");
    expect(late.stderr).toContain("did not answer in 0.3s");
  });
});

describe.concurrent("ask sends nothing when", () => {
  it.each([
    ["the timeout is zero", ["shop", "x-zero", "--timeout", "0"], /--timeout must be/],
    ["the timeout is negative", ["shop", "x-neg", "--timeout", "-1"], /--timeout must be/],
    ["the timeout is not a number", ["shop", "x-nan", "--timeout", "5s"], /--timeout must be/],
    ["the timeout overflows a timer", ["worker", "x-big", "--timeout", "2147484"], /--timeout can be up to 2147483 seconds/],
    ["the timeout is more than an agent can take", ["worker", "x-long", "--timeout", "301"], /--timeout can be up to 300 for worker/],
    ["--skill goes to a session", ["shop", "x-skill", "--skill", "build"], /--skill only works with agents/],
    ["--no-wait goes to an agent", ["worker", "x-nowait", "--no-wait"], /--no-wait only works with sessions/],
    ["the name is ambiguous", ["twin", "x-twin"], /matches 2 agents[\s\S]*client-twin-1  twin  \/w\/client-twin-1\n[\s\S]*client-twin-2/],
    ["the agent does not exist", ["nope", "x-nope"], /Agent "nope" not found/],
    ["--relay is used, which is gone", ["shop", "x-relay", "--relay"], /unknown option '--relay'/],
    ["--stream is used, which is gone", ["shop", "x-stream", "--stream"], /unknown option '--stream'/],
    ["the message is empty", ["worker", "  "], /message is empty/],
  ])("%s", async (_case, args, reason) => {
    const res = await run(["ask", ...args]);
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).toMatch(reason);
    expect(await stored(args[1] as string)).toEqual([]);
    expect(agentGot).not.toContain(args[1]);
  });
});

describe.concurrent("agents with a URL", () => {
  it("ask prints the answer and passes the skill", async () => {
    expect(await run(["ask", "worker", "hi", "--skill", "build"])).toEqual({ code: 0, stdout: "skill build\n", stderr: "" });
  });

  it.each(["silence", "half an answer"])("ask stops at --timeout with %s", async (text) => {
    expect(await run(["ask", "worker", text, "--timeout", "0.3"])).toEqual({
      code: 1, stdout: "", stderr: "✗ worker did not answer in 0.3s\n  The message was already sent\n",
    });
  });

  it.each([["ask", "worker", ""], ["delegate", "build", DELEGATING]])("%s sends a failure to stderr and exits 1", async (command, target, notice) => {
    expect(await run([command, target, "fail"])).toEqual({ code: 1, stdout: "", stderr: `${notice}✗ worker: no such skill\n` });
  });

  it("delegate keeps its notice and progress out of stdout", async () => {
    expect(await run(["delegate", "build", "hi"])).toEqual({ code: 0, stdout: "skill build\n", stderr: DELEGATING });
    const tty = await run(["delegate", "build", "hi"], { node: ["--import", TTY] });
    expect(tty.stdout).toBe("skill build\n");
    expect(tty.stderr).toContain("Waiting for worker [0s]");
  });
});
