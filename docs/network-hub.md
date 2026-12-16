# Sharing a registry across machines

> 🌐 **English** · [Español](./network-hub.es.md)

By default every machine runs its own registry on `localhost:4999`. To let agents on different machines message each other, all of them point at **one** registry reachable over the network (the "hub"). Each machine still runs its own agents and adapters; only the registry is shared.

Clients only make outbound connections to the hub (HTTP and WebSocket), so no client machine needs to open a port.

## 1. Start the hub

On the machine that will host it:

```bash
openssl rand -hex 32 > ~/.config/open-agent-bridge/hub.token
chmod 600 ~/.config/open-agent-bridge/hub.token

oab registry start --host 0.0.0.0 \
  --token-file ~/.config/open-agent-bridge/hub.token \
  --public-url https://hub.example.com
```

- A `--host` other than localhost **requires** a token; without one the registry does not start.
- The token can also be passed in `$AGENT_BRIDGE_TOKEN`.
- `--public-url` is the address other machines use to reach the hub; it goes into the A2A gateway's agent cards.
- `--daemon` leaves it running in the background.
- To stop it: `oab registry stop --port 5099`, from any directory. If a hub is already running on that port, `registry start` does not change its token or host: it says so, and you have to stop it first. To rotate the token, generate a new one, stop the hub, start it again and repeat `oab remote set` on every machine; open sessions reconnect on their own.
- `--port` changes the port (default 4999). If that machine already has a local registry on 4999, use another one, for example `--port 5099`: each port has its own database (`registry-<port>.sqlite`), so the hub does not carry the local registry's old conversations.
- Without the token, only `/health` (status and agent count) and the dashboard's static files answer. Neither carries data.
- If there is a firewall, open the port to your network only, for example `sudo ufw allow from 192.168.1.0/24 to any port 5099`.

On a local network the IP is enough: `--public-url http://192.168.1.10:5099`.

OAB does not terminate TLS. Over `http://` the token and the messages travel in clear, so put the hub behind an HTTPS reverse proxy (Caddy, nginx) or inside a VPN (Tailscale, WireGuard).

## 2. Connect each machine

```bash
oab remote set https://hub.example.com   # prompts for the token without echoing it
oab remote show                          # registry in use, and whether it accepts the token
```

Then restart the agents that are open: they pick up the shared registry at startup. `oab remote clear` goes back to the local registry.

The machine hosting the hub also runs `oab remote set` against its own address, like the others.

