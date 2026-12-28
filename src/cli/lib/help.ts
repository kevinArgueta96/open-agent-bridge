// `oab --help`: commands in sections. commander 13 has no command groups.
import { type Command, Help } from "commander";

/** Short texts for this list only; `oab <command> --help` keeps the full description. */
const SECTIONS: Record<string, Record<string, string>> = {
  Everyday: {
    init: "Set up this project",
    up: "Start the registry in the background",
    down: "Stop the background registry",
    status: "Show the registry and this project",
    list: "List active sessions",
    doctor: "Check the environment",
    dashboard: "Open the dashboard in your browser",
  },
  Agents: {
    claude: "Launch Claude Code",
    codex: "Codex bridge and tmux tools",
    opencode: "Install the OpenCode plugin",
    antigravity: "Install the Antigravity plugin",
    pi: "Install the pi extension",
  },
  Messages: {
    ask: "Send a message to one agent",
    find: "Find agents by skill or project",
    delegate: "Send a task to an agent with a skill",
    broadcast: "Send a message to every healthy agent",
    prompt: "Customize the incoming message prompt",
  },
  "Registry and maintenance": {
    registry: "Run or stop the registry server",
    remote: "Use a registry shared with other machines",
    health: "Check agents that serve HTTP",
    prune: "Remove dead sessions",
    mcp: "MCP adapter and .mcp.json",
    start: "Start an agent server for a project",
  },
};

export function formatHelp(cmd: Command, helper: Help): string {
  // Subcommands inherit this configuration; theirs is commander's own help.
  if (cmd.parent) return Help.prototype.formatHelp.call(helper, cmd, helper);

  // commander adds an implicit `help` command, which is not in cmd.commands.
  const pending = new Map(
    helper.visibleCommands(cmd).filter((c) => cmd.commands.includes(c)).map((c) => [c.name(), c.description()]),
  );
  const width = Math.max(...[...pending.keys()].map((name) => name.length)) + 2;
  const out = [`Usage: ${helper.commandUsage(cmd)}`, "", helper.commandDescription(cmd), ""];
  const section = (title: string, items: [string, string][]) => {
    if (items.length === 0) return;
    out.push(`${title}:`, ...items.map(([name, text]) => helper.formatItem(name, width, text, helper)), "");
  };

  for (const [title, texts] of Object.entries(SECTIONS)) {
    section(title, Object.entries(texts).filter(([name]) => pending.delete(name)));
  }
  section("Other", [...pending]); // nobody grouped these yet
  out.push("Run `oab <command> --help` for its options.", "Run `oab --version` for the version.", "");
  return out.join("\n");
}
