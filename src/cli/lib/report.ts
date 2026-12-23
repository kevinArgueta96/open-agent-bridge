import chalk from "chalk";
import { describeError } from "./errors.js";

/** The text of `fail()` for commands that report the registry's state: they do not exit 1. */
export function reportError(err: unknown, registryUrl: string, print: (line: string) => void = console.error): void {
  const { message, hint } = describeError(err, registryUrl);
  print(`${chalk.red("✗")} ${message}`);
  if (hint) print(chalk.dim(`  ${hint}`));
}