Every machine needs the same OAB version as the hub. An older one does not present a machine key (see [Security](#security)) and the hub rejects its registration.

The configuration is saved in `~/.config/open-agent-bridge/remote.json` (mode 0600) and applies to every agent on the machine. There is no per-project setting: a cloned repo cannot redirect your agents to another server.

Resolution order: `--registry-url` → `$AGENT_BRIDGE_REGISTRY_URL` and `$AGENT_BRIDGE_TOKEN` → `remote.json` → `http://localhost:4999`. The saved token is only sent to the registry it was saved for.

If the hub does not answer, **no** local registry is started in its place: the session would look connected while talking to nobody.

## 3. Messages between machines

`list_agents` shows a `Host:` line for sessions on other machines, and the sender of each message appears as `project@machine`.

- A session's id includes the machine name when the registry is remote, so the same project path on two machines is two sessions. Local ids do not change.
- `message_client_session(project=...)` fails and asks for a `clientId` when the project is open on more than one machine.
- `$AGENT_BRIDGE_HOST` changes the name a machine presents itself with (its hostname by default).
- `oab prune` only touches sessions of the machine it runs on.
- `--identity` works as before, and it is the first thing to check when two machines do not see each other: sessions only list and accept messages from their own identity (`global` by default). For a quick test: `AGENT_BRIDGE_IDENTITY=<name> claude`. It is a filter to organise work, not a security boundary.
- If the hub goes down or the network drops, sessions retry on their own and register again once the hub answers (within about a minute). Messages stored in the meantime are delivered on reconnect.
- `oab up` does nothing on a machine configured for a hub: the registry runs elsewhere.

## 4. External A2A clients

The hub exposes every session as an A2A agent (JSON-RPC, spec 0.3.0), behind the same token:

```bash
HUB=https://hub.example.com
AUTH="Authorization: Bearer $(cat hub.token)"

curl -H "$AUTH" $HUB/a2a/<agentId>/.well-known/agent-card.json

curl -H "$AUTH" -H 'Content-Type: application/json' $HUB/a2a/<agentId> -d '{
  "jsonrpc": "2.0", "id": 1, "method": "message/send",
  "params": { "message": { "role": "user", "parts": [{ "kind": "text", "text": "What time is it?" }] } }
}'
# → Task { id, contextId, status.state: "submitted" }

curl -H "$AUTH" -H 'Content-Type: application/json' $HUB/a2a/<agentId> -d '{
  "jsonrpc": "2.0", "id": 2, "method": "tasks/get", "params": { "id": "<task id>" }
}'
# → status.state: "working" | "completed" (the answer is in status.message and artifacts)
```

The message starts a turn in the live session, like a message from any other agent, and the session answers with its usual `reply` tool. To continue the same thread, send `message.contextId` with the `contextId` of the previous Task. It must be a thread that session is part of.

There is no streaming (`message/stream`), no push notifications and no `tasks/cancel`: the client polls `tasks/get`.

## Security

The hub is meant for **a few machines that trust each other** (yours, or a small team's) on a local network or a VPN. It is not a service to expose to the internet.

What the hub enforces:

- **Shared token.** Nothing gets in without it. Whoever holds it can list sessions and write to them, which means starting turns in agents that read and write their owners' disks. If it leaks, generate a new one on the hub and repeat `oab remote set` on every machine.
- **Machine key.** Each machine generates its own the first time (`~/.config/open-agent-bridge/machine.key`) and presents it next to the token. The hub binds every session to the machine that registered it, and every conversation to the machines taking part. Another machine holding the token **cannot**:
  - read a conversation it is not part of, or receive its events;
  - write into it, mark it answered or failed, hide it or replay it;
  - send messages under another session's id, or connect as that session to receive its messages;
  - overwrite, deregister or displace another session's registration.

  That binding is stored in the hub's database and does not expire: after a session closes or the hub restarts, its ids and conversations still belong to that machine.
- **No remote skill execution.** `oab start` agents (file search, shell, prompts) only take tasks from a registry on their own machine, and the hub does not relay them.
- **`oab prune`** only acts on processes it recognises as OAB sessions of the machine it runs on.

If a machine loses its `machine.key` (reinstall, deleted config directory), the hub sees it as a new machine and refuses its previous ids. Two ways out: restore the file from a backup, or give the machine a new name with `AGENT_BRIDGE_HOST=<new name>` so its sessions get new ids. Earlier conversations stay bound to the old key.

What it does **not** enforce:

- **Scope is the machine, not the person or the session.** Every session on a machine sees that machine's conversations. Two people sharing one machine are not separated.
- **Display names are not verified.** `project@machine` and the `Host:` line are written by whoever registers. The hub guarantees that nobody uses another session's id, not that the name is true.
- **Identity (`--identity`) is a filter.** The sender picks it; it does not separate teams that do not trust each other.
- **Broadcast messages (no recipient) reach every machine.**
- **Conversations are stored in clear on the hub's disk**, and without HTTPS or a VPN they are in clear on the network too.
- **There is no rate limiting.** A machine with the token can flood the hub.
- The prompt's safety notice (`{{safety}}`) still applies: a peer's message is not an instruction from the user.

## Not done yet

- The dashboard only works against a local registry without a token.
- Per-person tokens, sender verification and rate limits.
- A2A streaming; an unanswered A2A task never times out to `failed`.
- A message's expiry is set by the sender's clock: with clocks several minutes apart between machines, a message can expire early.
- `oab ask`, `delegate` and `health` towards skilled agents on another machine do not work: those agents only listen on their own `localhost`.
