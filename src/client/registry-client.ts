// Client for querying the local registry
import { randomUUID } from "node:crypto";
import type { Task } from "../types/a2a.js";
import { isJsonRpcError, type JsonRpcResponse, type JsonRpcSuccessResponse } from "../types/jsonrpc.js";
import type { RegistryEntry, AgentListFilter } from "../types/messages.js";
import { defaultRegistryUrl, registryFetch } from "./remote-config.js";

export type RegistryErrorKind = "down" | "timeout" | "unauthorized" | "not-found" | "failed";

/** Why a registry request failed, so callers stop reporting every error as "down". */
export class RegistryError extends Error {
  constructor(readonly kind: RegistryErrorKind, message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

const REQUEST_TIMEOUT_MS = 5_000;

export class RegistryClient {
  constructor(private readonly registryUrl = defaultRegistryUrl()) {}

  /** Bounded here and not in registryFetch, which also carries long-lived streams. */
  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await registryFetch(`${this.registryUrl}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      if ((err as Error).name === "TimeoutError") throw new RegistryError("timeout", `Registry did not answer in time: ${this.registryUrl}`);
      throw new RegistryError("down", `Registry is not reachable: ${this.registryUrl}`);
    }
    if (res.status === 401) {
      throw new RegistryError("unauthorized", `Registry rejected this machine's token: ${this.registryUrl}`);
    }
    return res;
  }

  async listAgents(filter?: AgentListFilter): Promise<RegistryEntry[]> {
    const params = new URLSearchParams();
    if (filter?.skill) params.set("skill", filter.skill);
    if (filter?.project) params.set("project", filter.project);
    if (filter?.healthy !== undefined) params.set("healthy", String(filter.healthy));

    const res = await this.request(`/agents${params.size > 0 ? `?${params}` : ""}`);
    if (!res.ok) throw new RegistryError("failed", `Registry error: ${res.status}`);
    return res.json() as Promise<RegistryEntry[]>;
  }

  async getAgent(agentId: string): Promise<RegistryEntry> {
    const res = await this.request(`/agents/${encodeURIComponent(agentId)}`);
    if (res.status === 404) throw new RegistryError("not-found", `Agent not found: ${agentId}`);
    if (!res.ok) throw new RegistryError("failed", `Registry error: ${res.status}`);
    return res.json() as Promise<RegistryEntry>;
  }

  async deregister(agentId: string): Promise<boolean> {
    const res = await this.request(`/agents/${encodeURIComponent(agentId)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new RegistryError("failed", `Registry error: ${res.status}`);
    const body = await res.json() as { removed: boolean };
    return body.removed;
  }

  async findAgentByProject(projectPath: string): Promise<RegistryEntry | undefined> {
    const agents = await this.listAgents({ project: projectPath });
    return agents.find((a) => a.projectPath === projectPath) ?? agents[0];
  }

  async findClientSession(params: { clientId?: string; project?: string }): Promise<RegistryEntry | undefined> {
    const agents = await this.listAgents();
    const clients = agents.filter((entry) => entry.entryType === "client");

    if (params.clientId) {
      const clientId = params.clientId;
      return clients.find((entry) => entry.agentId === clientId || entry.agentId.startsWith(clientId));
    }

    if (params.project) {
      const project = params.project.toLowerCase();
      return clients.find((entry) =>
        entry.projectPath.toLowerCase().includes(project) ||
        entry.projectName.toLowerCase().includes(project)
      );
    }

    return undefined;
  }

  async findClaudeClient(params: { clientId?: string; project?: string }): Promise<RegistryEntry | undefined> {
    return this.findClientSession(params);
  }

  async health(): Promise<{ status: string; agents: number }> {
    const res = await this.request("/health");
    const body = (await res.json().catch(() => null)) as { status: string; agents: number } | null;
    if (!res.ok || body?.status !== "ok") {
      throw new RegistryError("failed", `Something that is not a registry answers at ${this.registryUrl}`);
    }
    return body;
  }

  async suppressChannelConversation(conversationId: string): Promise<boolean> {
    const res = await this.request(`/channel/conversations/${encodeURIComponent(conversationId)}/suppress`, {
      method: "POST",
    });
    if (!res.ok) throw new RegistryError("failed", `Failed to suppress conversation: ${res.status}`);
    const body = await res.json() as { suppressed: boolean };
    return body.suppressed;
  }

  async reviveChannelConversation(conversationId: string): Promise<boolean> {
    const res = await this.request(`/channel/conversations/${encodeURIComponent(conversationId)}/suppress`, {
      method: "DELETE",
    });
    if (!res.ok) throw new RegistryError("failed", `Failed to revive conversation: ${res.status}`);
    const body = await res.json() as { revived: boolean };
    return body.revived;
  }

  async listChannelConversations(options?: { pendingOnly?: boolean }): Promise<import("../types/messages.js").ChannelConversationListEntry[]> {
    const params = new URLSearchParams();
    if (options?.pendingOnly) params.set("pending", "true");
    const res = await this.request(`/channel/conversations${params.size > 0 ? `?${params}` : ""}`);
    if (!res.ok) throw new RegistryError("failed", `Registry error: ${res.status}`);
    return res.json() as Promise<import("../types/messages.js").ChannelConversationListEntry[]>;
  }

  async getChannelConversation(conversationId: string): Promise<import("../types/messages.js").ChannelConversationSnapshot | undefined> {
    const res = await this.request(`/channel/conversations/${encodeURIComponent(conversationId)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new RegistryError("failed", `Registry error: ${res.status}`);
    return res.json() as Promise<import("../types/messages.js").ChannelConversationSnapshot>;
  }

  /** Message a client session through the registry's A2A gateway. The task id is
   *  the message id; poll getSessionTask for the answer. */
  async sendToSession(agentId: string, text: string, options: { expectsResponse?: boolean } = {}): Promise<Task> {
    return this.gateway(agentId, "message/send", {
      message: {
        kind: "message",
        messageId: randomUUID(),
        role: "user",
        parts: [{ kind: "text", text }],
        metadata: { sender: "oab CLI", expectsResponse: options.expectsResponse ?? true },
      },
    }).catch((err) => {
      if (!(err instanceof RegistryError) || err.kind !== "timeout") throw err;
      // The request got there; only its answer is missing. Sending again could start a second turn.
      throw new RegistryError("timeout", `${err.message}. The message may have been delivered: check before sending it again`);
    });
  }

  async getSessionTask(agentId: string, taskId: string): Promise<Task> {
    return this.gateway(agentId, "tasks/get", { id: taskId });
  }

  private async gateway(agentId: string, method: string, params: unknown): Promise<Task> {
    const res = await this.request(`/a2a/${encodeURIComponent(agentId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    });
    // An unknown session comes with HTTP 200: a 404 is a registry without the gateway.
    if (res.status === 404) throw new RegistryError("failed", "The registry is too old to reach sessions. Update oab where it runs and restart it");
    if (!res.ok) throw new RegistryError("failed", `Registry error: ${res.status}`);
    const body = (await res.json()) as JsonRpcResponse;
    if (isJsonRpcError(body)) throw new RegistryError("failed", body.error.message); // comes with HTTP 200
    return (body as JsonRpcSuccessResponse).result as Task;
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.health();
      return true;
    } catch {
      return false;
    }
  }
}
