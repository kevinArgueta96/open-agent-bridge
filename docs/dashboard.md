# Dashboard

> 🌐 **English** · [Español](./dashboard.es.md)

## Overview

The dashboard is a Vue 3 SPA for observing connected agents, viewing task events and sending simple messages to an agent.

Technologies:

- Vue 3
- Pinia
- Vue Router
- Vite
- Tailwind CSS v4
- `@vueuse/core` for WebSocket

References:

- [`dashboard/package.json`](../dashboard/package.json)
- [`dashboard/ARCHITECTURE.md`](../dashboard/ARCHITECTURE.md)

## Getting started

### Development

```bash
cd dashboard
pnpm run dev
```

By default:

- Vite at `http://localhost:5173`
- proxy to `http://localhost:4999` for `/agents`, `/health`, `/events`
- WebSocket proxy to `ws://localhost:4999/ws`

### Build

```bash
cd dashboard
pnpm run build
```

### Served from the registry

If `dashboard/dist` exists, the registry serves static files at:

```text
http://localhost:4999/dashboard
```

If it does not exist, it responds:

```text
Dashboard not built. Run: pnpm run build:dashboard
```

## Environment variables

Defined in [`dashboard/.env.example`](../dashboard/.env.example):

- `VITE_REGISTRY_URL=http://localhost:4999`
- `VITE_REGISTRY_WS=ws://localhost:4999/ws`

Defaults in code:

- registry HTTP: `http://localhost:4999`
- registry WS: `ws://localhost:4999/ws`

## Views

### `DashboardView`

Three-panel layout:

- left: agents
- center: trace timeline
- right: chat

Reference:

- [`dashboard/src/views/DashboardView.vue`](../dashboard/src/views/DashboardView.vue)

### `AgentDetailView`

Details of an agent:

- health
- connection
- project data
- skill list
- full Agent Card

Reference:

- [`dashboard/src/views/AgentDetailView.vue`](../dashboard/src/views/AgentDetailView.vue)

## Stores

### `useRegistryStore`

Responsibilities:

- connect to `VITE_REGISTRY_WS`
- maintain `Map<agentId, RegistryAgent>`
- process `snapshot` and agent events
- reconnect with exponential backoff

Reference:

- [`dashboard/src/stores/registry.ts`](../dashboard/src/stores/registry.ts)

### `useTraceStore`

Responsibilities:

- listen for `task.update`
- maintain a circular buffer of events
- filter by agent, skill or status

Reference:

- [`dashboard/src/stores/trace.ts`](../dashboard/src/stores/trace.ts)

### `useChatStore`

Responsibilities:

- keep track of the selected agent
- send `tasks/send` over HTTP to the agent
- format the response into chat messages

Reference:

- [`dashboard/src/stores/chat.ts`](../dashboard/src/stores/chat.ts)

## Chat behavior

The chat:

- does not use a real AG-UI protocol at runtime, even though there are related dependencies
- sends a JSON-RPC `tasks/send` request over HTTP
- takes `artifacts` from the response and concatenates them into text
- models a `streaming` state in the UI, but does not receive real chunks

This must be documented as chat without real streaming.

## Visible components

- `AppHeader`
- `AgentGrid`
- `AgentCard`
- `TraceTimeline`
- `TraceFilters`
- `TraceEntry`
- `PayloadViewer`
- `AgentChat`
- `AgentSelector`
- `ChatMessage`

## Data flow

```text
Registry WS (/ws)
  -> useRegistryStore updates agents
  -> useTraceStore adds task.update

Chat UI
  -> POST JSON-RPC tasks/send to the AgentServer
  -> Task response
  -> artifacts rendered in the right panel
```

## Current risks and limitations

- It depends entirely on the registry for real-time state.
- If the registry is not up, the UI is left without agents or traces.
- The chat does not do true streaming even though the UI shows a sending state.
- The `/dashboard` route served by the registry depends on a previous dashboard build existing.
