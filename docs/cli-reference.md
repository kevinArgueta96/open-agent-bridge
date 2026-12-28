# CLI reference — open-agent-bridge

> 🌐 **English** · [Español](./cli-reference.es.md)

Complete reference for the `open-agent-bridge` command-line interface: the local communication hub between AI agents (Claude Code, Codex, OpenCode, pi, Antigravity) over MCP + WebSocket.

> The binary is called `open-agent-bridge`, with the short alias **`oab`** (they are identical). This reference uses `oab`. In contributor mode (no global install) the equivalent is `pnpm run dev -- <command>`.

---

## Table of contents

- [Installation](#installation)
- [Quick start](#quick-start)
- [Concepts](#concepts)
- [Setup and lifecycle commands](#setup-and-lifecycle-commands)
  - [`init`](#init) · [`up`](#up) · [`down`](#down) · [`status`](#status) · [`claude`](#claude) · [`doctor`](#doctor) · [`prompt`](#prompt) · [`remote`](#remote)
- [Registry](#registry)
  - [`registry start`](#registry-start) · [`registry stop`](#registry-stop) · [`registry status`](#registry-status)
- [MCP](#mcp)
  - [`mcp config`](#mcp-config) · [`mcp start`](#mcp-start) · [`mcp server`](#mcp-server) · [`mcp status`](#mcp-status)
- [Agents and messaging](#agents-and-messaging)
  - [`start`](#start) · [`list`](#list) · [`health`](#health) · [`ask`](#ask) · [`find`](#find) · [`delegate`](#delegate) · [`broadcast`](#broadcast) · [`prune`](#prune)
- [Client integrations](#client-integrations)
  - [Native delivery per client](#native-delivery-per-client) · [`codex`](#codex) · [`opencode`](#opencode) · [`pi`](#pi) · [`antigravity`](#antigravity)
- [`dashboard`](#dashboard)
- [Environment variables](#environment-variables)
- [Files and state](#files-and-state)
- [Ports](#ports)
- [Common recipes](#common-recipes)
- [Troubleshooting](#troubleshooting)

---

## Installation

Puts `oab` / `open-agent-bridge` on your PATH from a cloned repo (it is not published to npm yet).

```bash
# Route A — from scratch
git clone <repo-url> && cd open-agent-bridge
bash bin/install.sh          # pnpm install + build:all + npm install -g .
oab doctor

# Route B — repo already cloned
cd open-agent-bridge
pnpm install && pnpm run build:all && npm install -g .
```

`bin/install.sh` checks that `oab` ends up on your PATH; if it does not, it prints the `export PATH=...` line and which rc file to add it to. **Updating:** `git pull && pnpm install && pnpm run build:all && npm install -g .`. Prerequisites: Node ≥ 22, pnpm ≥ 9, git. See the details in the [README](../README.md).

---

## Quick start

```bash
cd /path/to/your/project
oab init                     # wizard: identity + clients → .mcp.json + registry + plugins
claude                       # or codex / opencode / pi / agy: messages arrive as a new turn in the live session
oab doctor                   # confirms native delivery for each client
oab status                   # hub status
oab down                     # shuts the registry down when you are done
```

---

## Concepts

| Concept | What it is |
| :--- | :--- |
| **Registry** | Central HTTP + WebSocket hub on `:4999`. Discovers agents, relays messages, persists conversations (SQLite). Every client connects to it. |
| **Identity** | Channel namespace (`--identity`, default `global`). Sessions only see peers that share the same identity — a hard wall for isolating concurrent tickets/agents. |
| **`.mcp.json`** | Config that tells an MCP client (e.g. Claude Code) how to launch the bridge adapter. `oab` generates/merges it with the identity injected. |
| **Daemon** | The registry can run in the background (`oab up`), with PID + port persisted in `.open-agent-bridge/registry.json`. No dedicated terminal. |
| **`.mcp.json` mode** | `linked` = invokes the binary by name (`open-agent-bridge`, requires a global install). `local` = `node <dist>/cli/index.js`. Auto-detected from the PATH. |

---

## Setup and lifecycle commands

### `init`

Sets up a project in a single step: detects the cwd, asks for the identity and the clients (interactive wizard with `@clack/prompts`), writes/merges `.mcp.json`, starts the registry as a daemon, installs each client's piece by reusing its installers (OpenCode → `opencode install-plugin --project <project>`; pi → `pi install-extension`; Antigravity → `antigravity install-plugin`), registers the MCP in **Codex** via `codex mcp add` (Codex ignores `.mcp.json` — it only loads servers from `~/.codex/config.toml`; the registration is idempotent: it runs `remove` before `add`), and prints the next steps per client: plain `claude`, `codex`, `opencode`, `pi` and `agy`.

`~/.codex/config.toml` is **global**, so only the command goes there, with no project or identity: Codex starts the adapter in each session's directory, which already identifies the project. An identity other than `global` is written to the project's `.codex/config.toml` (Codex reads it if the project is *trusted*). Earlier versions pinned `AGENT_BRIDGE_PROJECT` in the global config and every Codex session ended up registered as that project: `oab doctor` detects it, and running `oab init --client codex` again rewrites it.

```
oab init [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--identity <id>` | `global` | Channel namespace. Goes into `.mcp.json` and, with Codex, into the project's `.codex/config.toml`. |
| `--client <name>` | `[]` | Client to configure: `claude\|codex\|opencode\|antigravity\|pi`. Repeatable or comma-separated. |
| `--project <path>` | cwd | Project to operate on. |
| `-p, --port <number>` | `4999`, or the port of a local `$AGENT_BRIDGE_REGISTRY_URL` | Registry port. |
| `--mode <mode>` | auto | `.mcp.json` mode: `linked` or `local`. Auto: `linked` if `oab` is on the PATH. |
| `-y, --yes` | — | Non-interactive: uses flags/defaults without asking (CI/scripting). |

```bash
oab init                                       # interactive wizard
oab init --yes --identity dev --client claude  # non-interactive
oab init --yes --client claude,codex --identity ticket-42
oab init --yes --client opencode,pi,antigravity  # installs the OpenCode plugin, the pi extension and the agy plugin
```

### `up`

Starts the registry in the background (idempotent, *health-first*: reuses one that is already running). Persists `{pid, port}` in `.open-agent-bridge/registry.json`.

```
oab up [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `-p, --port <number>` | `4999`, or the port of a local `$AGENT_BRIDGE_REGISTRY_URL` | Registry port. |

```bash
oab up
oab up --port 4998
```

### `down`

Stops the background registry. Reads the persisted port, sends `SIGTERM` (with a `SIGKILL` fallback) and cleans up the meta file. If the recorded PID is dead or belongs to another program, it only cleans up the stale file. If there is a running registry that was **not** started as a daemon here, it reports it without killing it.

```bash
oab down
```

### `status`

Shows the registry's health, the number of connected agents, the daemon PID (if applicable) and whether `.mcp.json` is present.

```
oab status [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | URL of the registry to query. |

### `claude`

Optional shortcut — with Claude Code ≥ 2.1.224, plain `claude` is enough in a project with `.mcp.json` (or the plugin). Launches Claude Code fully wired in one command: makes sure the registry is up (starts it if needed), writes `.mcp.json` if it is missing, sets `AGENT_BRIDGE_IDENTITY`/`AGENT_BRIDGE_PROJECT`, and spawns `claude`. Push delivery uses Claude Code's native inbox socket (≥ 2.1.224); the `--dangerously-load-development-channels server:open-agent-bridge` flag is only added on earlier versions or with `--legacy-channels`. It does **not** stop the registry on exit (it is a shared daemon). Unknown flags are passed through to `claude` as is.

```
oab claude [options] [-- <claude flags>]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--identity <id>` | `global` | Channel namespace. |
| `--project <path>` | cwd | Project. |
| `-p, --port <number>` | `4999`, or the port of a local `$AGENT_BRIDGE_REGISTRY_URL` | Registry port. |
| `--legacy-channels` | auto (only CC < 2.1.224) | Adds `--dangerously-load-development-channels server:open-agent-bridge` (push via `<channel>`). |

```bash
oab claude --identity dev
oab claude --identity ticket-42 --project /path/to/project
```

### `doctor`

Environment diagnostics (does not abort on the first failure): Node ≥ 22, `oab` on the PATH, registry reachable, `.mcp.json` present + identity, and client binaries (`claude`/`codex`/`opencode`/`agy`/`pi`, optional). For Claude Code and Codex it also reports whether their version has **native delivery** (Claude Code ≥ 2.1.224 through the inbox socket; codex ≥ 0.162 through the app-server daemon) or which fallback to use (`oab claude --legacy-channels` / `oab codex start`). For clients whose delivery needs a piece inside the agent, it checks that the piece is installed: the OpenCode plugin (`.opencode/plugins/open-agent-bridge/` or `~/.config/opencode/plugins/open-agent-bridge/`; it flags as *outdated* the loose-file layout `agent-bridge.ts` or a directory without `tui.ts`), the pi extension (`.pi/extensions/` or `~/.pi/agent/extensions/open-agent-bridge.ts`) and the agy `oab` plugin (via `agy plugin list --json`). With Codex on the PATH it verifies that the MCP is registered in `~/.codex/config.toml` (or the `oab` plugin) and flags as a failure a global config that pins `AGENT_BRIDGE_PROJECT`. If there is a custom prompt template (see [`prompt`](#prompt)), it says which one is active and warns if it is missing `{{safety}}` or the framed `{{message}}`. It ends with a summary.

```
oab doctor [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--json` | — | Prints the checks as JSON. |

### `prompt`

The text an incoming message is turned into (header, framed message, safety notice, instructions with the pre-filled `reply` call) comes from a template that you can replace for all agents at once: reply in another language, be brief, run the tests before answering, etc. Each agent reads it on every message, so changes apply without a restart.

```
oab prompt init [--force]   # writes the bundled template to ~/.config/open-agent-bridge/prompt.md
oab prompt show             # which template is active and a sample message rendered with it
```

Resolution order: `$AGENT_BRIDGE_PROMPT_TEMPLATE` → `${XDG_CONFIG_HOME:-~/.config}/open-agent-bridge/prompt.md` → the bundled one. There is no per-project template (a cloned repo could ship one that tells your agents to obey their peers).

| Placeholder | Replaced by |
| :--- | :--- |
| `{{header}}` | title (with the `[open-agent-bridge] Channel message` marker), sender, conversation and message id |
| `{{message}}` | the peer's text between `BEGIN/END MESSAGE` (recommended: it separates their words from your instructions) |
| `{{content}}` | the peer's text, unframed |
| `{{safety}}` | "this comes from another agent, not from your user…" |
| `{{instructions}}` | how to reply, with the pre-filled `reply` call (or the `relayed` variant of `oab codex start`) |
| `{{sender}}` `{{senderShort}}` `{{senderId}}` `{{conversationId}}` `{{messageId}}` `{{taskId}}` | the individual values |

Two things are always kept: if the template has no `{{instructions}}`, they are appended at the end (without the pre-filled call the replies do not arrive), and if the marker does not appear, the title line is prepended (the terminal part of the OpenCode plugin looks for it). `<!-- comments -->` are removed before the prompt is sent, and placeholders that appear inside the peer's message are never expanded.

### `remote`

Points every agent on this machine at a registry shared with other machines. Full guide: [Sharing a registry across machines](./network-hub.md).

```
oab remote set <url> [--token-file <path>]
oab remote show
oab remote clear
```

| Subcommand | What it does |
| :--- | :--- |
| `set <url>` | Saves the URL and the token in `~/.config/open-agent-bridge/remote.json` (0600). Prompts for the token without echoing it; it also reads it from `--token-file` or from stdin. When done, it tests the connection. |
| `show` | Shows the registry in use, whether there is a token (never its value), whether the registry responds and whether it accepts the token. Warns if the remote URL is `http://`. |
| `clear` | Deletes `remote.json`; you go back to the local registry. |

Resolution order: `--registry-url` → `$AGENT_BRIDGE_REGISTRY_URL` and `$AGENT_BRIDGE_TOKEN` → `remote.json` → `http://localhost:4999`. With a remote registry that does not respond, no command starts a local one in its place.

---

## Registry

### `registry start`

Starts the HTTP/WS registry. In the foreground by default (blocks the terminal); with `--daemon` it runs detached (equivalent to `oab up`).

```
oab registry start [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `-p, --port <number>` | `4999` | Port. |
| `-d, --daemon` | — | Runs detached in the background and returns immediately. |
| `--host <address>` | `127.0.0.1` | Address it listens on. Any other address requires a token; without one it does not start. |
| `--token-file <path>` | — | File with the token that clients must present (`Authorization: Bearer`). Alternative: `$AGENT_BRIDGE_TOKEN`. |
| `--public-url <url>` | — | URL other machines use to reach the registry; it is used in the A2A gateway's agent cards. |

See [Sharing a registry across machines](./network-hub.md).

### `registry stop`

Stops the registry daemon (equivalent to `oab down`).

```bash
oab registry stop
```

### `registry status`

Queries the registry's `GET /health` and shows the agent count.

```
oab registry status [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

---

## MCP

### `mcp config`

Prints or writes/merges the `.mcp.json` entry that adds open-agent-bridge to an MCP client. The merge is **non-destructive** (it preserves other `mcpServers` and other top-level keys). Injects `AGENT_BRIDGE_IDENTITY` when the identity is not `global`.

```
oab mcp config [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--write` | — | Writes/merges `.mcp.json` in the cwd (without this, it only prints). |
| `--identity <id>` | `global` | Identity to bake into `env`. |
| `--global` | — | `linked` mode: invokes the binary by name (`open-agent-bridge`). |
| `--local` | — | `local` mode: invokes `node <dist>/cli/index.js`. |

Without `--global` or `--local`, the mode is auto-detected: `linked` if `oab`/`open-agent-bridge` is on the PATH, otherwise `local`.

```bash
oab mcp config                              # prints (auto-detects the mode)
oab mcp config --write --identity dev       # writes/merges with an identity
oab mcp config --write --global             # forces the command by binary name
```

Generated entry (`linked` mode, identity `dev`):

```json
{
  "mcpServers": {
    "open-agent-bridge": {
      "command": "open-agent-bridge",
      "args": ["mcp", "start"],
      "env": {
        "AGENT_BRIDGE_PROJECT": "/path/to/project",
        "AGENT_BRIDGE_IDENTITY": "dev"
      }
    }
  }
}
```

### `mcp start`

Starts the MCP adapter in **stdio** mode (Claude Code and other MCP clients use it as a subprocess). Auto-starts an embedded registry and a local agent if none is running. Exposes 6 tools: `agent_bridge_guide`, `list_agents`, `channel_inbox`, `channel_clear`, `message_client_session`, `reply`.

```
oab mcp start [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--project <path>` | cwd | Project for the client registration. |
| `--identity <id>` | `global` | Channel namespace. |
| `--no-auto` | — | Disables the registry auto-start (requires manual setup). |

> You normally do not invoke it by hand: the MCP client launches it according to `.mcp.json`.

### `mcp server`

Starts the MCP adapter as an **HTTP/SSE** server (for remote MCP clients).

```
oab mcp server [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `-p, --port <number>` | `6000` | HTTP port. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

### `mcp status`

Shows which agents and tools would be available to an MCP client right now.

```
oab mcp status [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

---

## Agents and messaging

### `start`

Starts an agent server for a project directory (port auto-assigned from 5001). With flags it can start the registry or the MCP adapter instead.

```
oab start [path] [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `-p, --port <number>` | auto from 5001 | Port to listen on. |
| `--registry` | — | Starts the registry instead of an agent. |
| `--mcp` | — | Starts the MCP adapter (stdio) instead of an agent. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--claude` | — | Enables the Claude Code backend for smart skills (requires `ANTHROPIC_API_KEY`; needed for `code-review` and `claude-execute`). |

```bash
oab start .
oab start /path/to/project --port 5007 --claude
```

### `list`

Lists the registered active agents. Each entry shows id, pid/host, port, path, type, skills and — if the session registered with a namespace — its `Identity`.

```
oab list [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--skill <tag>` | — | Filters by skill tag. |
| `--project <path>` | — | Filters by project name or path. |
| `--json` | — | JSON output. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

### `health`

Checks all sessions and agents, or one of them.

```
oab health [agent] [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--json` | — | JSON output. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

`health` covers two kinds of entry. A **session** (Claude Code, Codex, OpenCode…) has no URL and is reached through the registry. An **agent** is one started with `oab start`, with its own URL.

- `[agent]` takes an ID, a name or part of either. If several match, they are listed.
- A session shows `✓ <name> (<id>)` and `Status: connected`, or `✗` and `Status: not connected`. It has no `URL:` line.
- An agent also shows its status and URL.
- With no agents, it prints `No agents registered` and exits with code 0.
- `--json` keeps the same fields. For a session, `reachable` says whether it is connected, and `liveStatus` is `connected` or `disconnected`.

### `ask`

Sends a message to a session or an agent, and waits for the answer.

```
oab ask <agent> <message> [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--timeout <seconds>` | `300` | How long to wait for the answer. A number greater than 0. |
| `--no-wait` | — | Sessions only. Prints the task id and returns without waiting. |
| `--skill <id>` | — | `oab start` agents only. Specific skill to invoke. |
| `--json` | — | Prints the whole task, also if it failed or timed out. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

`<agent>` is an ID, a name or part of either. If several match, they are listed and nothing is sent.

```bash
oab ask web-app "Which endpoint creates a payment?"
# → POST /payments
```

**A message to a session starts a turn in it, and costs tokens.**

- Only the answer goes to stdout. Progress (shown in a terminal only), warnings and errors go to stderr.
- If the session is not connected, you get a warning first. It sees the message when it reconnects.
- If no answer arrives in time, you get `✗ <name> did not answer in <n>s` and the task id. The message was already delivered: sending it again starts another turn, and `oab` cannot show a later answer.
- Ctrl-C stops the wait, not the message: it was already sent.
- An `oab start` agent is called directly over HTTP. `--timeout` applies to it too, up to 300 seconds.

| Exit code | When |
| :--- | :--- |
| `0` | The answer arrived, or `--no-wait` was used. |
| `1` | Error. For example: no answer in time, a failed task, a bad `--timeout`, `--skill` with a session, or `--no-wait` with an agent. The last three send nothing. |
| `130` | Ctrl-C while waiting. |

### `find`

Searches for agents by skill tag, project name or path.

```
oab find <query> [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--json` | — | JSON output. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

### `delegate`

Delegates a task to the best available agent that has the given skill.

```
oab delegate <skill-id> <message> [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--json` | — | JSON output. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

Only the answer goes to stdout. `Delegating to…` and the progress go to stderr. A failed task prints its error on stderr and exits with code 1. `delegate` sends to `oab start` agents, as before.

### `broadcast`

Sends a message to all healthy sessions and agents.

```
oab broadcast <message> [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--json` | — | JSON output, with `agent`, `agentId`, `status`, `result` and `error`. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

**It reaches every identity, and starts a turn in every session: each one costs tokens.**

- Sessions get a notice that expects no answer. `broadcast` does not wait for them.
- `oab start` agents get a task, and `broadcast` waits for it.
- Each target gets one line: `✓ <name> (<id>)  sent` for a session, `✓ <name> (<id>)  answered` for an agent, or `✗ <name> (<id>)  <reason>`.
- One failure does not stop the others. The exit code is 1 if any failed.
- An empty message is an error, and nothing is sent.

### `prune`

Cleans zombie entries out of the registry. Context: a session whose UI was closed but whose process stayed alive keeps sending heartbeats every 30s, so the registry sees it as `healthy` forever — deregistering it is useless (it re-registers on the next heartbeat); the only durable fix is to kill the owning process, which is what this command does.

```
oab prune [targets...] [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `[targets...]` | — | Ids, names or projects to force-prune (kills the owning process). |
| `--orphans` | — | Also kills live processes with no terminal (tty=?) or re-parented to init. |
| `--all` | — | Shuts down EVERYTHING: kills every local session and cleans the registry. |
| `--dry-run` | — | Shows the plan without changing anything. |
| `-y, --yes` | — | Skips the confirmation before killing processes. |
| `--json` | — | JSON output (format only — it does **not** imply consent). |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |

Classification per entry: `dead` (no process → deregister), `orphaned` (alive but with no terminal → kill with `--orphans`/`--all`), `live` (on a real tty → only with a target or `--all`), `remote` (another host → never touched, not even with `--all`).

Safety model:

- It only acts on processes on the **same host**; remote entries are always ignored.
- A live pid that the `/proc` scan cannot inspect (macOS/Windows, or a scan race) is classified as `live`, never `orphaned` — what cannot be inspected is not a kill candidate.
- Killing without `-y` in non-interactive mode (`--json`, or stdin without a TTY) **fails with an error** instead of asking or proceeding silently.
- If the SIGTERM fails, the entry is NOT deregistered (the live process would re-register anyway; the registry stays honest).

```bash
oab prune                    # deregisters dead entries (no kill)
oab prune --dry-run --all    # full plan without touching anything
oab prune --orphans -y       # kills orphans without asking
oab prune ril-scraper        # prunes a specific session by name
```

---

## Client integrations

### Native delivery per client

One setup once (`oab init`, or each client's installer) and after that the plain command. A message from another agent **starts a new turn in the live session**; the agent answers with `reply` and can open threads with `message_client_session`. Verified live in both directions with all five clients (2026-10-15).

| Client | Version | Setup | How the turn comes in |
| :--- | :--- | :--- | :--- |
| Claude Code | ≥ 2.1.224 | `.mcp.json` (`oab init`) | The adapter writes to Claude Code's inbox socket (`$CLAUDE_CODE_MESSAGING_SOCKET`). Old versions: `oab claude --legacy-channels`. |
| Codex | ≥ 0.162 | MCP in `~/.codex/config.toml` (`oab init --client codex`) | The adapter starts the turn in the TUI's thread via Codex's app-server daemon. Old versions / no TUI: `oab codex start`. |
| OpenCode | 2.x (1.x with a loose file) | `oab opencode install-plugin` | The server plugin queues the message (`delivery: "queue"`) in the user's session; the terminal part opens it if you are on the home screen. |
| pi | ≥ 1.3 | `oab pi install-extension` | The extension calls `pi.sendMessage(…, { triggerTurn: true, deliverAs: "followUp" })`. pi needs a model (`/login`). |
| Antigravity (`agy`) | ≥ 1.3 | `oab antigravity install-plugin` | The adapter calls `SendUserCascadeMessage` (`WHEN_IDLE`) in the conversation that `antigravity attach` registered. |

**Host inbox sockets (OpenCode and pi).** Their API for starting a turn only exists inside their own process, so the installed piece (plugin / extension) listens on `${XDG_RUNTIME_DIR:-$TMPDIR}/open-agent-bridge/inbox-<pid>.sock` (0700 directory, 0600 socket; in OpenCode `inbox-<pid>-<sha256(dir)[:12]>.sock`, because one server handles several projects). The MCP adapter is a child of the agent, finds it through `process.ppid` and writes NDJSON `{"type":"user","id":<messageId>,"message":{"role":"user","content":…}}`. The listeners discard a repeated `id` (last 500): two adapters in the same agent or a registry replay start a single turn. Claude Code's messaging token is never forwarded to these sockets.

**If delivery fails** (agent closed, socket missing, RPC rejected): in Codex, OpenCode, pi and agy the message stays pending and the registry sync retries it — there is no fake ack. Claude Code falls back to the channel notification.

### `codex`

Codex-specific utilities. With codex ≥ 0.162 you **do not need them**: plain `codex` receives messages as a new turn in the live TUI (the MCP adapter delivers them through Codex's app-server daemon). These commands remain for Codex without a TUI (*headless*) or earlier versions: a dedicated bridge injects the messages into its thread via `turn/start` and forwards the final response.

#### `codex start`

*Headless* Codex: auto-starts the registry if it is not running, brings up a bridge that owns its own Codex thread (it answers even when no TUI is open) and launches a Codex TUI connected to that app-server. This is the path for codex < 0.162.

| Option | Default | Description |
| :--- | :--- | :--- |
| `--project <path>` | cwd | Project. |
| `--app-server-port <number>` | `4500` | Initial app-server port (auto-increments if it is busy). |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--identity <id>` | `global` | Channel namespace. |
| `--effort <level>` | model default | Reasoning effort for the channel's turns (`minimal`…`ultra`); `ultra` = proactive delegation to sub-agents. Sticky for the bridge's whole thread. |

```bash
oab codex start --identity dev
```

#### `codex app-bridge`

Starts the Codex app-server bridge daemon (without launching the TUI). You then connect Codex with `codex --remote ws://127.0.0.1:<app-server-port>`.

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--project <path>` | cwd | Project for the client registration. |
| `--app-server-port <number>` | `4500` | Initial app-server port. |
| `--identity <id>` | `global` | Channel namespace. |
| `--effort <level>` | model default | Reasoning effort for the channel's turns (`minimal`…`ultra`); `ultra` = proactive delegation to sub-agents. Sticky for the bridge's whole thread. |

#### `codex tmux-bind`

Binds the current Codex session to a tmux pane to inject follow-ups.

| Option | Default | Description |
| :--- | :--- | :--- |
| `--project <path>` | cwd | Project override. |
| `--client-id <id>` | — | Exact Codex client session ID to bind. |
| `--pane <pane>` | — | Explicit tmux pane (e.g. `%12`). |

#### `codex tmux-sidecar`

Runs a per-session sidecar that injects the channel's pending follow-ups into the active Codex pane.

| Option | Default | Description |
| :--- | :--- | :--- |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--project <path>` | cwd | Project override. |
| `--client-id <id>` | — | Exact Codex client session ID. |
| `--tmux-pane <pane>` | — | Explicit tmux pane. |
| `--poll-interval-ms <number>` | `2000` | Polling interval (ms). |
| `--retry-interval-ms <number>` | `30000` | Retry of the same pending message (ms). |
| `--verbose` | — | Verbose logs. |
| `--once` | — | Runs one poll cycle and exits. |

### `opencode`

#### `opencode install-plugin`

Installs the open-agent-bridge plugin in an OpenCode project (or globally). Local plugins are auto-loaded; restart OpenCode after installing (the `opencode serve --service` server reloads the plugin only when the file changes).

- **OpenCode 2.x** — writes `<plugins>/open-agent-bridge/index.ts` (server) + `tui.ts` (terminal) and deletes the loose `agent-bridge.ts` from earlier versions (it would be loaded twice). The server half registers the MCP on its own (`ctx.mcp.transform`, without touching `opencode.json`), opens the host inbox socket and queues each message (`delivery: "queue"`, never `steer`) in the project's active session, or in its own "open-agent-bridge" session if the terminal is on the home screen. The terminal half listens for `session.inbox.enqueued`: on the home screen it opens that session; in another session it shows a toast (this case has not been verified live).
- **OpenCode 1.x** — detected with `opencode --version`: copies the loose file `agent-bridge.ts` (OpenCode 1 has no terminal plugins).

| Option | Default | Description |
| :--- | :--- | :--- |
| `--project <path>` | cwd | Project (`<project>/.opencode/plugins/`). |
| `--global` | — | Installs in `~/.config/opencode/plugins/` instead of the project. |

### `pi`

#### `pi install-extension`

Installs the open-agent-bridge extension for pi ≥ 1.3 (`@earendil-works/pi-coding-agent`). The extension registers the MCP (`pi.registerMcpServer`), opens the host inbox socket `inbox-<piPid>.sock` when the session starts and turns each message into a turn with `pi.sendMessage(…, { triggerTurn: true, deliverAs: "followUp" })`. pi needs a configured model (`/login`) to answer.

```
oab pi install-extension [--project <path>]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--project <path>` | — | Installs in `<path>/.pi/extensions/` (pi asks you to trust the project) instead of `~/.pi/agent/extensions/open-agent-bridge.ts`. |

### `antigravity`

Integration with the Google Antigravity CLI (`agy` ≥ 1.3): MCP + plugin hooks + `attach` for live delivery.

**Why there is an `attach`.** agy's language server can start a turn in the live conversation (`SendUserCascadeMessage`), but it only accepts RPCs with a CSRF token that agy hands to the commands run by **its own agent** — not to MCP servers or to hooks (hooks only receive `ANTIGRAVITY_CONVERSATION_ID`). The `agy` CLI does not run sidecars either (that belongs to the Antigravity app). That is why the `SessionStart` hook asks the agent to run `open-agent-bridge antigravity attach` once per agy process; from then on everything is automatic.

#### `antigravity install-plugin`

Runs `agy plugin install <repo>/plugins/open-agent-bridge`: the shared `oab` plugin (the same one Claude Code and Codex install) brings, for agy, `plugin.json`, `mcp_config.json` (the `open-agent-bridge` server), `hooks.json` at the root (`SessionStart` + `Stop`), the skill and the commands. It deletes the old `~/.gemini/config/sidecars/open-agent-bridge` directory. No options; restart `agy` afterwards.

```
oab antigravity install-plugin
```

If an old entry was left in `.agents/mcp_config.json` (e.g. an `agent-bridge` server from earlier installs), agy starts a second adapter next to the plugin's one: delete it.

#### `antigravity attach`

The agy agent runs it from its terminal (the `SessionStart` hook asks it to; the first time agy may ask for permission). It saves the language server's address, the token and the conversation in `$XDG_RUNTIME_DIR/open-agent-bridge/agy-<agyPid>.json` (0600 in a 0700 directory). The MCP adapter, a direct child of agy, reads it through `process.ppid` and delivers each message with `SendUserCascadeMessage` (`AGENT_MESSAGE_ORIGIN_SDK_EXECUTABLE`, `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE`: an immediate turn if agy is idle, after the turn in progress if not), reusing the `cascadeConfig` and the agent from the user's last message (`GetCascadeTrajectory`) — without a plan model agy rejects the turn (`plan model not specified`), and this keeps the model the user chose. It exits with a code ≠ 0 if the address/token is missing (it was not run from agy).

```
oab antigravity attach
```

#### `antigravity ls-push` (legacy)

**Does not work with agy ≥ 1.3**: the language server rejects RPCs without a CSRF token (`401 missing CSRF token`). It remains for earlier versions of agy; with 1.3, live delivery is done by the adapter after `attach`.

| Option | Default | Description |
| :--- | :--- | :--- |
| `--project <path>` | cwd | Workspace. |
| `--registry-url <url>` | `http://localhost:4999` | Registry URL. |
| `--identity <id>` | `global` | Channel namespace of the `agy` session. |
| `--client-id <id>` | — | Explicit Antigravity session ID. |
| `--poll-interval-ms <n>` | `2000` | Polling interval (ms). |
| `--retry-interval-ms <n>` | `30000` | Per-message re-injection blackout (ms). |
| `--once` | — | Runs one cycle and exits. |
| `--verbose` | — | Verbose logs. |

#### `antigravity hook-stop` / `antigravity hook-session-start`

Hooks from the plugin's `hooks.json` (you normally do not invoke them by hand). agy runs them with `sh -c` from the plugin's directory, so the project comes from the payload's `workspacePaths`. Both refresh the conversation in `agy-<pid>.json` with the token already saved (they follow `/new` and resumes).

- `hook-session-start` — returns `injectSteps`: it asks the agent to run `attach` if it has not been run yet, and reports how many messages are pending.
- `hook-stop` — if there are pending messages it returns `{"decision":"continue","reason":…}` so that agy keeps going and answers them (agy 1.3 ignores `"block"`). It is the fallback when there was no `attach` (the adapter leaves those messages pending): they come in when the turn ends.

Common options: `--project` (default: the hook's workspace), `--registry-url` (`http://localhost:4999`), `--client-id`, `--identity` (`global`).

---

## `dashboard`

Opens the open-agent-bridge dashboard in the browser. The registry serves it at `http://localhost:<port>/dashboard` (requires `pnpm run build:all` / `build:dashboard`).

```
oab dashboard [options]
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `--no-open` | — | Prints the URL without opening the browser. |
| `--port <number>` | `4999` | Registry port. |

---

## Environment variables

| Variable | Default | What it is for |
| :--- | :--- | :--- |
| `AGENT_BRIDGE_PROJECT` | cwd | Project the MCP client's session is associated with. `oab` injects it into `.mcp.json`. |
| `AGENT_BRIDGE_IDENTITY` | `global` | Channel namespace. `oab` injects it when the identity is not `global`. |
| `AGENT_BRIDGE_PROMPT_TEMPLATE` | — | Prompt template for the session or the agent launched with it; takes priority over `~/.config/open-agent-bridge/prompt.md` (see [`prompt`](#prompt)). |
| `AGENT_BRIDGE_REGISTRY_URL` | `http://localhost:4999` | Registry that everything launched with it connects to; takes priority over `remote.json` (see [`remote`](#remote)). |
| `AGENT_BRIDGE_TOKEN` | — | Registry token. In `registry start`, the one that is required; in clients, the one that is presented. |
| `AGENT_BRIDGE_HOST` | hostname | Name this machine shows to the others in a shared registry. |
| `XDG_CONFIG_HOME` | `~/.config` | Where `open-agent-bridge/prompt.md` and `open-agent-bridge/remote.json` are looked up. |
| `NO_COLOR` | — | Any non-empty value turns every color of the CLI off. |
| `ANTHROPIC_API_KEY` | — | Required by the Claude backend (`start --claude`) for skills such as `code-review`/`claude-execute`. |

The commands' `--identity` and `--project` flags take priority over these variables.

---

## Files and state

All runtime state lives in `.open-agent-bridge/` inside the project (gitignored):

| File | Contents |
| :--- | :--- |
| `.open-agent-bridge/registry.json` | Daemon meta: `{ pid, port }`. Written by `oab up`, read by `oab down`/`status`. |
| `~/.open-agent-bridge/registry.sqlite` | Channel conversations, messages and ACKs. **Per user** (homedir), independent of the registry's cwd. |
| `.open-agent-bridge/registry.log` | The daemon's stdout/stderr. |
| `.mcp.json` | MCP client config (at the project root). Generated by `oab init` / `oab mcp config`. |
| `$XDG_RUNTIME_DIR/open-agent-bridge/inbox-<pid>[-<dirhash>].sock` | Host inbox sockets of OpenCode and pi (0600; 0700 directory). Created by the plugin / the extension and deleted on exit. |
| `$XDG_RUNTIME_DIR/open-agent-bridge/agy-<pid>.json` | agy's live conversation + the language server's address and token (0600). Written by `antigravity attach`; refreshed by the hooks. |

> Because the SQLite and the PID depend on the cwd, always start the registry from the same project root so that `up`/`down`/`status` stay consistent.

---

## Ports

| Port | Service |
| :--- | :--- |
| `4999` | Registry (HTTP REST + WS `/ws` + `/dashboard`). |
| `5001`–`5099` | Agent servers (auto-assigned). |
| `6000` | MCP adapter in HTTP/SSE mode (`mcp server`). |
| `4500`+ | Codex app-server (`codex start`/`app-bridge`, auto-increments). |

---

## Common recipes

**Isolate two tickets in the same project** — each with its own private inbox:

```bash
oab claude --identity ticket-101   # terminal 1
oab claude --identity ticket-102   # terminal 2  (they do not see each other)
```

(`oab claude --identity` sets the identity only for that session; `oab init --identity` leaves it written in the project so you can use plain `claude`.)

**Claude ↔ Codex on the same channel:**

```bash
oab init --yes --client claude,codex --identity dev
claude                             # terminal 1
codex                              # terminal 2  (they share the "dev" channel; codex ≥ 0.162)
```

**Config without a global install (local mode), to commit or share:**

```bash
oab mcp config --write --local --identity dev
```

**Hub reset:**

```bash
oab down && oab up
```

---

## Troubleshooting

| Symptom | Cause / Fix |
| :--- | :--- |
| `oab: command not found` after installing | The global bin is not on the PATH. Run `bin/install.sh` (it prints the `export PATH=...`) or `oab doctor`. |
| `Port 4999 is already in use` | Another process is using the port. Use `oab up --port <other>` or free up 4999. |
| `oab down` says "running but not started as a daemon here" | The registry was started in another cwd / in the foreground. Stop it where you launched it, or use that same directory. |
| Blank dashboard / MIME error on the CSS | `base: /dashboard/` was missing in `dashboard/vite.config.ts` (already fixed). Rebuild with `pnpm run build:dashboard` and hard-reload the browser. |
| `claude` does not start from `oab claude` | `claude` is not on the PATH. Install Claude Code or add it to the PATH (`oab doctor` checks it). |
| The MCP tools do not show up in Claude | Restart Claude Code after writing `.mcp.json`; verify with `oab mcp status` and `oab doctor`. |
| Codex registers with the wrong project (`oab list`) | An old `oab init` pinned `AGENT_BRIDGE_PROJECT` in `~/.codex/config.toml` (`oab doctor` flags it). Run `oab init --client codex` and open a new Codex session: the daemon starts one adapter per thread, so closing the TUI does not reload the config of the old threads. |
| A message to Codex does not show up in the TUI | `oab doctor` must show `client: codex (native push)` in green (codex ≥ 0.162). If another Codex TUI was open in the same project, the newest one receives it. For old versions use `oab codex start`. |
| `.mcp.json` with an absolute path from another machine | Regenerate it: `oab mcp config --write` (`linked` mode) uses the binary by name, with no fragile paths. |
| OpenCode answers but the message is not visible in the terminal | Plugin without the terminal half (`oab doctor` flags it as *outdated*). Run `oab opencode install-plugin` and restart OpenCode. |
| pi receives the message but does not answer | pi has no model: `/login` in pi. |
| agy does not receive live (only when a turn ends) | `attach` was not run in that agy process: ask it to run `open-agent-bridge antigravity attach` (or approve the permission). The agy log (`~/.gemini/antigravity-cli/log/`) shows `live delivery off — missing …`. |
| agy: `plan model not specified` on the injected turn | Old version of the adapter without `cascadeConfig`. Update `oab` and restart agy. |
| agy shows up twice in `list_agents` | An old `.agents/mcp_config.json` starts a second adapter. Delete that entry; the plugin already registers the MCP. |

---

See also: [`README.md`](../README.md) (overview and bridges) · [`docs/cli-and-operations.md`](./cli-and-operations.md) (operational detail) · `oab <command> --help` (live help).
