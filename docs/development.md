# Development

> 🌐 **English** · [Español](./development.es.md)

## Requirements

- Node.js `>=22`
- `pnpm`

## Development install

```bash
pnpm install
cd dashboard && pnpm install
```

## Repository layout

```text
src/
  agent/
  cli/
  client/
  mcp/
  registry/
  skills/
  types/
dashboard/
dist/
PLAN.md
```

## Recommended workflow

### Backend

Start the registry:

```bash
pnpm run dev -- registry start
```

Start an agent:

```bash
pnpm run dev -- start .
```

Try it out:

```bash
pnpm run dev -- list
pnpm run dev -- ask <agent> "project info"
```

### Frontend

```bash
pnpm run dev:dashboard
```

## Builds

### Backend

```bash
pnpm run build
```

Output:

- TypeScript compiled to `dist/`
- the CLI and the MCP adapter bundled in `dist/cli/index.js` and `dist/cli/chunks/`

Find shipped files from `packageRoot` (`src/package-root.ts`), never from `import.meta.url`: bundling moves modules to another folder. Node keeps the compiled code in `~/.cache/open-agent-bridge/compile`; deleting it is safe.

### Dashboard

```bash
pnpm run build:dashboard
```

Output:

- Vite build in `dashboard/dist/`

### Combined build

```bash
pnpm run build:all
```

Actions:

1. builds the backend
2. builds the dashboard
3. copies `dashboard/dist` to `dist/dashboard`

## Public exports

From [`src/index.ts`](../src/index.ts):

- servers: `AgentServer`, `RegistryServer`
- clients: `A2AClient`, `RegistryClient`
- MCP: `McpAgentBridge`
- skills: `BaseSkill`, `SkillRegistry`, `StateGraph`, `CompiledGraph`, builtin skills
- types: A2A, JSON-RPC, skills and internal messages

## Project detection

The agent detects projects by the presence of:

- `package.json` -> `node`
- `Cargo.toml` -> `rust`
- `go.mod` -> `go`
- `pyproject.toml` or `setup.py` -> `python`
- `pom.xml` or `build.gradle` -> `java`

If it detects nothing:

- type `unknown`
- name based on the directory

## Maintenance considerations

- `RegistryServer` uses in-memory state; restarts clear the agent registry.
- Tasks also live in memory inside each `TaskStore`.
- `dashboard/dist` is an important artifact if you want to serve the UI from the registry.
- `dist/` and `dashboard/dist/` already exist in this repository; when documenting, do not assume they are always up to date.

## Visible technical limitations

- `A2AClient.sendTaskSubscribe()` and the associated SSE flow still have TODOs.
- `StateGraph` does not cover every case of complex graph execution.
- There are no automated tests in the repo today; current verification is through builds and manual testing.
- There is no authentication, authorization or persistence.

## Manual verification checklist

- `pnpm run build` at the root
- `cd dashboard && pnpm run build`
- `pnpm run dev -- registry start`
- `pnpm run dev -- start .`
- `pnpm run dev -- list`
- `pnpm run dev -- ask <agent> "project info"`
- open `http://localhost:4999/dashboard` if the dashboard was built
