/**
 * Which registry this machine talks to, and the token it presents.
 *
 * Resolution, first match wins:
 *   1. an explicit `--registry-url` (handled by the caller)
 *   2. $AGENT_BRIDGE_REGISTRY_URL / $AGENT_BRIDGE_TOKEN
 *   3. ${XDG_CONFIG_HOME:-~/.config}/open-agent-bridge/remote.json  (`oab remote set`)
 *   4. http://localhost:4999, no token
 *
 * Global only, like the prompt template: a repo must not be able to point
 * your agents at someone else's registry.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export const LOCAL_REGISTRY_URL = "http://localhost:4999";

export interface RemoteConfig {
  registryUrl: string;
  token?: string;
}

export function remoteConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "open-agent-bridge", "remote.json");
}

function readRemoteFile(env: NodeJS.ProcessEnv): Partial<RemoteConfig> {
  try {
    const parsed = JSON.parse(readFileSync(remoteConfigPath(env), "utf8")) as Partial<RemoteConfig>;
    return typeof parsed.registryUrl === "string" ? parsed : {};
  } catch {
    return {}; // absent or unreadable → local registry; `oab doctor` reports it
  }
}

const trimUrl = (url: string) => url.trim().replace(/\/+$/, "");

export function resolveRemote(env: NodeJS.ProcessEnv = process.env): RemoteConfig {
  const file = readRemoteFile(env);
  const registryUrl = trimUrl(env.AGENT_BRIDGE_REGISTRY_URL || file.registryUrl || LOCAL_REGISTRY_URL);
  return { registryUrl, token: tokenFor(registryUrl, env) };
}

export function defaultRegistryUrl(env: NodeJS.ProcessEnv = process.env): string {
  return resolveRemote(env).registryUrl;
}

function origin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The token to present to `url`. $AGENT_BRIDGE_TOKEN is the user's explicit
 *  choice for this process; the saved token only ever goes to the registry it
 *  was saved for, so a stray `--registry-url` cannot leak it elsewhere. */
export function tokenFor(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.AGENT_BRIDGE_TOKEN) return env.AGENT_BRIDGE_TOKEN.trim();
  const file = readRemoteFile(env);
  return file.token && file.registryUrl && origin(file.registryUrl) === origin(url) ? file.token : undefined;
}

const machineKeys = new Map<string, string>();

/** This machine's own key for shared registries: generated once, never the
 *  shared token. The registry ties sessions and conversations to it, so another
 *  machine holding the token cannot act as this one's sessions or read their threads. */
export function machineKey(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_BRIDGE_MACHINE_KEY) return env.AGENT_BRIDGE_MACHINE_KEY.trim();
  const path = join(dirname(remoteConfigPath(env)), "machine.key");
  let key = machineKeys.get(path);
  if (key) return key;
  try {
    key = readFileSync(path, "utf-8").trim();
  } catch {
    key = "";
  }
  if (key.length < 32) {
    key = randomBytes(32).toString("hex");
    try {
      mkdirSync(dirname(path), { recursive: true });
      // wx: two sessions starting together must end up with the same key.
      writeFileSync(path, key, { mode: 0o600, flag: "wx" });
    } catch {
      try {
        const existing = readFileSync(path, "utf-8").trim();
        if (existing.length >= 32) key = existing;
      } catch {
        // Unwritable config dir: the key lasts for this process only.
      }
    }
  }
  machineKeys.set(path, key);
  return key;
}

export function registryAuthHeaders(url: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const token = tokenFor(url.replace(/^ws/, "http"), env);
  return token ? { Authorization: `Bearer ${token}`, "X-OAB-Machine": machineKey(env) } : {};
}

/** `fetch` for registry endpoints: adds the token when one applies to the URL. */
export function registryFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...registryAuthHeaders(url) } });
}

export function isLoopbackUrl(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** True when other machines can be on this registry: it is on another host, or
 *  it is reached through loopback but needs a token (the hub's own machine, an
 *  SSH tunnel). Guards that protect a machine from its peers key off this. */
export function isSharedRegistry(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return !isLoopbackUrl(url) || tokenFor(url, env) !== undefined;
}

/** Machine name peers see for this session. Overridable so one machine can
 *  pose as several (tests) or use a friendlier name than its hostname. */
export function localHostName(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_BRIDGE_HOST || hostname();
}

/** What a session id's hash gains on a shared registry, so the same project
 *  path on two machines yields two sessions. Empty for a local registry: ids
 *  that existing local setups and conversations rely on do not change. */
export function machineIdSuffix(registryUrl: string, env: NodeJS.ProcessEnv = process.env): string {
  return isLoopbackUrl(registryUrl) ? "" : `\n${localHostName(env)}`;
}

export function writeRemoteConfig(config: RemoteConfig, env: NodeJS.ProcessEnv = process.env): string {
  const path = remoteConfigPath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...config, registryUrl: trimUrl(config.registryUrl) }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600); // `mode` is ignored when the file already existed
  return path;
}

export function clearRemoteConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = remoteConfigPath(env);
  const existed = existsSync(path);
  rmSync(path, { force: true });
  return existed;
}
