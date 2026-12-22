import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverViaClaudeInboxSocket } from "../client/claude-inbox-socket.js";
import plugin from "../client/opencode-plugin/agent-bridge.js";

// The plugin's socket lives under a temp XDG_RUNTIME_DIR, never the real one.
let runtime: string;
beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "oab-oc1-"));
  vi.stubEnv("XDG_RUNTIME_DIR", runtime);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(runtime, { recursive: true, force: true });
});

/** Loads the OpenCode 1 plugin over a stub with the shape of the SDK's v1 client. */
async function load(initial: Array<{ id: string }>, messages: unknown[] = []) {
  const sessions = [...initial];
  const session = {
    get: vi.fn(async ({ path }: { path: { id: string } }) => ({ data: sessions.find((s) => s.id === path.id) })),
    list: vi.fn(async () => ({ data: sessions })),
    create: vi.fn(async () => {
      sessions.push(at("created", 99));
      return { data: { id: "created" } };
    }),
    messages: vi.fn(async () => ({ data: messages })),
    promptAsync: vi.fn(async (_options: unknown) => ({ data: undefined })),
  };
  const hooks = await plugin.server({ directory: "/p", client: { session } });
  const dir = join(runtime, "open-agent-bridge");
  const socketPath = join(dir, readdirSync(dir)[0]!);
  const send = () => deliverViaClaudeInboxSocket("hi", { socketPath });
  return { session, hooks, send };
}

const promptFor = (id: string) => ({ path: { id }, body: { parts: [{ type: "text", text: "hi" }] }, throwOnError: true });
const at = (id: string, updated: number, extra = {}) => ({ id, directory: "/p", time: { updated }, ...extra });

describe("OpenCode 1 plugin (issue #14)", () => {
  it("starts a turn in the active session", async () => {
    const { session, hooks, send } = await load([at("ses_active", 1), at("newer", 2)]);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_active" } } });
    await send();
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledWith(promptFor("ses_active")));
    expect(session.list).not.toHaveBeenCalled();
  });

  it("goes to the user's session when the last event came from a subagent's", async () => {
    const { session, hooks, send } = await load([at("main", 1), at("subagent", 2, { parentID: "main" }), at("other", 3)]);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "subagent" } } });
    await send();
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledWith(promptFor("main")));
  });

  it("stays in the active session when another one is renamed or deleted", async () => {
    const { session, hooks, send } = await load([at("mine", 1), at("renamed", 2)]);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "mine" } } });
    await hooks.event({ event: { type: "session.updated", properties: { info: { id: "renamed" } } } });
    await hooks.event({ event: { type: "session.deleted", properties: { info: { id: "gone" } } } });
    await send();
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledWith(promptFor("mine")));
  });

  it("keeps the agent and model the user last picked, so a plan session stays read-only", async () => {
    const model = { providerID: "p", modelID: "m" };
    const { session, send } = await load(
      [at("s", 1)],
      [{ info: { role: "user", agent: "build" } }, { info: { role: "user", agent: "plan", model } }, { info: { role: "assistant" } }],
    );
    await send();
    await vi.waitFor(() =>
      expect(session.promptAsync).toHaveBeenCalledWith(expect.objectContaining({ body: { agent: "plan", model, parts: [{ type: "text", text: "hi" }] } })),
    );
  });

  it("opens one session for two messages arriving together", async () => {
    const { session, send } = await load([]);
    await Promise.all([send(), send()]);
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledTimes(2));
    expect(session.create).toHaveBeenCalledTimes(1);
  });

  it("falls back when the active session was deleted", async () => {
    const { session, hooks, send } = await load([at("left", 1)]);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "gone" } } });
    await send();
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledWith(promptFor("left")));
  });

  it("falls back to this project's most recent session, not a subagent's", async () => {
    const { session, send } = await load([
      at("elsewhere", 9, { directory: "/other" }),
      at("subagent", 8, { parentID: "newest" }),
      at("oldest", 1),
      at("newest", 5),
    ]);
    await send();
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledWith(promptFor("newest")));
  });

  it("opens a session when the project has none", async () => {
    const { session, send } = await load([]);
    await send();
    await vi.waitFor(() => expect(session.promptAsync).toHaveBeenCalledWith(promptFor("created")));
  });

  it("reports a rejected prompt instead of losing it silently", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { session, send } = await load([at("s", 1)]);
    session.promptAsync.mockRejectedValue({ name: "NotFoundError" });
    await send();
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/could not deliver.*NotFoundError/)));
  });
});
