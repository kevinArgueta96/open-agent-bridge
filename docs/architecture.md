# Architecture

> 🌐 **English** · [Español](./architecture.es.md)

## Overview

`open-agent-bridge` is a local platform for discovery and communication between agents. The system is made up of:

- `RegistryServer`: central agent directory and event bus for real time.
- `AgentServer`: per-project endpoint that exposes the Agent Card, RPC and WebSocket.
- `A2AClient` and `RegistryClient`: clients for interacting with agents and the registry.
- `McpAgentBridge`: adapter that exposes agents and skills as MCP tools.
- `dashboard/`: Vue interface that consumes registry state and allows basic chat.

## Components

### RegistryServer

Main responsibilities:

- accept agent registration and deregistration
- keep heartbeat and health in memory
- expose the agent list over HTTP
- emit a snapshot and events over WebSocket
- serve the compiled dashboard if it exists
- receive task events from agents through `POST /events`

Main implementation:

- [`src/registry/server.ts`](../src/registry/server.ts)
- [`src/registry/store.ts`](../src/registry/store.ts)
- [`src/registry/events.ts`](../src/registry/events.ts)

Current health policy:

- heartbeat expected every 30 seconds from the agent
- agent marked as `unhealthy` after 90 seconds without a heartbeat
- agent removed after 5 minutes without a heartbeat

### AgentServer

Each agent represents a local project and exposes:

- Agent Card at `GET /.well-known/agent-card.json` (spec 0.3.0; `agent.json` as a legacy alias)
- JSON-RPC 2.0 at `POST /`
- health check at `GET /health`
- WebSocket at `WS /ws`

Responsibilities:

- detect the project type and name
- build the Agent Card
- register the available skills
- execute A2A methods and local methods
- register and maintain its presence in the registry
- publish task updates to the registry

Main implementation:

- [`src/agent/server.ts`](../src/agent/server.ts)
- [`src/agent/handlers.ts`](../src/agent/handlers.ts)
- [`src/agent/card.ts`](../src/agent/card.ts)
- [`src/agent/project-detector.ts`](../src/agent/project-detector.ts)

### Skills

The builtin skills are loaded from `createDefaultRegistry()`:

- `file-search`
- `endpoint-find`
- `code-query`
- `prompt-execute`

Framework and runtime:

- [`src/skills/framework.ts`](../src/skills/framework.ts)
- [`src/skills/index.ts`](../src/skills/index.ts)
- [`src/skills/state-graph.ts`](../src/skills/state-graph.ts)

### MCP Adapter

`McpAgentBridge` takes the registry state and translates it into:

- MCP meta-tools
- tools per skill and per agent
- MCP resources
- MCP prompts

It can run over:

- `stdio` for local MCP clients
- HTTP/SSE for remote clients or testing

Implementation:

- [`src/mcp/adapter.ts`](../src/mcp/adapter.ts)

### Dashboard

The Vue dashboard:

- listens to the registry WebSocket
- shows agents and health states
- shows `task.update` events
- lets you send `tasks/send` over HTTP to an agent

Reference:

- [`docs/dashboard.md`](dashboard.md)
- [`dashboard/ARCHITECTURE.md`](../dashboard/ARCHITECTURE.md)

## Main flow

```text
1. RegistryServer starts on localhost:4999
2. AgentServer starts in a local project
3. AgentServer detects the project type and skills
4. AgentServer registers through POST /agents
5. AgentServer sends a heartbeat to /agents/:id/heartbeat
6. Dashboard and clients query /agents or subscribe to /ws
7. A client sends tasks through POST / to the agent
8. The agent executes the skill and publishes task.update to /events
9. The registry relays task.update to the dashboards through /ws
```

## Protocols and contracts

### Registry HTTP

Endpoints:

- `POST /agents`
- `DELETE /agents/:id`
- `POST /agents/:id/heartbeat`
- `GET /agents`
- `GET /agents/:id`
- `GET /health`
- `POST /events`

### Registry WebSocket

Endpoint:

- `WS /ws`

Messages emitted:

- `snapshot`
- `agent.registered`
- `agent.deregistered`
- `agent.heartbeat`
- `agent.unhealthy`
- `agent.removed`
- `task.update`

### Agent HTTP

Endpoints:

- `GET /.well-known/agent-card.json` (and `agent.json` as a legacy alias)
- `POST /`
- `GET /health`

### Agent WebSocket

Endpoint:

- `WS /ws`

Current behavior:

- on connect, the server sends `agent.hello`
- the client can send JSON-RPC
- the server responds over the same socket

## Core types

The main public contracts live in:

- [`src/types/a2a.ts`](../src/types/a2a.ts)
- [`src/types/jsonrpc.ts`](../src/types/jsonrpc.ts)
- [`src/types/messages.ts`](../src/types/messages.ts)
- [`src/types/skills.ts`](../src/types/skills.ts)

Key types:

- `AgentCard`
- `AgentSkill`
- `Task`
- `TaskStatus`
- `JsonRpcRequest`
- `JsonRpcResponse`
- `RegistryEntry`
- `SkillDefinition`
- `SkillContext`

## Design decisions visible in the code

- The whole system is optimized for local use and simple discovery between processes.
- The registry uses in-process memory; there is no persistence.
- Communication between agents and the dashboard relies on HTTP + WebSocket, not on external queues.
- MCP is an adapter layer; it is not the core of the system.
- The dashboard depends on the registry as the single source of truth for agents and traces.

## Current limitations

- No authentication by default. The registry accepts a shared token so it can be exposed to other machines (see [network-hub.md](./network-hub.md)); there is no per-person identity.
- There is no persistent storage for agents, tasks or traces.
- A2A task streaming is not finished end to end.
- `StateGraph` does not implement a complete convergence and fan-in engine.
- Project detection is heuristic, based on known files.
