// open-agent-bridge delegate <skill-id> <message> — find agent with skill and send task
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient } from "../../client/registry-client.js";
import { A2AClient } from "../../client/a2a-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import { fail } from "../lib/errors.js";
import { taskText, withProgress } from "../lib/messages.js";

export function registerDelegateCommand(program: Command): void {
  program
    .command("delegate <skill-id> <message>")
    .description("Delegate a task to the best available agent that has the given skill")
    .option("--json", "Output as JSON")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (skillId: string, message: string, options) => {
      const registry = new RegistryClient(options.registryUrl);

      try {
        const agents = await registry.listAgents({ skill: skillId, healthy: true });

        if (agents.length === 0) {
          fail(new Error(`No healthy agents with skill "${skillId}"`), options.registryUrl);
        }

        const target = agents[0];
        // The command picked the agent, so say which one, even in a pipe.
        if (!options.json) console.error(chalk.dim(`Delegating to ${target.name} (${skillId})...`));

        const client = new A2AClient(target.url);
        const task = await withProgress(`Waiting for ${target.name}`, client.sendTask({
          message: { role: "user", parts: [{ type: "text", text: message }] },
          metadata: { skillId },
        })).catch((err) => fail(new Error(`${target.name}: ${err instanceof Error ? err.message : String(err)}`), options.registryUrl));

        if (options.json) console.log(JSON.stringify(task, null, 2));
        if (task.status.state === "failed") {
          console.error(`${chalk.red("✗")} ${target.name}: ${taskText(task) || "the task failed and gave no reason"}`);
          process.exitCode = 1;
        } else if (!options.json) {
          if (task.artifacts?.length > 0) console.log(taskText(task));
          else console.error(`${chalk.yellow("⚠")} Task ${task.id} — state: ${task.status.state}`);
        }
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
