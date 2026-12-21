import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { hubToken } from "./hub-token.mjs";

function xml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function installHub(args) {
  const { values } = parseArgs({ args, options: { label: { type: "string", default: "com.agent-mcp-sync.hub" } } });
  if (process.platform !== "darwin") throw new Error("Service installation is supported on macOS. Run agent-mcp-hub directly on other systems.");
  const label = values.label;
  if (!/^[a-zA-Z0-9._-]+$/.test(label)) throw new Error("Invalid launchd label");
  const domain = `gui/${process.getuid()}`;
  const dir = join(homedir(), "Library", "LaunchAgents");
  const file = join(dir, `${label}.plist`);
  const executable = resolve(process.argv[1]);
  const path = [dirname(process.execPath), join(homedir(), ".local/bin"), process.env.PATH, "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean).join(":");
  const logDir = join(homedir(), "Library", "Logs", "agent-mcp-sync");
  mkdirSync(dir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(executable)}</string></array>
  <key>WorkingDirectory</key><string>${xml(homedir())}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(join(logDir, "hub.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logDir, "hub.err"))}</string>
</dict></plist>\n`);
  const portFile = join(homedir(), ".mcp-hub.json");
  let previous;
  try { previous = JSON.parse(readFileSync(portFile, "utf8")).pid; } catch {}
  hubToken();
  spawnSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });
  const result = spawnSync("launchctl", ["bootstrap", domain, file], { stdio: "inherit" });
  if (result.status !== 0) throw new Error("Could not start the MCP hub service");
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const info = JSON.parse(readFileSync(portFile, "utf8"));
      if (info.pid && info.pid !== previous && info.token) return;
    } catch {}
    await setTimeout(200);
  }
  throw new Error("MCP hub did not become ready. Check its launchd logs.");
}
