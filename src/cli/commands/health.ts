// open-agent-bridge health [agent-id]
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient, RegistryError } from "../../client/registry-client.js";
import { A2AClient } from "../../client/a2a-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import { fail } from "../lib/errors.js";

export function registerHealthCommand(program: Command): void {
  program
    .command("health [agent-id]")
    .description("Check health of agents (all or a specific one)")
    .option("--json", "Output as JSON")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (agentId: string | undefined, options) => {
      const registry = new RegistryClient(options.registryUrl);

      try {
        const agents = agentId
          ? [await registry.getAgent(agentId)]
          : await registry.listAgents();

        const results = await Promise.all(
          agents.map(async (agent) => {
            try {
              const client = new A2AClient(agent.url);
              const health = await client.health();
              return { ...agent, liveStatus: health.status, reachable: true };
            } catch {
              return { ...agent, liveStatus: "unreachable", reachable: false };
            }
          })
        );

        if (options.json) {
          console.log(JSON.stringify(results, null, 2));
          return;
        }

        for (const r of results) {
          const icon = r.reachable ? chalk.green("✓") : chalk.red("✗");
          console.log(`${icon} ${chalk.cyan(r.name)} (${r.agentId})`);
          console.log(`  Status: ${r.liveStatus}`);
          console.log(`  URL:    ${r.url}`);
        }
      } catch (err) {
        const missing = err instanceof RegistryError && err.kind === "not-found";
        fail(missing ? new Error(`Agent "${agentId}" not found`) : err, options.registryUrl);
      }
    });
}
