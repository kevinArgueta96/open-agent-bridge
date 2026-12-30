// open-agent-bridge mcp — MCP adapter for Claude Code, Codex, Antigravity CLI
import { resolve } from "node:path";
import type { Command } from "commander";
import chalk from "chalk";
import {
  MCP_SERVER_NAME,
  buildMcpServerEntry,
  writeMcpConfig,
  defaultMcpMode,
  type McpConfigMode,
} from "../lib/mcp-config.js";
import { fail } from "../lib/errors.js";
import { defaultRegistryUrl } from "../../client/remote-config.js";

export function registerMcpCommand(program: Command): void {
  const mcp = program.command("mcp").description("MCP adapter — connect oab to Claude Code, Codex, or Antigravity CLI");

  // ── mcp start ─────────────────────────────────────────────────────────────
  mcp
    .command("start")
    .description(
      "Start MCP adapter in stdio mode (used by Claude Code and other MCP clients). " +
      "Auto-starts an embedded registry and local agent if none are running."
    )
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .option("--project <path>", "Project path for client registration (default: cwd)")
    .option("--identity <id>", "Channel namespace — only sessions sharing it see each other (default: global)")
    .option("--no-auto", "Disable auto-start of registry (require manual setup)")
    .action(async (options) => {
      const { McpAgentBridge } = await import("../../mcp/adapter.js");
      const bridge = new McpAgentBridge({
        registryUrl: options.registryUrl,
        auto: options.auto !== false,
        projectPath: options.project ?? process.env["AGENT_BRIDGE_PROJECT"] ?? process.cwd(),
        identity: options.identity ?? process.env["AGENT_BRIDGE_IDENTITY"],
      });
      await bridge.start("stdio");
    });

  // ── mcp server ────────────────────────────────────────────────────────────
  mcp
    .command("server")
    .description("Start MCP adapter as an HTTP/SSE server (for remote MCP clients)")
    .option("-p, --port <number>", "HTTP port", "6000")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (options) => {
      const { McpAgentBridge } = await import("../../mcp/adapter.js");
      const bridge = new McpAgentBridge({
        registryUrl: options.registryUrl,
      });
      console.error(chalk.cyan("[MCP Server] Starting HTTP/SSE MCP server..."));
      await bridge.start("http", parseInt(options.port));
    });

  // ── mcp config ────────────────────────────────────────────────────────────
  mcp
    .command("config")
    .description("Print or write the .mcp.json entry that adds oab to an MCP client")
    .option("--write", "Write (and merge into) .mcp.json in the current directory")
    .option("--identity <id>", "Channel namespace to bake into the config (default: global)")
    .option("--global", "Use the globally-installed binary by name (open-agent-bridge)")
    .option("--local", "Use node + the resolved dist path (no global install needed)")
    .action(async (options) => {
      const projectPath = resolve(process.cwd());
      const mode: McpConfigMode = options.global
        ? "linked"
        : options.local
          ? "local"
          : defaultMcpMode();

      const entry = buildMcpServerEntry({ projectPath, identity: options.identity, mode });
      const json = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: entry } }, null, 2);

      if (options.write) {
        try {
          const { merged } = writeMcpConfig(resolve(".mcp.json"), entry);
          console.log(chalk.green("✓") + ` .mcp.json ${merged ? "updated" : "written"}`);
        } catch (err) {
          fail(err, "");
        }
        console.log(chalk.dim(`  Project:  ${projectPath}`));
        if (options.identity) console.log(chalk.dim(`  Identity: ${options.identity}`));
        console.log(chalk.dim(`  Mode:     ${mode}`));
        console.log(chalk.dim("  Restart Claude Code to pick up the new server"));
      } else {
        console.log(chalk.bold("Add to your .mcp.json:"));
        console.log(json);
        console.log();
        console.log(chalk.dim("Or run: oab mcp config --write"));
        console.log(chalk.dim("Or run: claude mcp add open-agent-bridge -- open-agent-bridge mcp start"));
      }
    });

  // ── mcp status ────────────────────────────────────────────────────────────
  mcp
    .command("status")
    .description("Show what agents and tools would be available to an MCP client right now")
    .option("--registry-url <url>", "Registry URL", defaultRegistryUrl())
    .action(async (options) => {
      const { RegistryClient } = await import("../../client/registry-client.js");
      const client = new RegistryClient(options.registryUrl);

      try {
        const agents = await client.listAgents({ healthy: true });

        if (agents.length === 0) {
          console.log(chalk.yellow("⚠") + " No healthy agents found. Start agents with: oab start <path>");
          return;
        }

        console.log(chalk.bold(`${agents.length} agent(s) connected — MCP tools registered:`));

        const tools = ["list_agents", "message_client_session", "reply", "channel_inbox"];
        console.log(chalk.cyan("  Channel tools:"));
        for (const t of tools) console.log(`    • ${t}`);
        console.log();

        for (const agent of agents) {
          if (agent.entryType === "client") continue;
          console.log(chalk.cyan(`  Agent: ${agent.name}`) + chalk.dim(` (${agent.projectPath})`));
          for (const skill of agent.card.skills) {
            console.log(`    • skill: ${skill.id} — ${skill.description}`);
          }
          console.log();
        }

        console.log(chalk.bold("To connect Claude Code:"));
        console.log(chalk.dim("  oab mcp config --write       # writes .mcp.json"));
        console.log(chalk.dim("  open-agent-bridge mcp start  # or run directly"));
      } catch (err) {
        fail(err, options.registryUrl);
      }
    });
}
