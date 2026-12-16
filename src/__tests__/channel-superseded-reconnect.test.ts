import { describe, it, expect, vi, afterEach } from "vitest";
import { ChannelClientRuntime } from "../client/channel-client-runtime.js";
import type { ChannelTransport } from "../client/channel-transport.js";
import type { AgentRegistration } from "../types/messages.js";

/**
 * Every Codex session of a project registers under the same agent id, and the
 * registry keeps one socket per id: a second session's adapter supersedes the
 * first (close 4001), which must not fight back. When that second session
 * exits, the first one was left alive, heartbeating and deaf.
 */
describe("ChannelClientRuntime — superseded socket", () => {
  afterEach(() => vi.useRealTimers());

  it("stays off while another session holds the socket, reconnects once nobody does", async () => {
    vi.useFakeTimers();
    const sockets: Array<{ onClose?: (code: number) => void }> = [];
    const sendHeartbeat = vi.fn().mockResolvedValue(true);
    const transport = {
      registerClient: vi.fn().mockResolvedValue(undefined),
      deregisterClient: vi.fn().mockResolvedValue(undefined),
      sendHeartbeat,
      identifyWebSocket: vi.fn(),
      connectWebSocket: vi.fn((handlers: { onClose?: (code: number) => void }) => {
        sockets.push(handlers);
        return { close: vi.fn(), send: vi.fn(), readyState: 1 };
      }),
    } as unknown as ChannelTransport;
    const runtime = new ChannelClientRuntime({ transport });

    await runtime.activateClient({ agentId: "client-codex-x" } as AgentRegistration, 1_000);
    expect(sockets).toHaveLength(1);

    sockets[0].onClose?.(4001);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);

    sendHeartbeat.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);

    await runtime.deactivateClient();
  });
});
