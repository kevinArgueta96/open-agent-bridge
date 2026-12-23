// open-agent-bridge broadcast <message> — send to all agents
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient } from "../../client/registry-client.js";
import { A2AClient } from "../../client/a2a-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import type { Task } from "../../types/a2a.js";
import { bridgeFor, type RegistryEntry } from "../../types/messages.js";
import { fail } from "../lib/errors.js";
import { isSession, taskText, withProgress, writable } from "../lib/messages.js";

/** `fetch` only says "fetch failed"; what went wrong is in its cause. */
function reasonOf(err: unknown): string {
  const { message, cause } = err as Error & { cause?: { message?: string; code?: string } };
  return cause?.message || cause?.code || message || String(err);
}

export function registerBroadcastCommand(program: Command): void {
  program
    .command("broadcast <message>")
    .description(
      "Send a message to every healthy agent, whatever its identity. Sessions (Claude Code, Codex…) get it as a notice and their answer is not awaited, but each notice starts a turn, which costs tokens",
    )
    .option("--json", "Output as JSON")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (message: string, options) => {
      const registry = new RegistryClient(options.registryUrl);

      try {
        if (!message.trim()) throw new Error("The message is empty");
        const all = await registry.listAgents({ healthy: true });
        // One message per receiver: two Codex sessions can share a bridge.
        const targets = new Map(writable(all).map((agent) => [(bridgeFor(agent, all) ?? agent).agentId, agent]));
        if (targets.size === 0) console.error(chalk.yellow("No healthy agents to broadcast to"));

        // Everything about a target happens in here, reading its answer too: what
        // one of them breaks must not hide the others, already messaged by then.
        const send = async ([to, agent]: [string, RegistryEntry]) => {
          let result: Task | undefined;
          let error: string | undefined;
          try {
            result = isSession(agent)
              ? await registry.sendToSession(to, message, { expectsResponse: false })
              : await new A2AClient(agent.url).sendTask({ message: { role: "user", parts: [{ type: "text", text: message }] } });
            if (!result?.status) throw new Error("The answer is not an A2A task");
            if (result.status.state === "failed") error = taskText(result) || "The task failed";
          } catch (err) {
            error = reasonOf(err);
          }
          // Not process.exit: it could cut a long JSON short on a pipe.
          if (error !== undefined) process.exitCode = 1;
          if (!options.json) {
            const icon = error === undefined ? chalk.green("✓") : chalk.red("✗");
            // One line per target, also when the reason has several, and as soon as
            // it is known: a slow agent must not hide who already got the message.
            const outcome = error?.replace(/\s+/g, " ").trim() ?? (isSession(agent) ? "sent" : "answered");
            if (process.stderr.isTTY) process.stderr.write("\r\x1b[K"); // the progress line
            console.log(`${icon} ${chalk.cyan(agent.name)} (${agent.agentId})  ${outcome}`);
          }
          return { agent: agent.name, agentId: agent.agentId, status: error === undefined ? "fulfilled" : "rejected", result, error };
        };
        const results = await withProgress(`Broadcasting to ${targets.size} agents…`, Promise.all([...targets].map(send)));
        if (options.json) console.log(JSON.stringify(results, null, 2));
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
