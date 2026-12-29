// oab ask <agent> <message>
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryClient } from "../../client/registry-client.js";
import { A2AClient } from "../../client/a2a-client.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";
import { bridgeFor } from "../../types/messages.js";
import { fail, reasonOf, reportError } from "../lib/errors.js";
import { isConnected, isSession, resolveTarget, taskText, waitForReply, withProgress } from "../lib/messages.js";

// Node fires a longer timer at once, which would give up right after sending.
const MAX_TIMEOUT_S = 2_147_483;
// An agent answers in the same request, and Node's fetch gives up on one after 300 s.
const MAX_AGENT_TIMEOUT_S = 300;

export function registerAskCommand(program: Command): void {
  program
    .command("ask <agent> <message>")
    .description("Send a message to one session or agent and print its answer")
    .option("--timeout <seconds>", "How long to wait for the answer", "300")
    .option("--no-wait", "Print the task id and do not wait (sessions only)")
    .option("--skill <id>", "Skill to invoke (agents started with oab start only)")
    .option("--json", "Print the whole task as JSON")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (target: string, message: string, options) => {
      const refuse = (reason: string) => fail(new Error(reason), options.registryUrl);
      const seconds = Number(options.timeout);
      // Everything is checked before sending: a sent message starts a turn,
      // which costs tokens and cannot be cancelled.
      if (!(seconds > 0)) refuse("--timeout must be a number of seconds greater than 0");
      if (seconds > MAX_TIMEOUT_S) refuse(`--timeout can be up to ${MAX_TIMEOUT_S} seconds`);
      if (!message.trim()) refuse("The message is empty");

      try {
        const registry = new RegistryClient(options.registryUrl);
        const entry = await resolveTarget(registry, target);
        const session = isSession(entry);
        if (session && options.skill !== undefined) refuse(`--skill only works with agents started with oab start, and ${entry.name} is a session`);
        if (!session && !options.wait) refuse(`--no-wait only works with sessions, and ${entry.name} is an agent that answers in the same request`);
        if (!session && seconds > MAX_AGENT_TIMEOUT_S) refuse(`--timeout can be up to ${MAX_AGENT_TIMEOUT_S} for ${entry.name}, an agent that answers in the same request`);

        const to = session ? (bridgeFor(entry, await registry.listAgents()) ?? entry) : entry;
        // Set before sending: Ctrl-C can come while the registry takes the message.
        let alreadySent = session ? "The message may have been delivered to the registry" : "The message was already sent";
        const onInterrupt = () => {
          if (process.stderr.isTTY) process.stderr.write("\r\x1b[K"); // the progress line
          console.error(alreadySent);
          process.exit(130);
        };
        process.once("SIGINT", onInterrupt);
        const sent = session ? await registry.sendToSession(to.agentId, message) : undefined;
        if (sent) alreadySent = `The message was already delivered: sending it again starts another turn. A later answer will not show here. Task: ${sent.id}`;
        if (sent && !isConnected(to)) {
          console.error(`${chalk.yellow("⚠")} ${entry.name} is not connected right now. It will see the message when it reconnects`);
        }
        if (sent && !options.wait) {
          console.log(options.json ? JSON.stringify(sent, null, 2) : sent.id);
          return;
        }

        const work = sent
          ? waitForReply(registry, to.agentId, sent, seconds * 1000)
          : new A2AClient(entry.url, seconds * 1000).sendTask({
              message: { role: "user", parts: [{ type: "text", text: message }] },
              metadata: options.skill ? { skillId: options.skill } : undefined,
            });
        const task = await withProgress(`Waiting for ${entry.name}`, work)
          .catch((err: Error & { cause?: { code?: string } }) => {
            // The agent ran out of time: by our limit, or by fetch's own at 300 s.
            if (!sent && (err.name === "AbortError" || err.cause?.code === "UND_ERR_HEADERS_TIMEOUT")) return undefined;
            reportError(sent ? err : new Error(`${entry.name}: ${reasonOf(err)}`), options.registryUrl);
            // Names repeat, so say exactly which agent failed.
            console.error(chalk.dim(`  ${sent ? alreadySent : `${entry.agentId}  ${entry.url}`}`));
            process.exit(1);
          })
          .finally(() => process.off("SIGINT", onInterrupt));

        if (options.json && task) console.log(JSON.stringify(task, null, 2));
        const state = task?.status.state;
        if (task && state === "failed") {
          console.error(`${chalk.red("✗")} ${entry.name}: ${taskText(task) || "the task failed and gave no reason"}`);
          process.exitCode = 1;
        } else if (!task || (sent && state !== "completed")) {
          console.error(`${chalk.red("✗")} ${entry.name} did not answer in ${seconds}s`);
          if (sent && isConnected(to)) {
            const now = await registry.listAgents().catch(() => [to]);
            if (!now.some((a) => a.agentId === to.agentId && isConnected(a))) console.error(`${chalk.yellow("⚠")} ${entry.name} closed or lost its connection while waiting`);
          }
          console.error(chalk.dim(`  ${alreadySent}`));
          process.exitCode = 1;
        } else if (!options.json) {
          if (task.artifacts?.length > 0) console.log(taskText(task));
          else console.error(`${chalk.yellow("⚠")} Task ${task.id} — state: ${state}`);
        }
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
