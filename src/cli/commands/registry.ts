// open-agent-bridge registry start|stop|status
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import { RegistryServer } from "../../registry/server.js";
import { RegistryClient } from "../../client/registry-client.js";
import { startDaemon, stopDaemon, DEFAULT_REGISTRY_PORT } from "../lib/runtime.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";

export function registerRegistryCommand(program: Command): void {
  const registry = program.command("registry").description("Manage the agent registry");

  registry
    .command("start")
    .description("Start the registry server on :4999 (foreground, or --daemon for background)")
    .option("-p, --port <number>", "Port (default: 4999)", parseInt)
    .option("-d, --daemon", "Run detached in the background and return immediately")
    .option("--host <address>", "Address to bind (default: localhost). Any other address requires a token")
    .option("--public-url <url>", "URL other machines reach this registry at (used in A2A agent cards)")
    .option("--token-file <path>", "File holding the shared token clients must present (or set AGENT_BRIDGE_TOKEN)")
    .action(async (options) => {
      const port = options.port ?? DEFAULT_REGISTRY_PORT;
      const host: string | undefined = options.host;
      const token = (options.tokenFile ? readFileSync(options.tokenFile, "utf-8") : process.env["AGENT_BRIDGE_TOKEN"])?.trim() || undefined;

      if (options.daemon) {
        // $AGENT_BRIDGE_TOKEN reaches the daemon through its inherited env.
        const extraArgs = [...(host ? ["--host", host] : []), ...(options.publicUrl ? ["--public-url", options.publicUrl] : []), ...(options.tokenFile ? ["--token-file", resolve(options.tokenFile)] : [])];
        const { alreadyRunning, pid } = await startDaemon({ port, extraArgs });
        if (alreadyRunning) {
          console.log(chalk.green("✓") + ` Registry already running on http://localhost:${port}`);
        } else {
          console.log(chalk.green("✓") + ` Registry daemon started on http://localhost:${port}` + chalk.dim(` (pid ${pid})`));
        }
        return;
      }

      let server: RegistryServer;
      try {
        server = new RegistryServer(port, { host, token, publicUrl: options.publicUrl });
        await server.start();
      } catch (err) {
        console.error(chalk.red("✗") + " " + (err instanceof Error ? err.message : String(err)));
        process.exit(1);
      }
      console.log(chalk.green("✓") + ` Registry running on http://${host ?? "localhost"}:${port}` + (token ? chalk.dim(" (token required)") : ""));
      const stop = async () => { await server.stop(); process.exit(0); };
      process.on("SIGINT", () => void stop());
      process.on("SIGTERM", () => void stop());
      process.on("SIGHUP", () => void stop());
    });

  registry
    .command("stop")
    .description("Stop the background registry daemon")
    .action(async () => {
      const res = await stopDaemon();
      if (res.stopped) {
        console.log(chalk.green("✓") + " Registry stopped");
      } else if (res.reason === "not-running") {
        console.log(chalk.dim("Registry was not running"));
      } else if (res.reason === "stale-pid-cleared") {
        console.log(chalk.yellow("⚠") + " Cleared a stale PID file (process was already gone)");
      } else {
        console.log(chalk.yellow("⚠") + " A registry is running but was not started as a daemon here — stop it where it was launched.");
      }
    });

  registry
    .command("status")
    .description("Show registry health and agent count")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (options) => {
      const client = new RegistryClient(options.registryUrl);
      try {
        const health = await client.health();
        console.log(chalk.green("✓") + " Registry is healthy");
        console.log(`  Agents: ${health.agents}`);
      } catch {
        console.log(chalk.red("✗") + " Registry not available at " + options.registryUrl);
      }
    });
}
