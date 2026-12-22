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
  return (clientId) => adapter.resolveClientSession({ clientId });
}

describe("message_client_session with an explicit clientId", () => {
  it("fails when the peer is gone, instead of picking a similar name (issue #14)", async () => {
    await expect(resolver(SELF)(PEER)).rejects.toThrow(/not found/);
  });

  it("takes a full id or an unambiguous prefix, and refuses an ambiguous one", async () => {
    const resolve = resolver(`${PEER}-x`, PEER, SELF);
    expect((await resolve(PEER)).agentId).toBe(PEER);
    expect((await resolve("client-opencode-aaaa")).agentId).toBe(SELF);
    await expect(resolve("client-opencode")).rejects.toThrow(/matches 3/);
  });
});
