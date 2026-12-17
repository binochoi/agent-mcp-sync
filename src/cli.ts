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
  console.error(`${values.config} 파일이 없음. --config=<경로> 로 설정 파일을 지정할 것`);
  process.exit(1);
}

syncMcp(readServers(values.config), { project: values.project });
