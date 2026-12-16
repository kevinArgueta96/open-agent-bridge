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

  function fakeTransport(overrides: Record<string, unknown> = {}) {
    const sockets: Array<{ onClose?: (code: number) => void; onError?: () => void }> = [];
    const transport = {
      registerClient: vi.fn().mockResolvedValue(undefined),
      deregisterClient: vi.fn().mockResolvedValue(undefined),
      sendHeartbeat: vi.fn().mockResolvedValue(true),
      identifyWebSocket: vi.fn(),
      connectWebSocket: vi.fn((handlers: { onClose?: (code: number) => void; onError?: () => void }) => {
        sockets.push(handlers);
        return { close: vi.fn(), send: vi.fn(), terminate: vi.fn(), readyState: 1 };
      }),
      ...overrides,
    } as unknown as ChannelTransport;
    return { transport, sockets };
  }

  it("retries a connection that failed with an error before closing", async () => {
    vi.useFakeTimers();
    const { transport, sockets } = fakeTransport();
    const runtime = new ChannelClientRuntime({ transport, reconnectDelayMs: 1_000 });

    runtime.connect();
    sockets[0].onError?.();
    sockets[0].onClose?.(1006);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sockets).toHaveLength(2);
    await runtime.deactivateClient();
  });

  it("joins later when the registry was unreachable at startup", async () => {
    vi.useFakeTimers();
    const registerClient = vi.fn().mockRejectedValueOnce(new Error("fetch failed")).mockResolvedValue(undefined);
    const sendHeartbeat = vi.fn().mockRejectedValueOnce(new Error("Heartbeat failed: 404")).mockResolvedValue(true);
    const { transport, sockets } = fakeTransport({ registerClient, sendHeartbeat });
    const runtime = new ChannelClientRuntime({ transport });

    await expect(runtime.activateClient({ agentId: "client-x" } as AgentRegistration, 1_000)).rejects.toThrow("fetch failed");
    expect(sockets).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(registerClient).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    await runtime.deactivateClient();
  });

  it("replaces a socket the registry no longer has", async () => {
    vi.useFakeTimers();
    const sendHeartbeat = vi.fn().mockResolvedValue(false);
    const { transport, sockets } = fakeTransport({ sendHeartbeat });
    const runtime = new ChannelClientRuntime({ transport });

    await runtime.activateClient({ agentId: "client-x" } as AgentRegistration, 1_000);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sockets).toHaveLength(2);
    await runtime.deactivateClient();
  });
});
