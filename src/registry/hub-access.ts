// Who may see what on a registry shared across machines.
//
// The shared token only says "this machine was let in". Each machine also
// presents a key it generated for itself; the registry binds every agent id to
// the machine that registered it and every conversation to the machines taking
// part in it. Scope is the machine, not the agent: sibling sessions (two Codex
// threads under one agent id, a Codex inner client and its bridge) share it.
//
// ponytail: owners live in memory and are rebuilt as sessions re-register after
// a restart; per-person tokens are the upgrade if machines stop trusting each other.

import { createHash } from "node:crypto";
import type { ChannelConversationSnapshot, ChannelMessage } from "../types/messages.js";

export const MACHINE_HEADER = "x-oab-machine";
const EVERYONE = "*";

/** Opaque id for the machine key a client presented; null when it sent none. */
export function machineIdOf(header: string | string[] | undefined): string | null {
  const key = Array.isArray(header) ? header[0] : header;
  if (!key || key.length < 16) return null;
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

interface AccessStore {
  grantAccess(conversationId: string, machine: string): void;
  accessOf(conversationId: string): ReadonlySet<string>;
  getConversation(conversationId: string): ChannelConversationSnapshot | undefined;
}

export class HubAccess {
  private readonly owners = new Map<string, string>();

  constructor(private readonly store: AccessStore) {}

  ownerOf(agentId: string | undefined): string | undefined {
    return agentId ? this.owners.get(agentId) : undefined;
  }

  /** Bind `agentId` to `machine`. False when another machine already holds it. */
  claim(agentId: string, machine: string): boolean {
    const owner = this.owners.get(agentId);
    if (owner && owner !== machine) return false;
    this.owners.set(agentId, machine);
    return true;
  }

  release(agentId: string): void {
    this.owners.delete(agentId);
  }

  /** True when `agentId` belongs to a machine other than `machine`. */
  isForeign(agentId: string | undefined, machine: string | null): boolean {
    const owner = this.ownerOf(agentId);
    return owner !== undefined && owner !== machine;
  }

  /** Record who takes part in a message's conversation. Call before broadcasting it. */
  grantForMessage(message: ChannelMessage, senderMachine: string | null): void {
    const recipient = message.toAgentId ? this.ownerOf(message.toAgentId) : EVERYONE;
    for (const machine of [senderMachine, this.ownerOf(message.fromAgentId), recipient]) {
      if (machine) this.store.grantAccess(message.conversationId, machine);
    }
  }

  /** Cheap check for the event fan-out: explicit grants only. */
  hasGrant(conversationId: string | undefined, machine: string | null): boolean {
    if (!conversationId || !machine) return false;
    const granted = this.store.accessOf(conversationId);
    return granted.has(machine) || granted.has(EVERYONE);
  }

  /** May `machine` read or write this conversation? A conversation nobody has
   *  written to yet is open; one whose recipient registered after the message
   *  was stored is granted here, on first use. */
  canAccess(conversationId: string, machine: string | null): boolean {
    if (!machine) return false;
    if (this.hasGrant(conversationId, machine)) return true;
    const messages = this.store.getConversation(conversationId)?.messages ?? [];
    if (messages.length === 0) return true;
    const takesPart = messages.some((m) => this.ownerOf(m.fromAgentId) === machine || this.ownerOf(m.toAgentId) === machine);
    if (takesPart) this.store.grantAccess(conversationId, machine);
    return takesPart;
  }
}
