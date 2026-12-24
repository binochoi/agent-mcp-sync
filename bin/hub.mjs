#!/usr/bin/env node
// Share local stdio MCP processes over HTTP.
import { createServer } from "node:http";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, watchFile, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { serverHash } from "../dist/index.mjs";
import { installHub } from "./install-hub.mjs";
import { hubToken } from "./hub-token.mjs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

if (process.argv[2] === "install") {
  await installHub(process.argv.slice(3));
  process.exit(0);
}

// agent-mcp-sync 가 모아 둔 정의를 읽는다. MCP_HUB_CONFIG 는 예전처럼 파일 하나로 시험할 때 쓴다
const cacheFile =
  process.env.MCP_HUB_CACHE ||
  process.env.MCP_HUB_CONFIG ||
  join(homedir(), ".cache", "agent-mcp-sync", "mcp.json");
const portFile = join(homedir(), ".mcp-hub.json");
const port = Number(process.env.MCP_HUB_PORT || 4310);
const token = hubToken();

const idleMinutes = 5; // 이 시간 동안 부름이 없으면 서버를 끈다
const children = new Map(); // id -> { name, hash, def, idleTime, client, info, lists, busy, timer, starting }
let wanted = new Map(); // 지금 캐시에 있는 공유 서버 id -> { name, hash, def, idleTime }
let stopping = false;

function fill(value) {
  return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? "");
}

function baseDef(server) {
  const { targets: _targets, shared: _shared, share: _share, idleTime: _idleTime, ...base } = server;
  return base;
}

