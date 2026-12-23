import { describe, expect, it } from "vitest";
import { McpAgentBridge } from "../mcp/adapter.js";

const SELF = "client-opencode-aaaa1111";
const PEER = "client-opencode-bbbb2222";

/** An adapter that sees exactly these client sessions; nothing is contacted. */
function resolver(...ids: string[]): (clientId: string) => Promise<{ agentId: string }> {
  // biome-ignore lint/suspicious/noExplicitAny: reaches a private method
  const adapter = new McpAgentBridge({ registryUrl: "http://127.0.0.1:1" }) as any;
  adapter.registry = {
    listAgents: async () =>
      ids.map((agentId) => ({ agentId, entryType: "client", projectPath: "/p", projectName: "p", clientInfo: { clientName: "opencode" } })),
  };
  adapter.clientAgentId = SELF;
  return (clientId) => adapter.resolveClientSession({ clientId });
}

describe("message_client_session with an explicit clientId", () => {
  it("fails when the peer is gone, instead of picking a similar name (issue #14)", async () => {
    await expect(resolver(SELF)(PEER)).rejects.toThrow(/not found/);
  });

  it("takes a full id or an unambiguous prefix, and refuses an ambiguous one", async () => {
    const resolve = resolver(`${PEER}-x`, PEER, "client-codex-cccc3333", SELF);
    expect((await resolve(PEER)).agentId).toBe(PEER);
    expect((await resolve("client-codex")).agentId).toBe("client-codex-cccc3333");
    await expect(resolve("client-opencode")).rejects.toThrow(/matches 2/);
  });

  it("never resolves to the sender, not even by its own id", async () => {
    await expect(resolver(SELF)("client-opencode")).rejects.toThrow(/not found/);
    await expect(resolver(SELF)(SELF)).rejects.toThrow(/not found/);
  });
});

describe("routing among several agents on one project", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reaches private methods
  const adapterWith = (agents: any[]) => {
    // biome-ignore lint/suspicious/noExplicitAny: reaches private methods
    const adapter = new McpAgentBridge({ registryUrl: "http://127.0.0.1:1" }) as any;
    adapter.registry = {
      listAgents: async () => agents,
      getAgent: async (id: string) => agents.find((a) => a.agentId === id),
    };
    return adapter;
  };
  const opencode = { agentId: PEER, entryType: "client", url: "", projectPath: "/p", projectName: "p", clientInfo: { clientName: "opencode", clientVersion: "1.19.5" } };
  const codexBridge = { ...opencode, agentId: "client-codex-bridge-1", clientInfo: { clientName: "codex", clientVersion: "app-server-bridge" } };
  const codexInner = { ...opencode, agentId: "client-codex-1", clientInfo: { clientName: "codex", clientVersion: "0.170" } };
  const agentServer = { ...opencode, agentId: "agent-1", entryType: "agent", url: "http://localhost:5001", clientInfo: undefined };

  it("sends Codex through its bridge, but not OpenCode", async () => {
    const adapter = adapterWith([codexBridge, codexInner, opencode]);
    expect((await adapter.resolveDeliverableTarget(codexInner)).agentId).toBe(codexBridge.agentId);
    expect((await adapter.resolveDeliverableTarget(opencode)).agentId).toBe(PEER);
  });

  it("replies to the session itself, not to an agent server on its project", async () => {
    expect((await adapterWith([agentServer, opencode]).resolveAgent(PEER)).agentId).toBe(PEER);
  });

  it("fails when no session of the requested clientType is open", async () => {
    await expect(adapterWith([opencode]).resolveClientSession({ project: "p", clientType: "codex" })).rejects.toThrow(/No "codex" session/);
  });

  it("surfaces chat messages but not presence announcements", () => {
    const adapter = adapterWith([]);
    const mapped: string[] = [];
    adapter.postChannelAck = async () => {};
    adapter.clientProfile = { id: "test", mapChannelMessage: (m: { kind: string }) => void mapped.push(m.kind) };
    for (const kind of ["presence", "chat"]) adapter.deliverChannelMessage({ messageId: kind, kind, conversationId: "c", fromAgentId: PEER, content: "x" });
    expect(mapped).toEqual(["chat"]);
  });
});
