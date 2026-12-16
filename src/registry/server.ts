// Registry HTTP server — central discovery service on :4999
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { AgentStore } from "./store.js";
import { RegistryEventBus } from "./events.js";
import { ChannelStore, registryDbPath } from "./channel-store.js";
import { HubAccess, MACHINE_HEADER, machineIdOf } from "./hub-access.js";
import { mountA2aGateway } from "./a2a-gateway.js";
import type { RegistryEvent } from "./events.js";
import { sameMachine } from "../types/messages.js";
import type {
  AgentRegistration,
  AgentListFilter,
  AgentMessage,
  ChannelAck,
  ChannelMessage,
} from "../types/messages.js";

const REGISTRY_PORT = 4999;
const HEALTH_CHECK_INTERVAL_MS = 60_000;
const ACK_SWEEP_INTERVAL_MS = 60_000;
const CONVERSATION_CLEANUP_INTERVAL_MS = 60 * 60_000; // hourly
const CONVERSATION_RETENTION_MS = 30 * 24 * 60 * 60_000; // 30 days
// Resolved (answered/failed) threads are pruned aggressively so a burst of
// handled traffic never buries or stalls fresh messages in any inbox.
const TERMINAL_SWEEP_INTERVAL_MS = 5 * 60_000; // every 5 min
const TERMINAL_RETENTION_MS = 60 * 60_000; // keep resolved threads 60 min

