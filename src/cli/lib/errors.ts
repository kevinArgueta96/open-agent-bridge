// One wording for every failed registry request, on stderr.
import chalk from "chalk";
import { RegistryError } from "../../client/registry-client.js";
import { isSharedRegistry } from "../../client/remote-config.js";
import { DEFAULT_REGISTRY_PORT } from "./runtime.js";

/** `fetch` only says "fetch failed"; what went wrong is in its cause. */
export function reasonOf(err: unknown): string {
  const { message, cause } = err as Error & { cause?: { message?: string; code?: string } };
  return cause?.message || cause?.code || message || String(err);
}

export function describeError(err: unknown, registryUrl: string): { message: string; hint?: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof RegistryError)) return { message };
  if (err.kind === "unauthorized") {
    // The variable wins over the saved token, so saving another would not help.
    return { message, hint: process.env.AGENT_BRIDGE_TOKEN ? "Check the token in $AGENT_BRIDGE_TOKEN" : "Save the right one with: oab remote set <url>" };
  }
  if (err.kind !== "down" && err.kind !== "timeout") return { message };
  // Shared, even through a tunnel on loopback: `oab up` starts nothing there.
  if (isSharedRegistry(registryUrl)) return { message, hint: "Check the network and that the shared registry is running" };
  const port = new URL(registryUrl).port || "80";
  const [up, down] = port === String(DEFAULT_REGISTRY_PORT)
    ? ["oab up", "oab down"]
    : [`oab up --port ${port}`, `oab registry stop --port ${port}`];
  return { message, hint: err.kind === "down" ? `Start it with: ${up}` : `Restart it with: ${down} && ${up}` };
}

/** Print the error and what to do about it, for commands that go on afterwards. */
export function reportError(err: unknown, registryUrl: string, print: (line: string) => void = console.error): void {
  const { message, hint } = describeError(err, registryUrl);
  print(`${chalk.red("✗")} ${message}`);
  if (hint) print(chalk.dim(`  ${hint}`));
}

/** Print the error, then exit 1. */
export function fail(err: unknown, registryUrl: string): never {
  reportError(err, registryUrl);
  process.exit(1);
}
