// Runs before cli/index.ts loads the program, which reaches node:sqlite.
// Keep this file free of imports that do.
import { homedir } from "node:os";
import * as nodeModule from "node:module";
import { join } from "node:path";
import chalk from "chalk";

// Reuse compiled code between runs. Node's default folder is in the shared temp
// directory, where another user could plant code. Missing before Node 22.1.
nodeModule.enableCompileCache?.(
  process.env.NODE_COMPILE_CACHE ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "open-agent-bridge", "compile"),
);

// chalk only reads FORCE_COLOR and the terminal.
if (process.env.NO_COLOR) chalk.level = 0;

// Node announces its experimental SQLite on every run. Wrap Node's own printer
// instead of using NODE_NO_WARNINGS, which would hide the useful warnings too.
const printers = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name === "ExperimentalWarning" && warning.message.startsWith("SQLite")) return;
  for (const print of printers) print.call(process, warning);
});
