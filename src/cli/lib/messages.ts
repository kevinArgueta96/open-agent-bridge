// Shared by the commands that message agents: who to write to, and the wait
// for a session's answer. A session (Claude Code, Codex, OpenCode…) has no URL:
// it is reached through the registry, and answers when its turn ends.
import { type RegistryClient, RegistryError } from "../../client/registry-client.js";
import type { Task } from "../../types/a2a.js";
import { bridgeFor, type RegistryEntry } from "../../types/messages.js";

export const isSession = (entry: RegistryEntry): boolean => entry.entryType === "client";

/** Whether the session is listening now. Registries that predate `connected`
 *  only report heartbeats. */
export const isConnected = (entry: RegistryEntry): boolean => entry.connected ?? entry.healthy;

/** The agents and sessions a person can write to, as `oab list` shows them:
 *  without the dashboard, nor the bridge of a session that is there itself. */
export function writable(all: RegistryEntry[]): RegistryEntry[] {
  const bridges = new Set(all.map((a) => bridgeFor(a, all)?.agentId));
  return all.filter((a) => a.agentId !== "client-dashboard-ui" && !bridges.has(a.agentId));
}

/** The one agent `target` names: its id, else its exact name, else a part of
 *  either. Never a guess: a message starts a turn, which costs tokens. */
export async function resolveTarget(registry: RegistryClient, target: string): Promise<RegistryEntry> {
  const wanted = target.trim().toLowerCase();
  if (!wanted) throw new Error("Say which agent: its ID or name, as shown by oab list");
  const all = await registry.listAgents();
  const agents = writable(all);
  const names = (a: RegistryEntry) => [a.name, a.projectName].map((n) => n.toLowerCase());
  const matches = [
    all.filter((a) => a.agentId.toLowerCase() === wanted),
    agents.filter((a) => names(a).includes(wanted)),
    agents.filter((a) => a.agentId.toLowerCase().startsWith(wanted) || names(a).some((n) => n.includes(wanted))),
  ].find((found) => found.length > 0);
  if (!matches) throw new Error(`Agent "${target}" not found`);
  if (matches.length > 1) {
    const list = matches.map((a) => `\n  ${a.agentId}  ${a.name}  ${a.projectPath}`).join("");
    throw new Error(`"${target}" matches ${matches.length} agents. Use the ID of one:${list}`);
  }
  return matches[0] as RegistryEntry;
}

/** Text of a finished task: the answer, or the reason it failed. */
export function taskText(task: Task): string {
  const parts = task.artifacts?.[0]?.parts ?? task.status.message?.parts ?? [];
  return parts.map((p) => (p.type === "text" ? p.text : p.type === "data" ? JSON.stringify(p.data, null, 2) : "")).filter(Boolean).join("\n");
}

/** How long the registry may be unreachable before the wait gives up. */
const REGISTRY_GRACE_MS = 10_000;

/** Poll until the session answers. Returns the last state seen if time runs out. */
export async function waitForReply(registry: RegistryClient, agentId: string, sent: Task, timeoutMs: number, pollMs = 200): Promise<Task> {
  const deadline = Date.now() + timeoutMs;
  let task = sent;
  let lastSeen = Date.now();
  while (task.status.state !== "completed" && task.status.state !== "failed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
    try {
      task = await registry.getSessionTask(agentId, sent.id);
      lastSeen = Date.now();
    } catch (err) {
      // The message is stored: a registry restarting must not lose the answer.
      const passing = err instanceof RegistryError && (err.kind === "down" || err.kind === "timeout");
      if (!passing || Date.now() - lastSeen > REGISTRY_GRACE_MS) throw err;
    }
  }
  return task;
}

/** Run `work` with a live line on stderr, only when a person is looking. */
export async function withProgress<T>(text: string, work: Promise<T>): Promise<T> {
  if (!process.stderr.isTTY) return work;
  const start = Date.now();
  const draw = () => process.stderr.write(`\r\x1b[K${text} [${Math.round((Date.now() - start) / 1000)}s]`);
  draw();
  const timer = setInterval(draw, 1_000);
  try {
    return await work;
  } finally {
    clearInterval(timer);
    process.stderr.write("\r\x1b[K");
  }
}
