#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { readServers, syncMcp } from "./index.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", short: "c", default: "mcp.json" },
    project: { type: "string", short: "p" },
  },
});

if (!existsSync(values.config)) {
  console.error(`${values.config} not found. Pass a config file with --config=<path>`);
  process.exit(1);
}

syncMcp(readServers(values.config), { project: values.project });
