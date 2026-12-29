// A2A at the edge of the registry: any A2A client can message a client session.
//
//   GET  /a2a/:agentId/.well-known/agent-card.json
//   POST /a2a/:agentId   JSON-RPC  message/send | tasks/get
//
// The session answers with its usual `reply` tool; nothing on the agent side
// knows the sender spoke A2A. A Task is a view over the channel store — its id
// is the channel messageId, its state comes from that message's acks and reply —
// so the gateway keeps no state of its own.
//
// ponytail: no message/stream, push notifications or tasks/cancel. Callers poll
// tasks/get; add streaming when a caller needs partial output.
import type { Express, Request, Response } from "express";
import type { AgentCard, Message, Task, TaskState } from "../types/a2a.js";
import { RpcErrorCodes } from "../types/jsonrpc.js";
import type { ChannelConversationSnapshot, ChannelMessage, RegistryEntry } from "../types/messages.js";

/** Sender id stamped on messages that came in through the gateway. Replies are
 *  addressed to it; no session is connected under it, so they just get stored. */
export const A2A_GATEWAY_SENDER = "a2a-gateway";

export interface A2aGatewayDeps {
  getAgent(agentId: string): RegistryEntry | undefined;
  getMessage(messageId: string): ChannelMessage | undefined;
  getConversation(conversationId: string): ChannelConversationSnapshot | undefined;
  /** Store and deliver a channel message, exactly as POST /channel/messages does. */
  accept(body: Partial<ChannelMessage>): ChannelMessage;
  /** Base URL callers reach the registry at; falls back to the request's own. */
  publicUrl?: string;
  /** Whether callers must present a bearer token (advertised in the card). */
  tokenRequired: boolean;
}

const textMessage = (role: Message["role"], text: string, messageId: string): Message => ({
  kind: "message",
  messageId,
  role,
  parts: [{ type: "text", kind: "text", text }],
});

