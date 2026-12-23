// 하네스와 허브를 잇는다. 하네스가 이 명령을 켠 폴더를 허브에 알려 준다
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

export async function connect([name, hash]) {
  let hub;
  try {
    hub = JSON.parse(readFileSync(join(homedir(), ".mcp-hub.json"), "utf8"));
  } catch {
    console.error("mcp-hub: 허브가 꺼져 있다. agent-mcp-hub install 로 켠다");
    process.exit(1);
  }
  const url = new URL(`http://127.0.0.1:${hub.port}/mcp/${encodeURIComponent(name)}`);
  if (hash) url.searchParams.set("v", hash);
  url.searchParams.set("dir", process.cwd());

  const local = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${hub.token}` } },
  });
  local.onmessage = (message) => {
    remote.send(message).catch((error) => {
      if (message.id === undefined) return;
      void local.send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error.message } });
    });
  };
  remote.onmessage = (message) => void local.send(message);
  process.stdin.on("end", () => process.exit(0));
  await remote.start();
  await local.start();
}
