// open-agent-bridge health [agent]
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient } from "../../client/registry-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import type { RegistryEntry } from "../../types/messages.js";
import { fail } from "../lib/errors.js";
import { isConnected, isSession, resolveTarget } from "../lib/messages.js";

/** A2AClient.health() has no limit: an agent that accepts the connection and
 *  never answers would hold the command for minutes. The signal also covers
 *  the body, and closes the socket so the process can end. */
async function agentStatus(url: string): Promise<string> {
  const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
  const body = (await res.json()) as { ok: boolean; status?: string };
  return body.status ?? (body.ok ? "alive" : "error");
}

async function check(entry: RegistryEntry) {
  if (isSession(entry)) {
    const reachable = isConnected(entry);
    return { ...entry, liveStatus: reachable ? "connected" : "disconnected", reachable };
  }
  try {
    return { ...entry, liveStatus: await agentStatus(entry.url), reachable: true };
  } catch {
    return { ...entry, liveStatus: "unreachable", reachable: false };
  }
}

export function registerHealthCommand(program: Command): void {
  program
    .command("health [agent]")
    .description("Check health of agents and sessions (all, or one by ID or name)")
    .option("--json", "Output as JSON")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (agent: string | undefined, options) => {
      const registry = new RegistryClient(options.registryUrl);

      try {
        const entries = agent === undefined ? await registry.listAgents() : [await resolveTarget(registry, agent)];
        const results = await Promise.all(entries.map(check));

        if (options.json) {
          console.log(JSON.stringify(results, null, 2));
          return;
        }
        if (results.length === 0) console.log("No agents registered");

        for (const r of results) {
          const icon = r.reachable ? chalk.green("✓") : chalk.red("✗");
          console.log(`${icon} ${chalk.cyan(r.name)} (${r.agentId})`);
          console.log(`  Status: ${r.liveStatus === "disconnected" ? "not connected" : r.liveStatus}`);
          if (!isSession(r)) console.log(`  URL:    ${r.url}`);
        }
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