// 캐시 파일과 예전 mcp.json 형식을 모두 읽어 공유할 stdio 서버 목록을 만든다
function loadCache() {
  let data;
  try {
    data = JSON.parse(readFileSync(cacheFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    console.error(`mcp-hub: ${cacheFile} 읽기 실패 (${error.message})`);
    return null;
  }
  const result = new Map();
  const cacheFormat = data?.servers && typeof data.servers === "object" && !Array.isArray(data.servers);
  const list = cacheFormat
    ? Object.values(data.servers).map((entry) => {
        if (!entry || typeof entry !== "object") return undefined;
        const { name, ...server } = entry;
        return name ? [name, server] : undefined;
      })
    : Object.entries(data ?? {});
  for (const item of list) {
    if (!item) continue;
    const [name, server] = item;
    if (name === "$schema" || !server || typeof server !== "object") continue;
    if (server.type !== "stdio" || (server.shared ?? server.share) === false) continue;
    const hash = serverHash(server);
    const id = `${name}@${hash}`;
    result.set(id, { name, hash, def: baseDef(server), idleTime: server.idleTime ?? idleMinutes });
  }
  return result;
}

// 요청 하나마다 자식에 그대로 넘기는 얇은 MCP 서버를 만든다
function makeServer(entry) {
  const { caps, instructions } = entry.info;
  const capabilities = {};
  if (caps.tools) capabilities.tools = {};
  if (caps.resources) capabilities.resources = {};
  if (caps.prompts) capabilities.prompts = {};
  const server = new Server(
    { name: `mcp-hub:${entry.name}`, version: "1.0.0" },
    { capabilities, instructions },
  );
  // 목록을 묻는 것은 부름으로 치지 않는다. 서버를 켜지도, 끄는 시간을 미루지도 않는다
  const list = (schema, method) =>
    server.setRequestHandler(schema, async () => {
      const keep = (result) => (entry.lists.set(method, result), result);
      const old = entry.lists.get(method);
      if (entry.client) {
        return entry.client[method]().then(keep, (error) => {
          if (old) return old;
          throw error;
        });
      }
      return old ?? use(entry, (client) => client[method]()).then(keep);
    });
  const pass = (schema, method) =>
    server.setRequestHandler(schema, (req) => use(entry, (client) => client[method](req.params)));
  if (caps.tools) {
    list(ListToolsRequestSchema, "listTools");
    pass(CallToolRequestSchema, "callTool");
  }
  if (caps.resources) {
    list(ListResourcesRequestSchema, "listResources");
    list(ListResourceTemplatesRequestSchema, "listResourceTemplates");
    pass(ReadResourceRequestSchema, "readResource");
  }
  if (caps.prompts) {
    list(ListPromptsRequestSchema, "listPrompts");
    pass(GetPromptRequestSchema, "getPrompt");
  }
  return server;
}

// 필요하면 서버를 켜고 일을 시킨다. 일하는 동안에는 끄지 않는다
async function use(entry, work) {
  entry.busy++;
  clearTimeout(entry.timer);
  try {
    await wake(entry);
    if (!entry.client) throw new Error(`${entry.name} 준비 안 됨`);
    return await work(entry.client);
  } finally {
    entry.busy--;
    rest(entry);
  }
}

// 일이 없으면 시간을 재기 시작한다
function rest(entry) {
  clearTimeout(entry.timer);
  if (entry.busy || !entry.idleTime || !entry.client) return;
  entry.timer = setTimeout(() => {
    const client = entry.client;
    entry.client = undefined;
    client?.close().catch(() => {});
    console.log(`mcp-hub: ${entry.id} 쉬어서 끔`);
  }, entry.idleTime * 60000);
}

// 여러 요청이 한꺼번에 와도 한 번만 켠다
function wake(entry) {
  if (entry.client) return;
  entry.starting ??= connect(entry).finally(() => (entry.starting = undefined));
  return entry.starting;
}

// stdio 서버 하나를 띄운다
async function connect(entry) {
  const [command, ...args] = entry.def.command.map(fill);
  const transport = new StdioClientTransport({
    command,
    args,
    env: { ...process.env },
    stderr: "ignore",
  });
  const client = new Client({ name: `mcp-hub:${entry.id}`, version: "1.0.0" });
  const gone = () => stopping || children.get(entry.id) !== entry;
  try {
    await client.connect(transport);
    const caps = client.getServerCapabilities() ?? {};
    // 끈 뒤에도 목록을 줄 수 있게 미리 받아 둔다
    for (const [cap, method] of [
      ["tools", "listTools"],
      ["resources", "listResources"],
      ["resources", "listResourceTemplates"],
      ["prompts", "listPrompts"],
    ]) {
      if (caps[cap]) await client[method]().then((result) => entry.lists.set(method, result), () => {});
    }
    entry.info = { caps, instructions: client.getInstructions() };
  } catch (error) {
    console.error(`mcp-hub: ${entry.id} 시작 실패 (${error.message})`);
    client.close().catch(() => {});
    return;
  }
  if (gone()) {
    client.close().catch(() => {});
    return;
  }
  entry.client = client;
  console.log(`mcp-hub: ${entry.id} 시작`);
  client.onclose = () => {
    // 우리가 끈 것이면 넘어간다
    if (gone() || entry.client !== client) return;
    entry.client = undefined;
    clearTimeout(entry.timer);
    console.error(`mcp-hub: ${entry.id} 종료됨`);
    if (!entry.idleTime) setTimeout(() => !gone() && void wake(entry), 1000);
  };
  rest(entry);
}

// 처음 한 번 띄워 정보를 받는다. 실패하면 조금 쉬었다 다시 해 본다
async function startChild(id, info) {
  const entry = { id, ...info, client: undefined, info: undefined, lists: new Map(), busy: 0 };
  children.set(id, entry);
  for (let attempt = 0; !stopping && children.get(id) === entry; attempt++) {
    await wake(entry);
    if (entry.info) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(30000, 1000 * 2 ** Math.min(attempt, 5))));
  }
}

function stopChild(id) {
  const entry = children.get(id);
  if (!entry) return;
  children.delete(id);
  clearTimeout(entry.timer);
  entry.client?.close().catch(() => {});
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function findChild(name, version) {
  if (version) return children.get(`${name}@${version}`);
  const matches = [...children.entries()].filter(([, entry]) => entry.name === name);
  return matches.length === 1 ? matches[0][1] : undefined;
}

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { "content-type": "text/plain" });
    res.end("unauthorized");
    return;
  }
  const match = url.pathname.match(/^\/mcp\/([^/]+)$/);
  if (!match) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  // 알림용 GET 연결은 끝나지 않고 쌓여 부르는 쪽의 연결 한도를 채운다. 알림을 보내지 않으니 받지 않는다
  if (req.method === "GET") {
    res.writeHead(405, { allow: "POST", "content-type": "text/plain" });
    res.end("method not allowed");
    return;
  }
  const name = decodeURIComponent(match[1]);
  const child = findChild(name, url.searchParams.get("v"));
  if (!child) {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end(`${name} 없음`);
    return;
  }
  if (!child.info) await Promise.race([wake(child), new Promise((resolve) => setTimeout(resolve, 30000))]);
  if (!child.info) {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end(`${name} 준비 안 됨`);
    return;
  }
  try {
    const body = req.method === "POST" ? await readBody(req) : undefined;
    let parsed;
    if (body?.length) {
      try {
        parsed = JSON.parse(body.toString());
      } catch {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("bad json");
        return;
      }
    }
    const server = makeServer(child);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    // 응답이 끝나면 요청용 서버와 transport 만 정리한다 (자식은 그대로 둔다)
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await transport.handleRequest(req, res, parsed);
  } catch (error) {
    console.error(`mcp-hub: ${name} 요청 실패 (${error.message})`);
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(error.message);
  }
});

