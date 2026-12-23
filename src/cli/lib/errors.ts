// One wording for every failed registry request, on stderr.
import chalk from "chalk";
import { RegistryError } from "../../client/registry-client.js";
import { isLoopbackUrl } from "../../client/remote-config.js";

export function describeError(err: unknown, registryUrl: string): { message: string; hint?: string } {
  if (!(err instanceof RegistryError)) return { message: err instanceof Error ? err.message : String(err) };
  if (err.kind === "down") {
    const hint = isLoopbackUrl(registryUrl) ? "Start it with: oab up" : "Check the network, then run: oab remote show";
    return { message: err.message, hint };
  }
  if (err.kind === "unauthorized") {
    return { message: err.message, hint: "Save the right one with: oab remote set <url>" };
  }
  return { message: err.message };
}

/** Print the error (and what to do about it), then exit 1. */
export function fail(err: unknown, registryUrl: string): never {
  const { message, hint } = describeError(err, registryUrl);
  console.error(`${chalk.red("✗")} ${message}`);
  if (hint) console.error(chalk.dim(`  ${hint}`));
  process.exit(1);
}
