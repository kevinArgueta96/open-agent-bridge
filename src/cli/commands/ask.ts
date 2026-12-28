// open-agent-bridge ask <agent-id> <message>
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient, RegistryError } from "../../client/registry-client.js";
import { A2AClient } from "../../client/a2a-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import { fail } from "../lib/errors.js";

export function registerAskCommand(program: Command): void {
  program
    .command("ask <agent-id> <message>")
    .description("Send a message/task to a specific agent")
    .option("--skill <id>", "Specific skill to invoke")
    .option("--json", "Output as JSON")
    .option("--stream", "Stream the response")
    .option("--relay", "Send via registry WS relay instead of direct HTTP")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (agentId: string, message: string, options) => {
      const registry = new RegistryClient(options.registryUrl);
      const startTime = Date.now();

      try {
        const entry = await registry.getAgent(agentId).catch(async (err) => {
          if (!(err instanceof RegistryError && err.kind === "not-found")) throw err;
          // Try by name/project
          const all = await registry.listAgents();
          return all.find(
            (a) =>
              a.name.toLowerCase().includes(agentId.toLowerCase()) ||
              a.agentId.startsWith(agentId)
          );
        });

        if (!entry) {
          fail(new Error(`Agent "${agentId}" not found`), options.registryUrl);
        }

        console.error(
          chalk.cyan(`[→ SENDING] `) +
          `${entry.name} (${entry.agentId})` +
          (options.skill ? chalk.dim(` skill: ${options.skill}`) : "") +
          chalk.dim(` — "${message.slice(0, 60)}${message.length > 60 ? "..." : ""}"`)
        );

        // Try registry relay if --relay flag is set
        if (options.relay) {
          try {
            const client = new A2AClient(entry.url);
            const relayResult = await client.sendTaskViaRegistry(
              options.registryUrl,
              entry.agentId,
              {
                fromAgentId: "cli-" + Date.now(),
                message,
                skillId: options.skill,
              }
            );
            const elapsed = Date.now() - startTime;
            if (relayResult.delivered) {
              console.error(
                chalk.green("✓") + " Relayed " +
                chalk.dim(`via ${relayResult.via} (${elapsed}ms)`)
              );
              console.error(
                chalk.yellow(`Note: WS relay delivers async. Use direct HTTP for sync response.`)
              );
              return;
            }
            console.error(`${chalk.yellow("⚠")} WS relay not available, falling back to HTTP`);
          } catch {
            console.error(`${chalk.yellow("⚠")} Relay failed, falling back to direct HTTP`);
          }
        }

        const client = new A2AClient(entry.url);
        const task = await client.sendTask({
          message: {
            role: "user",
            parts: [{ type: "text", text: message }],
          },
          metadata: options.skill ? { skillId: options.skill } : undefined,
        }).catch((err) => fail(new Error(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`), options.registryUrl));

        const elapsed = Date.now() - startTime;
        console.error(
          chalk.green(`[← RESPONSE] `) +
          entry.name +
          chalk.dim(` (${elapsed}ms)`) +
          chalk.dim(` task: ${task.id} state: ${task.status.state}`)
        );

        if (options.json) {
          console.log(JSON.stringify(task, null, 2));
          return;
        }

        const artifact = task.artifacts[0];
        if (artifact) {
          for (const part of artifact.parts) {
            if (part.type === "text") console.log(part.text);
            else if (part.type === "data") console.log(JSON.stringify(part.data, null, 2));
          }
        } else {
          console.log(chalk.yellow(`Task ${task.id} — state: ${task.status.state}`));
        }
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
