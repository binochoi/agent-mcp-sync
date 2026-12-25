// 하네스와 허브를 잇는다. 허브가 꺼져 있으면 먼저 켠다
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readPorts } from "../dist/index.mjs";

// 허브가 답하고 이 서버를 알면 주소를 돌려준다
async function find(name, hash) {
  const hub = readPorts();
  const server = hub && Object.values(hub.servers).find((item) => item.name === name && (!hash || item.hash === hash));
  if (!server) return;
  try {
    await fetch(server.url, { headers: server.headers, signal: AbortSignal.timeout(2000) });
    return server;
  } catch {}
}

function startHub() {
  const dir = join(homedir(), ".cache", "agent-mcp-sync");
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, "hub.log"), "a", 0o600);
  // 동시에 여러 개가 켜져도 포트를 잡은 하나만 남는다
  spawn(process.execPath, [fileURLToPath(new URL("./hub.mjs", import.meta.url))], {
    cwd: homedir(),
    detached: true,
    stdio: ["ignore", log, log],
  }).unref();
  closeSync(log);
}

async function ensureHub(name, hash) {
  let server = await find(name, hash);
  if (server) return server;
  startHub();
  for (let tries = 0; tries < 50 && !server; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    server = await find(name, hash);
  }
  if (!server) throw new Error(`${name} 을 허브에서 찾지 못했다. ~/.cache/agent-mcp-sync/hub.log 를 본다`);
  return server;
}

export async function connect([name, hash]) {
  const server = await ensureHub(name, hash);
  const local = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.headers },
  });
  const send = async (message) => {
    try {
      await remote.send(message);
    } catch (error) {
      // 중간에 허브가 꺼졌으면 다시 켜고 한 번 더 보낸다
      if (error.cause?.code !== "ECONNREFUSED") throw error;
      await ensureHub(name, hash);
      await remote.send(message);
    }
  };
  local.onmessage = (message) => {
    send(message).catch((error) => {
      if (message.id === undefined) return;
      void local.send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error.message } });
    });
  };
  remote.onmessage = (message) => void local.send(message);
  process.stdin.on("end", () => process.exit(0));
  await remote.start();
  await local.start();
}
