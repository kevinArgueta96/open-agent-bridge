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
