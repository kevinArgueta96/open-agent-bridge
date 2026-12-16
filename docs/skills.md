# Skills

> 🌐 **English** · [Español](./skills.es.md)

## Overview

The builtin skills are registered in `createDefaultRegistry()` and represent the default operational capabilities of an agent.

References:

- [`src/skills/index.ts`](../src/skills/index.ts)
- [`src/skills/framework.ts`](../src/skills/framework.ts)

## Framework

Each skill extends `BaseSkill` and defines:

- `id`
- `name`
- `description`
- `tags`
- `inputSchema`
- `execute(input, context)`

`SkillRegistry` provides:

- `register(skill)`
- `get(id)`
- `list()`
- `findByTag(tag)`
- `toAgentSkills()`

## `file-search`

Purpose:

- search for files by glob inside the project

Input:

- `pattern`: required glob
- `rootDir`: optional
- `ignore`: optional, with defaults
- `limit`: optional, default `100`

Output:

- `files`
- `count`
- `truncated`
- `rootDir`

Example:

```json
{
  "pattern": "src/**/*.ts",
  "limit": 20
}
```

Use case:

- list controllers, routes, DTOs, configs or scripts inside a remote project

## `endpoint-find`

Purpose:

- detect endpoints and routes declared in the code

Input:

- `rootDir`: optional
- `framework`: `auto | express | nestjs | fastapi | spring | hono | fastify`
- `query`: optional

Output:

- `endpoints[]`
  - `method`
  - `path`
  - `file`
  - `line`
  - `symbol`
  - `framework`
- `count`
- `query`

Frameworks or patterns covered today:

- Express / router style
- NestJS decorators
- FastAPI decorators
- Spring mappings
- some Gin/Go-style patterns

Example:

```json
{
  "framework": "auto",
  "query": "payment"
}
```

Typical use:

- quickly locate HTTP routes by keyword
- inspect other agents' projects without manually opening each file

## `code-query`

Purpose:

- search for text or regex in code files

Input:

- `query`: text or regex
- `fileGlob`: optional, default `**/*`
- `rootDir`: optional
- `maxResults`: optional, default `50`
- `caseSensitive`: optional, default `false`

Output:

- `matches[]`
  - `file`
  - `line`
  - `content`
- `count`
- `truncated`
- `query`

Relevant behavior:

- tries to compile `query` as a regex
- if that fails, treats it as an escaped literal string
- ignores binaries and lockfiles

Example:

```json
{
  "query": "paymentRetry|retryPayment",
  "fileGlob": "src/**/*.ts",
  "maxResults": 25
}
```

## `prompt-execute`

Purpose:

- render a prompt template with `{{variable}}` placeholders

Input:

- `template`
- `variables`
- `context`
- `instruction`

Output:

- `prompt`
- `variablesUsed`
- `variablesMissing`
- `renderedLength`

Example:

```json
{
  "template": "Explica el flujo de {{feature}} en {{module}}",
  "variables": {
    "feature": "checkout",
    "module": "billing"
  },
  "instruction": "Resume el flujo y destaca riesgos"
}
```

Typical use:

- prepare reusable prompts for delegation between agents
- build instructions with context already interpolated

## Automatic skill inference

If `tasks/send` does not receive `metadata.skillId`, the router tries to infer a skill from the message:

- contains `endpoint`, `route` or `api` -> `endpoint-find`
- contains `search`, `find` or `grep` -> `code-query`
- contains `file` or `list` -> `file-search`
- contains `prompt` or `template` -> `prompt-execute`

If it detects none:

- the task completes with a default response containing project info
- it does not execute any skill

## StateGraph

The package also exports `StateGraph` and `CompiledGraph` as primitives inspired by LangGraph.

Current state:

- allows nodes, edges and conditional edges
- supports `invoke()` and `stream()`
- merges state through reducers
- does not implement a complete runtime for complex convergence or robust fan-in

Document this as an experimental utility, not as a mature subsystem.
