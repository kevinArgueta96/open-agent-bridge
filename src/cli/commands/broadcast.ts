// open-agent-bridge broadcast <message> — send to all agents
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient } from "../../client/registry-client.js";
import { A2AClient } from "../../client/a2a-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import { fail } from "../lib/errors.js";

export function registerBroadcastCommand(program: Command): void {
  program
    .command("broadcast <message>")
    .description("Broadcast a message to all healthy registered agents")
    .option("--json", "Output as JSON")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (message: string, options) => {
      const registry = new RegistryClient(options.registryUrl);

      try {
        const agents = await registry.listAgents({ healthy: true });

        if (agents.length === 0) {
          console.log(chalk.yellow("No healthy agents to broadcast to"));
          return;
        }

        if (!options.json) {
          console.log(chalk.dim(`Broadcasting to ${agents.length} agents...`));
        }

        const results = await Promise.allSettled(
          agents.map(async (agent) => {
            const client = new A2AClient(agent.url);
            const task = await client.sendTask({
              message: { role: "user", parts: [{ type: "text", text: message }] },
            });
            return { agentId: agent.agentId, name: agent.name, task };
          })
        );

        const formatted = results.map((r, i) => ({
          agent: agents[i].name,
          agentId: agents[i].agentId,
          status: r.status,
          result: r.status === "fulfilled" ? r.value.task : undefined,
          error: r.status === "rejected" ? String(r.reason) : undefined,
        }));

        if (options.json) {
          console.log(JSON.stringify(formatted, null, 2));
          return;
        }

        for (const r of formatted) {
          const icon = r.status === "fulfilled" ? chalk.green("✓") : chalk.red("✗");
          console.log(`${icon} ${chalk.cyan(r.agent)}`);
        }
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
