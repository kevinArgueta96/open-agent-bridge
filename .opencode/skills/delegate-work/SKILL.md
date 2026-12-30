---
name: delegate-work
description: Use when the user wants several agent sessions to work together through open-agent-bridge (oab) - coordinate or orchestrate a task, delegate part of it to Claude Code, Codex, OpenCode, pi or Antigravity, get a change reviewed by another agent, research in parallel, ask another model for a second opinion, or hand work over. Not for sending a single message.
---

# Delegate work

1. Read `agent_bridge_guide(topic="delegation")` from the open-agent-bridge MCP server. It has the recipes, the rules and the templates.
2. Before sending anything, tell the user the plan: the recipe and why it beats doing it alone, which part goes to which session, in which folder, and how you will check it. Each message starts a turn that costs tokens in someone's open session. Wait for their go-ahead unless they already gave it.
3. Follow the guide. You stay responsible for the result: check it yourself before calling it done.

If the guide has no `delegation` topic, the session runs an older open-agent-bridge: ask the user to update it and restart the session.
