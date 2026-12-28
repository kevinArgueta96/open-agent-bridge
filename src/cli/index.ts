#!/usr/bin/env node
import "./lib/startup.js";

// Dynamic on purpose: Node 24 loads the built-in modules of the whole static
// graph (node:sqlite, and its warning) before it evaluates the first import.
await import("./program.js");