/** Text of an A2A message; parts may use `kind` (0.3.0) or `type` (legacy). */
function textOf(message: unknown): string {
  const parts = (message as { parts?: Array<{ kind?: string; type?: string; text?: unknown }> } | undefined)?.parts ?? [];
  return parts
    .filter((part) => (part.kind ?? part.type) === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim();
}

/** The A2A Task for a message that entered through the gateway. Pure. */
export function taskFromConversation(request: ChannelMessage, conversation: ChannelConversationSnapshot | undefined): Task {
  const reply = conversation?.messages.find((m) => m.replyTo === request.messageId);
  const acks = conversation?.acknowledgements.filter((a) => a.messageId === request.messageId) ?? [];
  const states = new Set(acks.map((a) => a.state));
  const state: TaskState = reply ? "completed" : states.has("failed") ? "failed" : states.size > 0 ? "working" : "submitted";
  const replyMessage = reply ? textMessage("agent", reply.content, reply.messageId) : undefined;
  const reason = state === "failed" ? acks.find((a) => a.state === "failed")?.detail : undefined;
  const statusMessage = replyMessage ?? (reason ? textMessage("agent", reason, `${request.messageId}-failed`) : undefined);
  return {
    kind: "task",
    id: request.messageId,
    contextId: request.conversationId,
    status: { state, message: statusMessage, timestamp: new Date(reply?.createdAt ?? request.createdAt ?? Date.now()).toISOString() },
    history: [textMessage("user", request.content, request.messageId), ...(replyMessage ? [replyMessage] : [])],
    artifacts: replyMessage ? [{ name: "reply", parts: replyMessage.parts, index: 0 }] : [],
  };
}

export function mountA2aGateway(app: Express, deps: A2aGatewayDeps): void {
  const session = (agentId: string) => {
    const entry = deps.getAgent(agentId);
    return entry?.entryType === "client" ? entry : undefined;
  };

  const serveCard = (req: Request, res: Response) => {
    const entry = session(String(req.params["agentId"]));
    if (!entry) {
      res.status(404).json({ error: "No such session" });
      return;
    }
    const base = deps.publicUrl ?? `${req.protocol}://${req.get("host")}`;
    const card: AgentCard = {
      name: entry.host ? `${entry.projectName}@${entry.host}` : entry.projectName,
      description: `${entry.clientInfo?.clientName ?? "Agent"} session working on ${entry.projectName}, reached through open-agent-bridge. Messages start a turn in the live session; poll tasks/get for the answer.`,
      url: `${base}/a2a/${encodeURIComponent(entry.agentId)}`,
      version: "0.1.0",
      protocolVersion: "0.3.0",
      preferredTransport: "JSONRPC",
      provider: { organization: "open-agent-bridge" },
      capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "chat", name: "Chat", description: "Ask the agent working in this project.", tags: ["chat"] }],
      ...(deps.tokenRequired
        ? ({ securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] } as unknown as Partial<AgentCard>)
        : {}),
    } as AgentCard;
    res.json(card);
  };
  app.get("/a2a/:agentId/.well-known/agent-card.json", serveCard);
  app.get("/a2a/:agentId/.well-known/agent.json", serveCard);

  app.post("/a2a/:agentId", (req, res) => {
    const rpc = (req.body ?? {}) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    const id = rpc.id ?? null;
    const fail = (code: number, message: string) => res.json({ jsonrpc: "2.0", id, error: { code, message } });
    const params = rpc.params ?? {};

    if (rpc.method === "tasks/get") {
      const request = typeof params["id"] === "string" ? deps.getMessage(params["id"]) : undefined;
      // Only tasks created here, for this session: the gateway is not a way to
      // read other agents' conversations.
      if (!request || request.fromAgentId !== A2A_GATEWAY_SENDER || request.toAgentId !== req.params["agentId"]) {
        fail(RpcErrorCodes.TASK_NOT_FOUND, "Task not found");
        return;
      }
      res.json({ jsonrpc: "2.0", id, result: taskFromConversation(request, deps.getConversation(request.conversationId)) });
      return;
    }

    if (rpc.method !== "message/send" && rpc.method !== "tasks/send") {
      fail(RpcErrorCodes.METHOD_NOT_FOUND, `Method not supported: ${String(rpc.method)}`);
      return;
    }

    const entry = session(String(req.params["agentId"]));
    if (!entry) {
      fail(RpcErrorCodes.INVALID_PARAMS, "No such session");
      return;
    }
    const message = params["message"] as { contextId?: string; metadata?: { sender?: unknown; expectsResponse?: unknown } } | undefined;
    const content = textOf(message);
    if (!content) {
      fail(RpcErrorCodes.INVALID_PARAMS, "message.parts must carry text");
      return;
    }
    const contextId = message?.contextId ?? params["contextId"];
    // A caller-chosen contextId must not write into (or revive) a thread the
    // target session is not part of.
    const thread = typeof contextId === "string" ? deps.getConversation(contextId) : undefined;
    if (thread?.messages.length && !thread.messages.some((m) => m.toAgentId === entry.agentId || m.fromAgentId === entry.agentId)) {
      fail(RpcErrorCodes.INVALID_PARAMS, "contextId belongs to another conversation");
      return;
    }
    const sender = message?.metadata?.sender;
    const stored = deps.accept({
      conversationId: typeof contextId === "string" ? contextId : undefined,
      fromAgentId: A2A_GATEWAY_SENDER,
      fromAgentName: typeof sender === "string" && sender ? `${sender.slice(0, 60)} (A2A)` : "A2A client",
      toAgentId: entry.agentId,
      kind: "chat",
      content,
      requiresAck: true,
      // A2A callers want an answer unless they say the message is only a notice.
      expectsResponse: message?.metadata?.expectsResponse !== false,
      // Receivers drop messages from another channel namespace.
      identity: entry.identity,
    });
    res.json({ jsonrpc: "2.0", id, result: taskFromConversation(stored, deps.getConversation(stored.conversationId)) });
  });
}
