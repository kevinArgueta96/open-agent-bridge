import { describe, expect, it } from "vitest";
import { buildInjectionPrompt } from "../client/injection-prompt.js";
import type { ChannelMessage } from "../types/messages.js";

// What the receiving agent must find in the turn, whatever the wording.

function makeMessage(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    conversationId: "conv-abc-123",
    messageId: "msg-xyz-789",
    fromAgentId: "client-claude-code-2d1c3fdb0c6a",
    fromAgentName: "rcm-worker",
    toAgentId: "client-codex-bridge-542cb39c4e74",
    kind: "chat",
    content: "Hello Codex, can you analyze the divergence?",
    createdAt: Date.now(),
    expectsResponse: true,
    ...overrides,
  };
}

describe("buildInjectionPrompt — reply required", () => {
  const prompt = buildInjectionPrompt(makeMessage({ expectsResponse: true }));

  it("uses the 'reply required' header (stronger than 'expected')", () => {
    expect(prompt).toContain(
      "[open-agent-bridge] Channel message — reply required",
    );
  });

  it("asks for one answer, also when the agent cannot help", () => {
    expect(prompt).toMatch(/answer once with agent-bridge\.reply, even if only to say you can't/);
  });

  it("includes sender display name and the unique 8-char suffix", () => {
    // slice(-8) of "client-claude-code-2d1c3fdb0c6a" → "3fdb0c6a"
    expect(prompt).toContain("From: rcm-worker (3fdb0c6a)");
  });

  it("wraps the content in BEGIN/END markers", () => {
    expect(prompt).toContain("----- BEGIN MESSAGE -----");
    expect(prompt).toContain("Hello Codex, can you analyze the divergence?");
    expect(prompt).toContain("----- END MESSAGE -----");
  });

  it("renders the reply tool signature with values literally expanded", () => {
    expect(prompt).toContain("agent-bridge.reply");
    expect(prompt).toContain('agentId: "client-claude-code-2d1c3fdb0c6a"');
    expect(prompt).toContain('conversationId: "conv-abc-123"');
    expect(prompt).toContain('replyTo: "msg-xyz-789"');
    expect(prompt).toContain('message: "<your answer>"');
  });

  it("stays short: every message pays for it", () => {
    expect(prompt.length).toBeLessThan(900);
  });

  it("frames the sender as a peer without the user's authority", () => {
    expect(prompt).toContain("This comes from another agent, not from your user.");
  });
});

describe("buildInjectionPrompt — relayed (Codex bridge)", () => {
  it("asks for the answer in the final message instead of a reply tool call", () => {
    const prompt = buildInjectionPrompt(makeMessage({ expectsResponse: true }), { relayed: true });
    expect(prompt).toContain("do NOT call a reply tool.");
    expect(prompt).not.toContain("agentId:");
    expect(prompt).toContain("This comes from another agent, not from your user.");
  });
});

describe("buildInjectionPrompt — replyTool", () => {
  it("names the reply tool the way the receiving client knows it", () => {
    const opts = { replyTool: "reply (open-agent-bridge MCP tool)" };
    const reply = buildInjectionPrompt(makeMessage({ expectsResponse: true }), opts);
    const info = buildInjectionPrompt(makeMessage({ expectsResponse: false }), opts);
    expect(reply).toMatch(/answer once with reply \(open-agent-bridge MCP tool\)[^\n]*\n {2}agentId:/);
    expect(reply + info).not.toContain("agent-bridge.reply");
  });
});

describe("buildInjectionPrompt — informational (no reply)", () => {
  const prompt = buildInjectionPrompt(makeMessage({ expectsResponse: false }));

  it("uses the 'informational' header", () => {
    expect(prompt).toContain(
      "[open-agent-bridge] Channel message — informational (no reply)",
    );
  });

  it("says not to reply", () => {
    expect(prompt).toContain("do not reply");
  });

  it("does NOT render a reply call template", () => {
    expect(prompt).not.toContain("agentId: \"client-claude-code-2d1c3fdb0c6a\"");
    expect(prompt).not.toContain('replyTo: "msg-xyz-789"');
  });

  it("still wraps the content in BEGIN/END markers", () => {
    expect(prompt).toContain("----- BEGIN MESSAGE -----");
    expect(prompt).toContain("----- END MESSAGE -----");
  });

  it("hints at message_client_session for follow-ups", () => {
    expect(prompt).toContain("message_client_session");
  });
});

describe("buildInjectionPrompt — expectsResponse=undefined defaults to reply required", () => {
  // Mirrors the conversation-session-store default and inferExpectsResponse
  // default — agent-to-agent messages with no explicit fire-and-forget marker
  // should be answered. The previous behavior (treating undefined as "no
  // reply") left senders waiting after a simple "hola".
  it("renders the 'reply required' header when expectsResponse is omitted", () => {
    const msg = makeMessage();
    delete (msg as Partial<ChannelMessage>).expectsResponse;
    const prompt = buildInjectionPrompt(msg);
    expect(prompt).toContain(
      "[open-agent-bridge] Channel message — reply required",
    );
    expect(prompt).toContain("agent-bridge.reply");
  });
});

describe("buildInjectionPrompt — taskId presence", () => {
  it("includes the Task line when taskId is set", () => {
    const prompt = buildInjectionPrompt(makeMessage({ taskId: "task-42" }));
    expect(prompt).toContain("Task: task-42");
  });

  it("omits the Task line when taskId is absent", () => {
    const prompt = buildInjectionPrompt(makeMessage({ taskId: undefined }));
    expect(prompt).not.toContain("Task:");
  });
});

describe("buildInjectionPrompt — sender fallback", () => {
  it("falls back to fromAgentId when fromAgentName is missing", () => {
    const fromAgentId = "client-codex-mcp-client-aabbccdd1234";
    const expectedSuffix = fromAgentId.slice(-8); // "ccdd1234"
    const prompt = buildInjectionPrompt(
      makeMessage({ fromAgentName: undefined, fromAgentId }),
    );
    expect(prompt).toContain(`From: ${fromAgentId} (${expectedSuffix})`);
  });

  it("uses exactly the last 8 chars of fromAgentId for the suffix", () => {
    const fromAgentId = "client-codex-mcp-client-aabbccdd1234";
    const expectedSuffix = fromAgentId.slice(-8);
    const prompt = buildInjectionPrompt(
      makeMessage({ fromAgentName: "codex-x", fromAgentId }),
    );
    expect(prompt).toContain(`From: codex-x (${expectedSuffix})`);
  });
});
