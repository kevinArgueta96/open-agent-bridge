# CLI and Operations

> 🌐 **English** · [Español](./cli-and-operations.es.md)

## Overview

The public CLI is registered in [`src/cli/program.ts`](../src/cli/program.ts) and ships under the `open-agent-bridge` binary and its short alias `oab`.

In development, the examples in this document use:

```bash
pnpm run dev -- <comando>
```

With a compiled build installed globally (`bash bin/install.sh` or `npm install -g .`), the equivalent is:

```bash
open-agent-bridge <comando>
oab <comando>                 # short alias, identical
```

## Installation (putting `oab` on the PATH)

Two routes, depending on where you start:

```bash
# Route A — from scratch
git clone <repo-url> && cd open-agent-bridge
bash bin/install.sh            # pnpm install + build:all + npm install -g .
oab doctor

# Route B — repo already cloned
cd open-agent-bridge
pnpm install && pnpm run build:all && npm install -g .
```

`bin/install.sh` checks that `oab` ends up on the PATH; if it does not, it prints the `export PATH=...` line to add to your `~/.bashrc`/`~/.zshrc`. In contributor mode you can keep using `pnpm run dev -- <comando>` without a global install.

## Low-friction commands (setup and lifecycle)

### `init`

Setup wizard for a project. It detects the cwd, asks for `identity` and clients, writes/merges `.mcp.json` (injecting `AGENT_BRIDGE_IDENTITY`), starts the registry as a daemon, installs each client's piece (OpenCode → `opencode install-plugin --project`; pi → `pi install-extension`; Antigravity → `antigravity install-plugin`) and registers the MCP in Codex (global `codex mcp add` with no project or identity; the identity goes into the project's `.codex/config.toml`). After that the bare command is enough — `claude`, `codex`, `opencode`, `pi`, `agy`: all of them receive messages as a new turn in the live session (see [Native delivery per client](./cli-reference.md#native-delivery-per-client)).

Options: `--identity <id>`, `--client <claude|codex|opencode|antigravity|pi>` (repeatable or comma-separated), `--project <path>`, `-p, --port <number>`, `--mode <linked|local>`, `-y, --yes` (non-interactive).

```bash
oab init                                  # interactive
oab init --yes --identity dev --client claude   # scripting/CI
oab init --yes --client opencode,pi,antigravity # OpenCode plugin + pi extension + agy plugin
```

### Per-client installers

`init` calls them on its own; you can run them by hand to reinstall or update.

```bash
oab opencode install-plugin [--project <path>] [--global]  # OpenCode 2: <plugins>/open-agent-bridge/{index.ts,tui.ts}; OpenCode 1: agent-bridge.ts
oab pi install-extension [--project <path>]                # ~/.pi/agent/extensions/open-agent-bridge.ts (or <path>/.pi/extensions/)
oab antigravity install-plugin                             # agy plugin install <repo>/plugins/open-agent-bridge (MCP + hooks + skill)
```

Restart the agent after installing. In agy, the `SessionStart` hook asks the agent to run `open-agent-bridge antigravity attach` once per agy session: that is what enables live delivery (agy only gives its language server token to its agent's commands). Without `attach`, agy does not receive messages live: the adapter leaves the messages pending and the `Stop` hook delivers them when the turn ends.

### `up` / `down` / `status`

They manage the registry as a **background daemon** (this replaces keeping a dedicated terminal open). The PID and the port are stored in `.open-agent-bridge/registry.json`. `up` is idempotent (health-first: it reuses a registry that is already running). `down` targets the persisted port and cleans up a stale PID.

```bash
oab up [--port 4999]      # starts in the background (idempotent)
oab status                # health + agents + .mcp.json
oab down                  # stops the daemon
```

### `claude`

Optional shortcut (with Claude Code ≥ 2.1.224 the bare `claude` is enough). It launches Claude Code wired to the bridge: it ensures the registry + `.mcp.json`, sets `AGENT_BRIDGE_IDENTITY`/`AGENT_BRIDGE_PROJECT`, and does a `spawn` of `claude` (without the dangerous flag: delivery uses the native inbox socket of Claude Code ≥ 2.1.224; `--legacy-channels` forces `--dangerously-load-development-channels server:open-agent-bridge`). Extra flags are passed through to `claude` as is.

```bash
oab claude --identity dev [--project <path>] [--port 4999] [-- <flags de claude>]
```

### `doctor`

Diagnostics that do not abort: Node ≥ 22, `oab` on the PATH, registry reachable, `.mcp.json` present + identity, client binaries (`claude`/`codex`/`opencode`/`agy`/`pi`), native delivery by version (Claude Code ≥ 2.1.224, codex ≥ 0.162), the piece installed in each agent that needs it (OpenCode plugin — *outdated* if it is the loose `agent-bridge.ts` file or it is missing `tui.ts` —, pi extension, agy `oab` plugin via `agy plugin list --json`) and the MCP registration in Codex, including the warning about an `AGENT_BRIDGE_PROJECT` pinned in the global config. Supports `--json`.

```bash
oab doctor
```

## Main commands

### `start [path]`

Starts an agent for the given directory.

Options:

- `-p, --port <number>`: desired port
- `--registry`: starts the registry instead of an agent
- `--mcp`: starts the MCP adapter on `stdio`
- `--registry-url <url>`: registry URL

Examples:

```bash
pnpm run dev -- start .
pnpm run dev -- start /ruta/al/proyecto --port 5007
pnpm run dev -- start . --registry-url http://localhost:4999
```

Behavior:

- if `--registry` is set, it creates a `RegistryServer`
- if `--mcp` is set, it creates a `McpAgentBridge`
- otherwise, it creates an `AgentServer`

### `registry start`

Starts the HTTP/WS registry.

Options:

- `-p, --port <number>`: registry port, default `4999`
- `-d, --daemon`: runs detached in the background and returns immediately (equivalent to `oab up`)

Example:

```bash
pnpm run dev -- registry start
oab registry start --daemon
```

### `registry stop`

Stops the registry daemon (reads `.open-agent-bridge/registry.json`). Equivalent to `oab down`.

```bash
oab registry stop
```

### `registry status`

Queries the registry's `GET /health`.

Options:

- `--registry-url <url>`: default `http://localhost:4999`

Example:

```bash
pnpm run dev -- registry status
```

### `list`

Lists the active agents.

Options:

- `--skill <tag>`: filters by tag or `skill.id`
- `--project <path>`: filters by project name or path
- `--json`: JSON output
- `--registry-url <url>`

Examples:

```bash
pnpm run dev -- list
pnpm run dev -- list --skill endpoint-find
pnpm run dev -- list --project billing
pnpm run dev -- list --json
```

### `health [agent]`

Checks the health of a specific session or agent, or of all of them. A session (Claude Code, Codex, OpenCode…) has no URL; an agent is one started with `oab start`.

Options:

- `--json`
- `--registry-url <url>`

Examples:

```bash
pnpm run dev -- health
pnpm run dev -- health 7c3cc0aa
```

Behavior:

- it first queries the registry
- for a session, it shows `connected` or `not connected`, with no `URL:` line
- for an agent, it calls `GET /health` and marks it `unreachable` if it does not respond
- with no agents, it prints `No agents registered` and exits with code 0
- with `--json`, a session has `reachable` (whether it is connected) and `liveStatus` `connected` or `disconnected`

### `ask <agent> <message>`

Sends a message to a session or an agent, and waits for the answer. A message to a session starts a turn in it, and costs tokens.

Options:

- `--timeout <seconds>`: how long to wait (300 by default), for sessions and agents (up to 300 for agents)
- `--no-wait`: sessions only; prints the task id and does not wait
- `--skill <id>`: `oab start` agents only; forces a specific skill
- `--json`: prints the whole task, also if it failed or timed out
- `--registry-url <url>`

Examples:

```bash
pnpm run dev -- ask billing-api "find payment endpoint"
pnpm run dev -- ask billing-api "list files" --skill file-search
pnpm run dev -- ask 7c3cc0aa "auth route" --skill endpoint-find
```

Asking a session and getting its answer:

```bash
pnpm run dev -- ask web-app "Which endpoint creates a payment?"
# → POST /payments
```

Agent resolution (also used by `health`):

- it takes an ID, a name or part of either
- if several match, it lists them and sends nothing

Behavior:

- only the answer goes to stdout; progress (in a terminal only), warnings and errors go to stderr
- if the session is not connected, you get a warning; it sees the message when it reconnects
- on timeout, it prints the task id; the message was already delivered to the registry
- exit codes: 0 on an answer or with `--no-wait`; 1 on errors, including a timeout or a failed task; 130 on Ctrl-C while waiting (the message was already sent)
- a bad `--timeout`, `--skill` with a session or `--no-wait` with an agent is an error, and nothing is sent

### `find <query>`

Searches for agents by skill or project.

Options:

- `--json`
- `--registry-url <url>`

Examples:

```bash
pnpm run dev -- find endpoint-find
pnpm run dev -- find billing
```

### `delegate <skill-id> <message>`

Looks for healthy agents with a skill and uses the first one available.

Options:

- `--json`
- `--registry-url <url>`

Example:

```bash
pnpm run dev -- delegate code-query "search for paymentRetry"
```

Current behavior:

- it filters by `healthy: true`
- it takes `agents[0]`
- it applies no additional ranking
- `Delegating to…` and the progress go to stderr
- a failed task goes to stderr, with exit code 1
- it sends to `oab start` agents, as before

### `broadcast <message>`

Sends the same message to all healthy sessions and agents. It reaches every identity, and starts a turn in every session: each one costs tokens.

Options:

- `--json`
- `--registry-url <url>`

Example:

```bash
pnpm run dev -- broadcast "project info"
```

Current behavior:

- sessions get a notice and are not awaited; `oab start` agents get a task and are awaited
- one line per target, with name and full ID: `sent`, `answered` or the reason it failed
- one failure does not stop the others; the exit code is 1 if any failed
- an empty message is an error, and nothing is sent

## MCP

### `mcp start`

Starts `McpAgentBridge` on `stdio`.

Options:

- `--registry-url <url>`
- `--project <path>`
- `--no-auto`
- `--no-skill-tools`

Example:

```bash
pnpm run dev -- mcp start
```

Current auto mode:

- if there is no registry on `localhost:4999`, it starts an embedded one
- if there are no healthy agents, it starts a local agent for `cwd` or `AGENT_BRIDGE_PROJECT`

### `mcp server`

Starts the MCP adapter over HTTP/SSE.

Options:

- `-p, --port <number>`: default `6000`
- `--registry-url <url>`

Example:

```bash
pnpm run dev -- mcp server --port 6000
```

Exposed endpoints:

- `GET /`
- `GET /mcp`
- `POST /mcp/message`

### `mcp config`

Prints or writes/merges the `.mcp.json` entry. The merge is non-destructive (it preserves other `mcpServers`).

Options:

- `--write`: writes/merges `.mcp.json` in the cwd
- `--identity <id>`: injects `AGENT_BRIDGE_IDENTITY` into `env` (default `global`, which is omitted)
- `--global`: invokes the binary by name (`open-agent-bridge`) — for a global/linked install
- `--local`: invokes `node <dist>/cli/index.js` — without a global install

If neither `--global` nor `--local` is passed, the mode is auto-detected: `linked` if `oab`/`open-agent-bridge` is on the PATH, otherwise `local`.

Examples:

```bash
oab mcp config                              # prints (auto-detects the mode)
oab mcp config --write --identity dev       # writes/merges with identity
oab mcp config --write --global             # forces the command by binary name
```

### `mcp status`

Shows:

- connected healthy agents
- MCP meta-tools
- tools per agent/skill
- available resources

Example:

```bash
pnpm run dev -- mcp status
```

## Dashboard

### `dashboard`

Prints the dashboard URL and, unless disabled, tries to open the browser.

Options:

- `--no-open`
- `--port <number>`: default `4999`

Example:

```bash
pnpm run dev -- dashboard --no-open
```

## Typical operation

### Minimal flow

```bash
pnpm run dev -- registry start
pnpm run dev -- start .
pnpm run dev -- list
pnpm run dev -- ask <agent-id> "project info"
```

### Flow with the dashboard

Terminal 1:

```bash
pnpm run dev -- registry start
```

Terminal 2:

```bash
pnpm run dev -- start .
```

Terminal 3:

```bash
pnpm run dev:dashboard
```

## Important operational notes

- The registry and the agents bind to `localhost`.
- Delivery to OpenCode and pi goes through host inbox sockets in `$XDG_RUNTIME_DIR/open-agent-bridge/` (0700/0600); delivery to agy goes through `agy-<pid>.json` in the same directory. If a delivery to Codex, OpenCode, pi or agy fails, the message stays pending and the registry sync retries it.
- The registry does not persist data; restarting the process clears the state.
- The dashboard served by the registry requires `dashboard/dist` to exist.
- `build:all` copies `dashboard/dist` to `dist/dashboard`, but at runtime the registry looks up `../../dashboard/dist` relative to the compiled file. In practice it is best to build the dashboard in its original folder before using `/dashboard`.

## Common errors and limitations

- If `list`, `find`, `health`, `delegate` or `broadcast` fail, first check that the registry is up.
- If an agent appears in the registry but `health` marks it as `unreachable`, check that it is still listening on its port.
- If `health` marks a session as `not connected`, it will see new messages when it reconnects.
- There is no smart agent selection in `delegate`; it only uses the first healthy match.