// Resolve the built dashboard. In a production/global install it ships next to
// the compiled server at dist/dashboard (`build:all` copies it there). In dev
// (tsx from src/) it lives at <repo>/dashboard/dist. Prefer the shipped copy and
// fall back to the dev path so both `node dist/...` and `pnpm dev` serve assets.
// fileURLToPath (not URL.pathname): pathname leaves spaces percent-encoded
// ("10.%20PERSONAL"), so existsSync fails on any repo path containing a space.
const dashboardDir =
  [
    new URL("../dashboard", import.meta.url), // dist/registry -> dist/dashboard (shipped)
    new URL("../../dashboard/dist", import.meta.url), // src/registry -> <repo>/dashboard/dist (dev)
  ]
    .map((u) => fileURLToPath(u))
    .find((p) => existsSync(p)) ?? fileURLToPath(new URL("../dashboard", import.meta.url));

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export interface RegistryServerOptions {
  /** Address to bind. Anything other than loopback requires `token`. */
  host?: string;
  /** Shared secret every HTTP request and WebSocket upgrade must present as
   *  `Authorization: Bearer <token>`. Unset = open, loopback-only registry. */
  token?: string;
  /** Base URL other machines reach this registry at (A2A agent cards). */
  publicUrl?: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

export class RegistryServer {
  private eventBus = new RegistryEventBus();
  private store = new AgentStore(this.eventBus);
  private channelStore: ChannelStore;
  private access: HubAccess;
  private app = express();
  private httpServer: ReturnType<typeof createServer> | null = null;
  private healthCheckTimer: NodeJS.Timeout | null = null;
  private ackSweepTimer: NodeJS.Timeout | null = null;
  private conversationCleanupTimer: NodeJS.Timeout | null = null;
  private terminalSweepTimer: NodeJS.Timeout | null = null;
  private wsClients = new Set<WebSocket>();
  private agentWsMap = new Map<string, WebSocket>();

  private readonly host: string;
  private readonly tokenDigest: Buffer | null;

  constructor(private readonly port = REGISTRY_PORT, options: RegistryServerOptions = {}) {
    this.host = options.host ?? "localhost";
    this.channelStore = new ChannelStore(registryDbPath(this.port, REGISTRY_PORT));
    this.access = new HubAccess(this.channelStore);
    // An id is free again once its session is gone.
    this.eventBus.on("event", (event: RegistryEvent) => {
      if (event.type !== "agent.deregistered" && event.type !== "agent.removed") return;
      const agentId = (event.data as { agentId?: string } | undefined)?.agentId;
      if (agentId && !this.store.get(agentId)) this.access.release(agentId);
    });
    this.tokenDigest = options.token ? sha256(options.token) : null;
    // A registry reachable from the network injects turns into agents that can
    // read and write the user's disk — never expose it without a token.
    if (!this.tokenDigest && !LOOPBACK_HOSTS.has(this.host)) {
      throw new Error(`Refusing to bind the registry to ${this.host} without a token. Set AGENT_BRIDGE_TOKEN or pass --token-file.`);
    }
    this.setupRoutes();
    mountA2aGateway(this.app, {
      getAgent: (agentId) => this.store.get(agentId),
      getMessage: (messageId) => this.channelStore.getMessage(messageId),
      getConversation: (conversationId) => this.channelStore.getConversation(conversationId),
      accept: (body) => this.acceptChannelMessage(body).message,
      publicUrl: options.publicUrl?.replace(/\/+$/, ""),
      tokenRequired: this.tokenDigest !== null,
    });
  }

  /** True when no token is configured, or the header carries the right one.
   *  Digests are compared so the check is constant-time for any input length. */
  private isAuthorized(header: string | undefined): boolean {
    if (!this.tokenDigest) return true;
    const presented = /^Bearer (.+)$/.exec(header ?? "")?.[1];
    return presented !== undefined && timingSafeEqual(sha256(presented), this.tokenDigest);
  }

  private setupRoutes(): void {

    // CORS headers for browser access
    // Open only for the token-less local registry: with a token, no other
    // origin gets to call the API from a browser.
    this.app.use((_req, res, next) => {
      if (!this.tokenDigest) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      }
      next();
    });

    // Handle preflight (Express 5 requires named wildcard)
    this.app.options("/{*path}", (_req, res) => {
      res.sendStatus(204);
    });

    // Token gate. /health stays open so clients can tell "down" from
    // "unauthorized"; the dashboard's static files carry no data.
    this.app.use((req, res, next) => {
      if (req.path === "/health" || req.path.startsWith("/dashboard") || this.isAuthorized(req.headers.authorization)) {
        next();
        return;
      }
      res.status(401).json({ error: "Missing or invalid registry token" });
    });

    // After the gate: nobody without the token gets a body parsed.
    this.app.use(express.json());

    // Dashboard static files
    if (existsSync(dashboardDir)) {
      this.app.use("/dashboard", express.static(dashboardDir));
    } else {
      this.app.get("/dashboard", (_req, res) => {
        res.status(503).send(
          "Dashboard not built. Run: pnpm run build:dashboard"
        );
      });
    }

    // Register an agent
    this.app.post("/agents", (req, res) => {
      const registration = req.body as AgentRegistration;
      // The store and every listing assume these exist; one malformed entry
      // must not make filters throw for everybody.
      if (
        typeof registration?.agentId !== "string" || !registration.agentId || registration.agentId.length > 200 ||
        typeof registration.name !== "string" || typeof registration.projectPath !== "string" ||
        !Array.isArray(registration.card?.skills)
      ) {
        res.status(400).json({ error: "agentId, name, projectPath and card.skills are required" });
        return;
      }
      const machine = this.machineOf(req);
      if (this.tokenDigest) {
        if (!machine) {
          res.status(400).json({ error: "This registry needs a machine key: update open-agent-bridge on this machine" });
          return;
        }
        if (!this.access.claim(registration.agentId, machine)) {
          res.status(403).json({ error: "This agent id belongs to a session on another machine" });
          return;
        }
      }
      const entry = this.store.register(registration, (existingId) => !this.access.isForeign(existingId, machine));
      res.status(201).json(entry);
    });

    // Deregister an agent
    this.app.delete("/agents/:id", (req, res) => {
      if (this.access.isForeign(req.params.id, this.machineOf(req))) {
        res.status(403).json({ error: "This agent belongs to another machine" });
        return;
      }
      const removed = this.store.deregister(req.params.id);
      res.json({ removed });
    });

    // Heartbeat
    this.app.post("/agents/:id/heartbeat", (req, res) => {
      if (this.access.isForeign(req.params.id, this.machineOf(req))) {
        res.status(403).json({ error: "This agent belongs to another machine" });
        return;
      }
      const updated = this.store.heartbeat(req.params.id);
      if (!updated) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      // `connected` lets a session that lost its socket (superseded by a sibling
      // that has since exited) notice nobody is listening for it and reconnect.
      res.json({ ok: true, timestamp: Date.now(), connected: this.hasLiveSocket(req.params.id) });
    });

    // List agents (with optional filters)
    this.app.get("/agents", (req, res) => {
      const filter: AgentListFilter = {
        skill: req.query.skill as string | undefined,
        project: req.query.project as string | undefined,
        healthy: req.query.healthy === "true" ? true : req.query.healthy === "false" ? false : undefined,
        entryType: req.query.entryType as "agent" | "client" | undefined,
      };
      res.json(this.store.list(filter).map((entry) => ({ ...entry, connected: this.hasLiveSocket(entry.agentId) })));
    });

    // Get specific agent
    this.app.get("/agents/:id", (req, res) => {
      const entry = this.store.get(req.params.id);
      if (!entry) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      res.json(entry);
    });

    // Registry health
    this.app.get("/health", (_req, res) => {
      res.json({
        status: "ok",
        agents: this.store.count(),
        wsConnections: this.agentWsMap.size,
        wsDashboardClients: this.wsClients.size,
        timestamp: new Date().toISOString(),
      });
    });

    // AG-UI SSE proxy — forward streaming from dashboard → agent
    // Avoids cross-origin fetch issues; dashboard uses /agents/:id/ag-ui (same-origin via proxy)
    this.app.post("/agents/:id/ag-ui", async (req, res) => {
      // The target URL comes from whoever registered the agent. On a shared
      // registry that is another machine choosing where this host connects.
      if (this.tokenDigest) {
        res.status(403).json({ error: "Not available on a shared registry" });
        return;
      }
      const entry = this.store.get(req.params.id);
      if (!entry || !entry.url) {
        res.status(404).json({ error: "Agent not found or has no URL" });
        return;
      }

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.flushHeaders();

      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      req.on("close", () => { reader?.cancel(); });

      try {
        const upstream = await fetch(`${entry.url}/ag-ui`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(req.body),
        });

        if (!upstream.ok || !upstream.body) {
          res.write(`data: ${JSON.stringify({ type: "RUN_ERROR", message: `Agent HTTP ${upstream.status}` })}\n\n`);
          res.end();
          return;
        }

        reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done || !res.writable) break;
          res.write(value);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.write(`data: ${JSON.stringify({ type: "RUN_ERROR", message: msg })}\n\n`);
      }
      res.end();
    });

    // Task lifecycle events from agents
    this.app.post("/events", (req, res) => {
      const { agentId, agentName, taskId, state, skillId, timestamp, payload, clientId, clientName } = req.body as {
        agentId: string;
        agentName: string;
        taskId: string;
        state: string;
        skillId?: string;
        timestamp: string;
        payload?: unknown;
        clientId?: string;
        clientName?: string;
      };

      if (this.access.isForeign(agentId, this.machineOf(req))) {
        res.status(403).json({ error: "This agent belongs to another machine" });
        return;
      }
      const event: RegistryEvent = {
        type: "task.update",
        timestamp: timestamp ?? new Date().toISOString(),
        data: { agentId, agentName, taskId, state, skillId, timestamp, payload, clientId, clientName },
      };

      this.eventBus.broadcast(event);
      res.json({ ok: true });
    });

    // Push a notification to the Claude terminal via claude/channel
    this.app.post("/notify-claude", (req, res) => {
      const { agentId, agentName, toAgentId, content, meta, conversationId, messageId, replyTo, taskId, requiresAck, expectsResponse, expiresAt } = req.body as {
        agentId?: string;
        agentName?: string;
        toAgentId?: string;
        content: string;
        meta?: Record<string, unknown>;
        conversationId?: string;
        messageId?: string;
        replyTo?: string;
        taskId?: string;
        requiresAck?: boolean;
        expectsResponse?: boolean;
        expiresAt?: number;
      };

      if (!content) {
        res.status(400).json({ error: "content is required" });
        return;
      }
      const machine = this.machineOf(req);
      const refusal = this.refusesMessage({ fromAgentId: agentId, conversationId }, machine);
      if (refusal) {
        res.status(403).json({ error: refusal });
        return;
      }

      const { message, created } = this.channelStore.createMessage({
        conversationId,
        messageId,
        replyTo,
        fromAgentId: agentId ?? "unknown",
        fromAgentName: agentName,
        taskId,
        toAgentId: toAgentId ?? "claude",
        kind: "chat",
        content,
        meta,
        expiresAt,
        requiresAck,
        expectsResponse,
      });

      // Idempotency: if a duplicate `messageId` was posted (e.g. client retried due
      // to a transient network error), the store returns the original row and we
      // suppress the rebroadcast so receivers don't see it twice.
      if (created) {
        this.access.grantForMessage(message, machine);
        this.eventBus.broadcast({
          type: "channel.message",
          timestamp: new Date().toISOString(),
          data: message,
        });

        // Backward-compatible event for older listeners
        this.eventBus.broadcast({
          type: "claude.notify",
          timestamp: new Date().toISOString(),
          data: { agentId, agentName, content, meta, conversationId: message.conversationId, messageId: message.messageId },
        });

        // Targeted delivery: if message has a specific recipient, send directly to their WS.
        // sendToAgent evicts the agentWsMap entry if the socket has died since the
        // last keepalive cycle.
        if (message.toAgentId) {
          this.sendToAgent(message.toAgentId, {
            type: "channel.message",
            timestamp: new Date().toISOString(),
            data: message,
          });
        }
      }

      res.json({ ok: true, conversationId: message.conversationId, messageId: message.messageId, deduplicated: !created });
    });

    this.app.post("/channel/messages", (req, res) => {
      const body = req.body as Partial<ChannelMessage>;

      if (!body.content || !body.fromAgentId || !body.kind) {
        res.status(400).json({ error: "fromAgentId, kind and content are required" });
        return;
      }

      const machine = this.machineOf(req);
      const refusal = this.refusesMessage(body, machine);
      if (refusal) {
        res.status(403).json({ error: refusal });
        return;
      }
      const { message, created } = this.acceptChannelMessage(body, machine);
      // A repeated messageId echoes the stored row: only to someone in its thread.
      if (!created && !this.mayUseConversation(message.conversationId, machine)) {
        res.status(403).json({ error: "Not a participant of this conversation" });
        return;
      }
      res.status(created ? 201 : 200).json({ ...message, deduplicated: !created });
    });

    this.app.post("/channel/acks", (req, res) => {
      const body = req.body as ChannelAck;
      if (!body.conversationId || !body.messageId || !body.state || !body.actorId || !body.actorType) {
        res.status(400).json({ error: "conversationId, messageId, state, actorId and actorType are required" });
        return;
      }

      const machine = this.machineOf(req);
      if (!this.mayUseConversation(body.conversationId, machine) || this.access.isForeign(body.actorId, machine)) {
        res.status(403).json({ error: "Not a participant of this conversation" });
        return;
      }
      const ack = this.channelStore.addAck({
        ...body,
        timestamp: body.timestamp ?? Date.now(),
      });

      this.eventBus.broadcast({
        type: "channel.ack",
        timestamp: new Date().toISOString(),
        data: ack,
      });

      res.status(201).json(ack);
    });

    this.app.get("/channel/conversations/:id", (req, res) => {
      const snapshot = this.channelStore.getConversation(req.params.id);
      // Same answer for "missing" and "not yours": ids are not confirmed to outsiders.
      if (!snapshot || !this.mayUseConversation(req.params.id, this.machineOf(req))) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }
      res.json(snapshot);
    });

    this.app.get("/channel/conversations", (req, res) => {
      const pendingOnly = req.query.pending === "true";
      const machine = this.machineOf(req);
      res.json(this.channelStore.listConversations({ pendingOnly }).filter((c) => this.mayUseConversation(c.conversationId, machine)));
    });

    this.app.post("/channel/conversations/:id/suppress", (req, res) => {
      const suppressed = this.mayUseConversation(req.params.id, this.machineOf(req)) && this.channelStore.suppressConversation(req.params.id);
      if (!suppressed) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }

      this.eventBus.broadcast({
        type: "channel.conversation.suppressed",
        timestamp: new Date().toISOString(),
        data: { conversationId: req.params.id },
      });

      res.json({ suppressed: true });
    });

    this.app.delete("/channel/conversations/:id/suppress", (req, res) => {
      if (!this.mayUseConversation(req.params.id, this.machineOf(req))) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }
      const revived = this.channelStore.reviveConversation(req.params.id);
      this.eventBus.broadcast({
        type: "channel.conversation.revived",
        timestamp: new Date().toISOString(),
        data: { conversationId: req.params.id },
      });
      res.json({ revived });
    });

    this.app.post("/channel/messages/:conversationId/:messageId/retry", (req, res) => {
      const retried = this.mayUseConversation(req.params.conversationId, this.machineOf(req))
        ? this.channelStore.retryMessage(req.params.conversationId, req.params.messageId)
        : undefined;
      if (!retried) {
        res.status(404).json({ error: "Message not found" });
        return;
      }

      this.eventBus.broadcast({
        type: "channel.message",
        timestamp: new Date().toISOString(),
        data: retried,
      });

      this.eventBus.broadcast({
        type: "channel.ack",
        timestamp: new Date().toISOString(),
        data: this.channelStore.addAck({
          conversationId: retried.conversationId,
          messageId: retried.messageId,
          state: "queued",
          actorId: "registry",
          actorType: "registry",
          timestamp: Date.now(),
          detail: `Retry attempt ${retried.attemptCount ?? 1}`,
        }),
      });

      // Targeted delivery: if message has a specific recipient, send directly to their WS
      if (retried.toAgentId) {
        this.sendToAgent(retried.toAgentId, {
          type: "channel.message",
          timestamp: new Date().toISOString(),
          data: retried,
        });
      }

      res.json(retried);
    });

    // Send message to a specific agent via registry relay
    this.app.post("/agents/:id/message", (req, res) => {
      const targetId = req.params.id;
      const message = req.body as AgentMessage;
      if (this.refusesTaskRelay(message)) {
        res.status(403).json({ error: "A shared registry does not relay task requests" });
        return;
      }

      // Try to find agent by ID or name
      const entry = this.store.get(targetId) ??
        this.store.list().find((a) => a.name.toLowerCase() === targetId.toLowerCase());

      if (!entry) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }

      const resolvedId = entry.agentId;
      const sent = this.sendToAgent(resolvedId, {
        type: "agent.message",
        timestamp: new Date().toISOString(),
        data: message,
      });

      if (sent) {
        // Broadcast to dashboard subscribers too
        this.eventBus.broadcast({
          type: "agent.message",
          timestamp: new Date().toISOString(),
          data: message,
        });
        res.json({ ok: true, delivered: true, via: "websocket" });
      } else {
        // No WS — broadcast event, caller should fallback to HTTP direct
        this.eventBus.broadcast({
          type: "agent.message",
          timestamp: new Date().toISOString(),
          data: message,
        });
        res.json({ ok: true, delivered: false, via: "event-only" });
      }
    });
  }

  /** Store a channel message and deliver it to its recipient. Shared by the
   *  REST route and the A2A gateway so both get the same idempotency, revive
   *  and targeted-delivery behaviour. */
  /** Why a shared registry will not store this message, or null when it will. */
  private refusesMessage(body: { fromAgentId?: string; conversationId?: string }, machine: string | null): string | null {
    if (!this.tokenDigest) return null;
    if (!machine) return "This registry needs a machine key: update open-agent-bridge on this machine";
    if (this.access.isForeign(body.fromAgentId, machine)) return "fromAgentId belongs to a session on another machine";
    if (body.conversationId && !this.access.canAccess(body.conversationId, machine)) return "Not a participant of this conversation";
    return null;
  }

  private acceptChannelMessage(body: Partial<ChannelMessage>, machine: string | null = null): { message: ChannelMessage; created: boolean } {
    const revived = body.conversationId
      ? this.channelStore.reviveConversation(body.conversationId)
      : false;
    const { message, created } = this.channelStore.createMessage({
      conversationId: body.conversationId,
      messageId: body.messageId,
      replyTo: body.replyTo,
      fromAgentId: body.fromAgentId as string,
      fromAgentName: body.fromAgentName,
      toAgentId: body.toAgentId,
      taskId: body.taskId,
      kind: body.kind as ChannelMessage["kind"],
      content: body.content as string,
      meta: body.meta,
      createdAt: body.createdAt,
      expiresAt: body.expiresAt,
      attemptCount: body.attemptCount,
      requiresAck: body.requiresAck,
      expectsResponse: body.expectsResponse,
      identity: body.identity,
    });

    // Idempotency: if a duplicate `messageId` was posted, suppress all broadcasts.
    // The 200 response below still echoes the canonical persisted message so the
    // caller can treat the retry as success.
    if (created) {
      this.access.grantForMessage(message, machine);
      // Send revive BEFORE the message so receiving clients clear deletedConversationIds
      // before trackMessage() runs — otherwise the message would be silently dropped.
      if (revived) {
        this.eventBus.broadcast({
          type: "channel.conversation.revived",
          timestamp: new Date().toISOString(),
          data: { conversationId: message.conversationId },
        });
      }

      this.eventBus.broadcast({
        type: "channel.message",
        timestamp: new Date().toISOString(),
        data: message,
      });

      // Targeted delivery via sendToAgent (auto-evicts dead WS).
      if (message.toAgentId) {
        this.sendToAgent(message.toAgentId, {
          type: "channel.message",
          timestamp: new Date().toISOString(),
          data: message,
        });
      }
    }

    return { message, created };
  }

  async start(): Promise<void> {
    this.httpServer = createServer(this.app);

    // WebSocket server on /ws path
    const wss = new WebSocketServer({
      server: this.httpServer,
      path: "/ws",
      // Channel messages are text turns; the `ws` default of 100 MiB is a gift to anyone connected.
      maxPayload: 1024 * 1024,
      verifyClient: (info: { req: { headers: { authorization?: string } } }) => this.isAuthorized(info.req.headers.authorization),
    });

    // WebSocket keepalive: ping every 15s, terminate if no pong within 15s.
    // Worst-case zombie window is ~30s (one missed cycle + the next), versus
    // ~50s with the previous 25s interval.
    //
    // When we terminate a zombie, we also evict its entry from agentWsMap so
    // targeted delivery doesn't silently write into a dead socket while waiting
    // for the natural `close` event to fire. Without this, every agentWsMap
    // lookup between terminate() and the close handler would race with a
    // half-open socket whose readyState may still report OPEN.
    const wsPingInterval = setInterval(() => {
      for (const client of wss.clients) {
        if ((client as any)._isAlive === false) {
          const agentId = (client as any)._identifiedAgentId as string | undefined;
          if (agentId && this.agentWsMap.get(agentId) === client) {
            this.agentWsMap.delete(agentId);
            console.error(`[Registry] WS keepalive: evicted ${agentId} from routing map (no pong)`);
          }
          client.terminate();
          continue;
        }
        (client as any)._isAlive = false;
        client.ping();
      }
    }, 15_000);

    wss.on("close", () => clearInterval(wsPingInterval));

    wss.on("connection", (ws, req) => {
      const machine = this.machineOf(req);
      (ws as any)._isAlive = true;
      ws.on("pong", () => { (ws as any)._isAlive = true; });
      this.wsClients.add(ws);
      let identifiedAgentId: string | null = null;

      // Send snapshot of current agents
      ws.send(
        JSON.stringify({ type: "snapshot", agents: this.store.list() })
      );

      // Subscribe to EventBus and forward events
      const onEvent = (event: RegistryEvent) => {
        if (this.tokenDigest && !this.mayReceive(event, machine)) return;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(event));
        }
      };
      this.eventBus.on("event", onEvent);

      // Handle incoming messages from agents
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          // Agent identification — agent sends { type: "identify", agentId: "..." }
          if (msg.type === "identify" && msg.agentId) {
            // Same agent re-identifying on the same socket — just ack, no re-mapping
            if (identifiedAgentId === msg.agentId && this.agentWsMap.get(msg.agentId) === ws) {
              ws.send(JSON.stringify({ type: "identified", agentId: msg.agentId }));
              return;
            }

            // Identifying routes that agent's messages here and closes its other
            // socket: only for the machine that registered it.
            if (this.access.isForeign(msg.agentId, machine)) {
              ws.close(4003, "This agent id belongs to another machine");
              return;
            }

            if (identifiedAgentId && identifiedAgentId !== msg.agentId) {
              const previousWs = this.agentWsMap.get(identifiedAgentId);
              if (previousWs === ws) {
                this.agentWsMap.delete(identifiedAgentId);
              }
            }

            const existingWs = this.agentWsMap.get(msg.agentId);
            if (existingWs && existingWs !== ws) {
              this.agentWsMap.delete(msg.agentId);
              try {
                existingWs.close(4001, "Superseded by a newer registry connection");
              } catch {
                existingWs.terminate();
              }
            }

            identifiedAgentId = msg.agentId;
            // Stamp the agentId on the WS itself so the keepalive interval
            // (which iterates wss.clients, not agentWsMap) can evict the
            // routing entry in O(1) when a zombie is terminated.
            (ws as any)._identifiedAgentId = msg.agentId;
            this.agentWsMap.set(msg.agentId, ws);
            console.error(`[Registry WS] Agent identified: ${msg.agentId}`);

            // Clean up stale store entries for the same logical client (same projectPath + clientName)
            const identifiedEntry = this.store.get(msg.agentId);
            if (identifiedEntry?.entryType === "client" && identifiedEntry.clientInfo?.clientName) {
              for (const other of this.store.list()) {
                if (
                  other.agentId !== msg.agentId &&
                  other.entryType === "client" &&
                  other.clientInfo?.clientName === identifiedEntry.clientInfo.clientName &&
                  other.projectPath === identifiedEntry.projectPath &&
                  sameMachine(other, identifiedEntry) &&
                  // Same rule as store.register: two identities are two sessions.
                  (other.identity ?? "global") === (identifiedEntry.identity ?? "global") &&
                  !this.access.isForeign(other.agentId, machine)
                ) {
                  this.store.deregister(other.agentId);
                  const otherWs = this.agentWsMap.get(other.agentId);
                  if (otherWs) {
                    this.agentWsMap.delete(other.agentId);
                    try { otherWs.close(4001, "Superseded"); } catch { otherWs.terminate(); }
                  }
                }
              }
            }

            ws.send(JSON.stringify({ type: "identified", agentId: msg.agentId }));
            return;
          }

          // Agent-to-agent message relay
          if (
            msg.type === "agent.message" && msg.data?.toAgentId &&
            !this.refusesTaskRelay(msg.data) && !this.access.isForeign(msg.data.fromAgentId, machine)
          ) {
            this.sendToAgent(msg.data.toAgentId, msg);
            // Broadcast to dashboard too
            this.eventBus.broadcast({
              type: "agent.message",
              timestamp: new Date().toISOString(),
              data: msg.data,
            });
          }
        } catch {
          // Ignore parse errors from non-JSON messages
        }
      });

      ws.on("close", () => {
        this.wsClients.delete(ws);
        this.eventBus.off("event", onEvent);
        if (identifiedAgentId) {
          const mappedWs = this.agentWsMap.get(identifiedAgentId);
          if (mappedWs === ws) {
            this.agentWsMap.delete(identifiedAgentId);
            const entry = this.store.get(identifiedAgentId);
            if (entry?.entryType === "client") {
              // Client sessions are bound to their CLI process. Remove immediately on WS drop
              // so the dashboard and list_agents never show a zombie entry when the CLI dies.
              this.store.deregister(identifiedAgentId);
            } else {
              // Agents may still serve HTTP after losing their WS — just mark unhealthy so the
              // dashboard reflects the disconnect without waiting 2 minutes for the health check.
              this.store.markUnhealthy(identifiedAgentId);
            }
            console.error(`[Registry WS] Disconnected: ${identifiedAgentId}`);
          }
        }
      });

      ws.on("error", (err) => {
        console.error(`[Registry WS] Error: ${err.message}`);
        this.wsClients.delete(ws);
        this.eventBus.off("event", onEvent);
        if (identifiedAgentId) {
          const mappedWs = this.agentWsMap.get(identifiedAgentId);
          if (mappedWs === ws) {
            this.agentWsMap.delete(identifiedAgentId);
            const entry = this.store.get(identifiedAgentId);
            if (entry?.entryType === "client") {
              this.store.deregister(identifiedAgentId);
            } else {
              this.store.markUnhealthy(identifiedAgentId);
            }
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(new Error(`Port ${this.port} is already in use — another registry (or process) is bound to it. Stop it, or start on a different port with --port.`));
        } else {
          reject(err);
        }
      };
      this.httpServer!.once("error", onError);
      this.httpServer!.listen(this.port, this.host, () => {
        this.httpServer!.removeListener("error", onError);
        resolve();
      });
    });

    this.healthCheckTimer = setInterval(() => {
      this.store.healthCheck();
    }, HEALTH_CHECK_INTERVAL_MS);

    // Ack sweeper: every minute, mark as `failed` any message that requested a
    // response, has passed its expiresAt deadline, and never reached a terminal
    // ack. This unblocks senders waiting on the conversation state machine and
    // gives the dashboard a definitive end-state instead of a "pending forever".
    this.ackSweepTimer = setInterval(() => this.sweepExpiredAcks(), ACK_SWEEP_INTERVAL_MS);

    // Conversation cleanup: hourly, delete conversations whose last activity is
    // older than the retention window. Bounds SQLite growth on long-running
    // registries without affecting any active conversation.
    this.conversationCleanupTimer = setInterval(
      () => this.sweepStaleConversations(),
      CONVERSATION_CLEANUP_INTERVAL_MS,
    );

    // Terminal sweep: every few minutes, delete answered/failed threads older
    // than the short terminal-retention window so resolved traffic can't
    // saturate inboxes or slow the per-call conversation scan.
    this.terminalSweepTimer = setInterval(
      () => this.sweepTerminalConversations(),
      TERMINAL_SWEEP_INTERVAL_MS,
    );

    console.error(`[Registry] Listening on http://${this.host}:${this.port}${this.tokenDigest ? " (token required)" : ""}`);
    console.error(`[Registry] Dashboard: http://localhost:${this.port}/dashboard`);
  }

  /** The calling machine on a shared registry; null locally or when it sent no key. */
  private machineOf(req: { headers: Record<string, string | string[] | undefined> }): string | null {
    return this.tokenDigest ? machineIdOf(req.headers[MACHINE_HEADER]) : null;
  }

  /** Local registry: everything is the one user's. Shared: only the machines in the thread. */
  private mayUseConversation(conversationId: string, machine: string | null): boolean {
    return !this.tokenDigest || this.access.canAccess(conversationId, machine);
  }

  /** Which sockets an event goes to on a shared registry. */
  private mayReceive(event: RegistryEvent, machine: string | null): boolean {
    const data = (event.data ?? {}) as Record<string, string | undefined>;
    switch (event.type) {
      case "channel.message":
      case "channel.ack":
      case "claude.notify":
      case "channel.conversation.suppressed":
      case "channel.conversation.revived":
        return this.access.hasGrant(data["conversationId"], machine);
      case "agent.message":
        return machine !== null && [data["toAgentId"], data["fromAgentId"]].some((id) => this.access.ownerOf(id) === machine);
      case "task.update":
        return machine !== null && [data["agentId"], data["clientId"]].some((id) => this.access.ownerOf(id) === machine);
      default:
        return true;
    }
  }

  /** Task requests run skills on the receiving machine. A shared registry
   *  never carries them; agents refuse them too (see acceptsRegistryTasks). */
  private refusesTaskRelay(message: { type?: string } | undefined): boolean {
    return Boolean(this.tokenDigest) && message?.type === "task.request";
  }

  private hasLiveSocket(agentId: string): boolean {
    return this.agentWsMap.get(agentId)?.readyState === WebSocket.OPEN;
  }

  /** Send a payload directly to the WS mapped for `agentId`. Returns false and
   *  evicts the entry from `agentWsMap` if the socket is missing, not OPEN, or
   *  the synchronous send throws. The keepalive interval still catches zombies
   *  whose readyState wrongly reports OPEN within ~30 s, but this helper covers
   *  the cases visible at send time without waiting for the next ping cycle. */
  private sendToAgent(agentId: string, payload: unknown): boolean {
    const ws = this.agentWsMap.get(agentId);
    if (!ws) return false;
    if (ws.readyState !== WebSocket.OPEN) {
      this.agentWsMap.delete(agentId);
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      this.agentWsMap.delete(agentId);
      console.error(`[Registry] sendToAgent(${agentId}) failed, evicted: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  private sweepStaleConversations(): void {
    try {
      const cutoff = Date.now() - CONVERSATION_RETENTION_MS;
      const removed = this.channelStore.deleteConversationsOlderThan(cutoff);
      if (removed > 0) {
        console.error(`[Registry] Cleanup removed ${removed} stale conversation(s) older than ${CONVERSATION_RETENTION_MS / (24 * 60 * 60_000)} day(s)`);
      }
    } catch (err: unknown) {
      console.error("[Registry] Conversation cleanup failed:", err instanceof Error ? err.message : err);
    }
  }

  private sweepTerminalConversations(): void {
    try {
      const cutoff = Date.now() - TERMINAL_RETENTION_MS;
      const removed = this.channelStore.deleteTerminalConversationsOlderThan(cutoff);
      if (removed > 0) {
        console.error(`[Registry] Terminal sweep removed ${removed} resolved conversation(s) older than ${TERMINAL_RETENTION_MS / 60_000} min`);
      }
    } catch (err: unknown) {
      console.error("[Registry] Terminal sweep failed:", err instanceof Error ? err.message : err);
    }
  }

  private sweepExpiredAcks(): void {
    try {
      const expired = this.channelStore.findExpiredAwaitingReply(Date.now());
      if (expired.length === 0) return;
      for (const message of expired) {
        const ack = this.channelStore.addAck({
          conversationId: message.conversationId,
          messageId: message.messageId,
          state: "failed",
          actorId: "registry",
          actorType: "registry",
          timestamp: Date.now(),
          detail: "Expired without reply (registry sweeper)",
        });
        this.eventBus.broadcast({
          type: "channel.ack",
          timestamp: new Date().toISOString(),
          data: ack,
        });
      }
      console.error(`[Registry] Ack sweeper marked ${expired.length} expired message(s) as failed`);
    } catch (err: unknown) {
      console.error("[Registry] Ack sweeper failed:", err instanceof Error ? err.message : err);
    }
  }

  async stop(): Promise<void> {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
    }
    if (this.ackSweepTimer) {
      clearInterval(this.ackSweepTimer);
    }
    if (this.conversationCleanupTimer) {
      clearInterval(this.conversationCleanupTimer);
    }
    if (this.terminalSweepTimer) {
      clearInterval(this.terminalSweepTimer);
    }

    // Close all WS clients
    for (const ws of this.wsClients) {
      ws.terminate();
    }
    this.wsClients.clear();

    await new Promise<void>((resolve, reject) => {
      this.httpServer?.close((err) => (err ? reject(err) : resolve()));
    });
  }
}
