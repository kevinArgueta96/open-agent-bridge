// open-agent-bridge remote set|show|clear — point this machine at a shared registry
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import chalk from "chalk";
import * as p from "@clack/prompts";
import {
  clearRemoteConfig,
  isLoopbackUrl,
  registryFetch,
  remoteConfigPath,
  resolveRemote,
  writeRemoteConfig,
} from "../../client/remote-config.js";
import { RegistryClient } from "../../client/registry-client.js";
import { reportError } from "../lib/errors.js";

/** "ok" | "unauthorized" | "down" — /agents needs the token, /health does not. */
export async function probeRegistry(registryUrl: string): Promise<"ok" | "unauthorized" | "down"> {
  try {
    const res = await registryFetch(`${registryUrl}/agents`);
    return res.status === 401 ? "unauthorized" : res.ok ? "ok" : "down";
  } catch {
    return "down";
  }
}

async function report(registryUrl: string): Promise<void> {
  try {
    await new RegistryClient(registryUrl).listAgents(); // /health would not check the token
    console.log(chalk.green("✓") + " Registry reachable, token accepted");
  } catch (err) {
    reportError(err, registryUrl, console.log); // the state is this command's result
  }
  if (!isLoopbackUrl(registryUrl) && registryUrl.startsWith("http://")) {
    console.log(chalk.yellow("⚠") + " Plain http: the token and every message travel unencrypted. Use https (reverse proxy) or a VPN.");
  }
}

export function registerRemoteCommand(program: Command): void {
  const remote = program.command("remote").description("Use a registry shared with other machines");

  remote
    .command("set <url>")
    .description("Save the shared registry URL and its token for every agent on this machine")
    .option("--token-file <path>", "Read the token from a file instead of prompting")
    .action(async (url: string, options) => {
      try {
        new URL(url);
      } catch {
        console.error(chalk.red("✗") + ` Not a URL: ${url}`);
        process.exit(1);
      }
      let token: string | undefined;
      if (options.tokenFile) token = readFileSync(options.tokenFile, "utf8").trim();
      else if (process.stdin.isTTY) {
        const answer = await p.password({ message: "Registry token (empty for none)" });
        if (p.isCancel(answer)) process.exit(1);
        token = answer.trim();
      } else token = readFileSync(0, "utf8").trim();
      const path = writeRemoteConfig({ registryUrl: url, token: token || undefined });
      console.log(chalk.green("✓") + ` Saved to ${path}`);
      await report(resolveRemote().registryUrl);
      console.log(chalk.dim("  Restart running agents so they connect to it."));
    });

  remote
    .command("show")
    .description("Show the registry in use and whether it accepts this machine")
    .action(async () => {
      const { registryUrl, token } = resolveRemote();
      console.log(`Registry: ${registryUrl}` + chalk.dim(isLoopbackUrl(registryUrl) ? "  (local)" : "  (remote)"));
      console.log(`Token:    ${token ? "set" : "none"}`);
      if (process.env.AGENT_BRIDGE_REGISTRY_URL) console.log(chalk.dim("  URL from $AGENT_BRIDGE_REGISTRY_URL"));
      if (process.env.AGENT_BRIDGE_TOKEN) console.log(chalk.dim("  Token from $AGENT_BRIDGE_TOKEN"));
      await report(registryUrl);
    });

  remote
    .command("clear")
    .description("Go back to the local registry")
    .action(() => {
      const existed = clearRemoteConfig();
      console.log(existed ? chalk.green("✓") + ` Removed ${remoteConfigPath()}` : chalk.dim("No remote registry was saved"));
    });
}
