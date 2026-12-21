import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Keep existing project MCP URLs authenticated across service restarts.
export function hubToken() {
  const dir = join(homedir(), ".cache", "agent-mcp-sync");
  const file = join(dir, "hub-token");
  try {
    const token = readFileSync(file, "utf8").trim();
    if (/^[a-f0-9]{48}$/.test(token)) return token;
  } catch {}
  let token;
  try {
    const previous = JSON.parse(readFileSync(join(homedir(), ".mcp-hub.json"), "utf8")).token;
    if (/^[a-f0-9]{48}$/.test(previous)) token = previous;
  } catch {}
  token ??= randomBytes(24).toString("hex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, token + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}
