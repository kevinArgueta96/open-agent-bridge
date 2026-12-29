// Build and write the .mcp.json entry that wires open-agent-bridge into an MCP
// client (Claude Code, etc.). Centralized here so `mcp config`, `init`, and the
// launchers all produce identical, correct configs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolveCliEntry, isOnPath } from "./runtime.js";

export const MCP_SERVER_NAME = "open-agent-bridge";

/** `linked` invokes the globally-installed binary by name (works after
 *  `npm i -g .` / `pnpm link --global`). `local` invokes node + the resolved
 *  dist path (works from a built checkout without a global install). */
export type McpConfigMode = "linked" | "local";

export interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface BuildMcpConfigOptions {
  projectPath?: string;
  identity?: string;
  mode?: McpConfigMode;
}

/** Prefer the linked global binary when it's on PATH; otherwise fall back to
 *  node + the local dist entry. */
export function defaultMcpMode(): McpConfigMode {
  return isOnPath("open-agent-bridge") || isOnPath("oab") ? "linked" : "local";
}

/** Name of the global binary to invoke in `linked` mode. */
function linkedBinaryName(): string {
  if (isOnPath("open-agent-bridge")) return "open-agent-bridge";
  if (isOnPath("oab")) return "oab";
  return "open-agent-bridge";
}

export function buildMcpServerEntry(opts: BuildMcpConfigOptions = {}): McpServerEntry {
  const projectPath = resolve(opts.projectPath ?? process.cwd());
  const mode = opts.mode ?? defaultMcpMode();

  const env: Record<string, string> = { AGENT_BRIDGE_PROJECT: projectPath };
  // Only bake in an identity when it's a real, non-default namespace — keeps the
  // common case clean (omitting it falls back to "global" at runtime).
  if (opts.identity && opts.identity !== "global") {
    env.AGENT_BRIDGE_IDENTITY = opts.identity;
  }

  if (mode === "linked") {
    return { command: linkedBinaryName(), args: ["mcp", "start"], env };
  }
  return { command: "node", args: [resolveCliEntry(), "mcp", "start"], env };
}

export function buildMcpConfig(opts: BuildMcpConfigOptions = {}): {
  mcpServers: Record<string, McpServerEntry>;
} {
  return { mcpServers: { [MCP_SERVER_NAME]: buildMcpServerEntry(opts) } };
}

/** Codex ignores .mcp.json — it only loads MCP servers from ~/.codex/config.toml.
 *  Rather than writing TOML ourselves, build the argv for the official
 *  `codex mcp add` CLI so Codex owns its own config format.
 *
 *  That file is GLOBAL, so no env goes there: a pinned AGENT_BRIDGE_PROJECT made
 *  every Codex session in any directory register as the project `oab init` ran
 *  in, and a pinned identity would do the same to the namespace. Codex starts
 *  the adapter in the session's cwd (the right project); a per-project identity
 *  goes in that project's `.codex/config.toml` (writeCodexProjectConfig). */
export function buildCodexMcpAddArgs(entry: McpServerEntry): string[] {
  return ["mcp", "add", MCP_SERVER_NAME, "--", entry.command, ...entry.args];
}

/**
 * Give the MCP client that runs *inside* Codex the same channel identity as the
 * bridge, by declaring it in the project-level `.codex/config.toml`.
 *
 * This is the Codex analogue of writing `.mcp.json` for Claude Code. It cannot
 * be done with an environment variable: Codex builds the environment of its MCP
 * servers from their declaration and does NOT pass its own through, so an
 * `AGENT_BRIDGE_IDENTITY` exported around `codex` never reaches them. Without
 * this the bridge sat in the requested namespace while the inner client stayed
 * in `global`, splitting the pair across the identity hard wall.
 *
 * Project-level, not `~/.codex/config.toml`: identity is a per-project choice,
 * and the user's global Codex config is not ours to rewrite on every launch.
 * Like `oab claude`, an existing declaration is left alone.
 */
export function writeCodexProjectConfig(
  projectPath: string,
  entry: McpServerEntry,
  serverName = MCP_SERVER_NAME,
): { path: string; written: boolean } {
  const path = resolve(projectPath, ".codex", "config.toml");
  const section = `[mcp_servers.${serverName}]`;
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";

  if (existing.includes(section)) return { path, written: false };

  const env = Object.entries(entry.env)
    .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
    .join(", ");
  const block =
    `${section}\n` +
    `command = ${JSON.stringify(entry.command)}\n` +
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]\n` +
    (env ? `env = { ${env} }\n` : "");

  mkdirSync(dirname(path), { recursive: true });
  const separator = existing && !existing.endsWith("\n\n") ? (existing.endsWith("\n") ? "\n" : "\n\n") : "";
  writeFileSync(path, existing + separator + block, "utf-8");
  return { path, written: true };
}

/** Flags that let the MCP client inside Codex reach the same registry as its
 *  bridge. Codex hides its environment from MCP servers unless `env_vars` names
 *  the variable. Flags, not a config file: the choice is only for this run, and
 *  naming the variables keeps the token out of the command line. The command
 *  goes too, because Codex rejects a server without one. */
export function codexConnectionArgs(env: NodeJS.ProcessEnv): string[] {
  const names = ["AGENT_BRIDGE_REGISTRY_URL", "AGENT_BRIDGE_TOKEN", "AGENT_BRIDGE_MACHINE_KEY", "AGENT_BRIDGE_HOST"].filter((n) => env[n]);
  if (names.length === 0) return [];
  const { command, args } = buildMcpServerEntry();
  return Object.entries({ command, args, env_vars: names }).flatMap(([key, value]) => ["-c", `mcp_servers.${MCP_SERVER_NAME}.${key}=${JSON.stringify(value)}`]);
}

interface McpConfigFile {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read an existing .mcp.json. Throws on anything we could not merge into, so
 *  no caller ever replaces a file holding the user's other MCP servers. */
export function readMcpConfig(path: string): McpConfigFile {
  const reject = (why: string) => new Error(`${path} ${why}\n  The file was not changed. Fix it by hand, then run this again.`);
  let root: unknown;
  try {
    const text = readFileSync(path, "utf-8").replace(/^\uFEFF/, "").trim();
    root = text ? JSON.parse(text) : {}; // an empty file has nothing to lose
  } catch (err) {
    throw reject(err instanceof SyntaxError ? "is not valid JSON" : `could not be read: ${(err as Error).message}`);
  }
  if (!isObject(root)) throw reject("is not a JSON object");
  if (!isObject(root.mcpServers ?? {})) throw reject('has an "mcpServers" that is not an object');
  return root;
}

/** Merge the open-agent-bridge entry into an existing .mcp.json without
 *  clobbering other MCP servers. Returns whether an existing file was merged.
 *  Throws, without writing, if the existing file cannot be merged into. */
export function writeMcpConfig(targetPath: string, entry: McpServerEntry): { merged: boolean } {
  const merged = existsSync(targetPath);
  const root = merged ? readMcpConfig(targetPath) : {};
  root.mcpServers = { ...root.mcpServers, [MCP_SERVER_NAME]: entry };

  writeFileSync(targetPath, JSON.stringify(root, null, 2) + "\n", "utf-8");
  return { merged };
}