function portServers(desired) {
  const counts = {};
  for (const info of desired.values()) counts[info.name] = (counts[info.name] ?? 0) + 1;
  const servers = {};
  for (const [id, info] of desired) {
    // 같은 이름의 다른 버전이 나중에 추가돼도 주소가 바뀌지 않게 버전 해시를 붙인다
    const url = `http://127.0.0.1:${port}/mcp/${encodeURIComponent(info.name)}?v=${info.hash}`;
    const entry = {
      name: info.name,
      hash: info.hash,
      url,
      headers: { Authorization: `Bearer ${token}` },
    };
    // 이름이 겹치지 않으면 예전처럼 이름을 키로 쓰고, 버전이 여러 개면 id 로 나눈다
    servers[counts[info.name] > 1 ? id : info.name] = entry;
  }
  return servers;
}

function writePortFile(servers) {
  const data = { port, token, pid: process.pid, servers };
  const temp = `${portFile}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, portFile);
  chmodSync(portFile, 0o600);
}

// 전에 죽은 허브가 남긴 주소 파일인지 보고 지운다. 살아 있는 허브 것이면 그대로 둔다
function clearOldPortFile() {
  try {
    const data = JSON.parse(readFileSync(portFile, "utf8"));
    if (data.pid && data.pid !== process.pid) {
      try {
        process.kill(data.pid, 0);
        return;
      } catch {
        // 그 프로세스가 없으면 낡은 파일이다
      }
    }
  } catch {
    // 파일이 없거나 망가졌으면 그냥 지운다
  }
  rmSync(portFile, { force: true });
}

// 내가 쓴 주소 파일만 지운다 (새 허브가 이미 덮어썼으면 남겨 둔다)
function removePortFile() {
  try {
    const data = JSON.parse(readFileSync(portFile, "utf8"));
    if (data.token && data.token !== token) return;
  } catch {
    // 파일이 없으면 지울 것도 없다
  }
  rmSync(portFile, { force: true });
}

// 캐시 내용에 맞춰 자식들을 켜고 끄고 주소 파일을 새로 쓴다
function reconcile(announce) {
  const desired = loadCache();
  if (!desired) return;
  wanted = desired;
  for (const id of [...children.keys()]) {
    if (!desired.has(id)) stopChild(id);
  }
  for (const [id, info] of desired) {
    const entry = children.get(id);
    if (!entry) void startChild(id, info);
    else if (entry.idleTime !== info.idleTime) {
      entry.idleTime = info.idleTime;
      if (!info.idleTime) void wake(entry);
      rest(entry);
    }
  }
  if (announce) writePortFile(portServers(desired));
}

async function main() {
  clearOldPortFile();
  reconcile(false);
  // 처음 자식 연결이 끝날 시간을 조금 준다 (실패해도 포트는 열어 둔다)
  await new Promise((resolve) => setTimeout(resolve, 1500));

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", resolve);
  });

  reconcile(true);
  watchFile(cacheFile, { interval: 300 }, () => reconcile(true));
  console.log(`mcp-hub: 127.0.0.1:${port} 에 ${wanted.size}개 서버 공유 중`);
}

async function stop() {
  if (stopping) return;
  stopping = true;
  removePortFile();
  const closing = [];
  for (const child of children.values()) {
    clearTimeout(child.timer);
    if (child.client) closing.push(child.client.close().catch(() => {}));
  }
  children.clear();
  httpServer.close();
  httpServer.closeAllConnections?.();
  await Promise.all(closing);
  process.exit(0);
}

process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

main().catch((error) => {
  console.error(`mcp-hub: ${error.message}`);
  process.exit(1);
});
