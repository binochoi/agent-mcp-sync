#!/usr/bin/env node
// Share local stdio MCP processes over HTTP.
import { createServer } from "node:http";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, watchFile, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { serverHash } from "../dist/index.mjs";
import { installHub } from "./install-hub.mjs";
import { hubToken } from "./hub-token.mjs";
import { connect } from "./connect.mjs";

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

if (process.argv[2] === "connect") {
  await connect(process.argv.slice(3));
} else if (process.argv[2] === "install") {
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
const token = process.argv[2] === "connect" ? "" : hubToken();

const children = new Map(); // id + 작업 폴더 -> { id, client, transport, ready }
let wanted = new Map(); // 지금 캐시에 있는 공유 서버 id -> { name, hash, def }
let stopping = false;

function fill(value) {
  return value.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? "");
}

function baseDef(server) {
  const { targets: _targets, share: _share, ...base } = server;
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
    if (server.type !== "stdio" || server.share === false) continue;
    const hash = serverHash(server);
    const id = `${name}@${hash}`;
    result.set(id, { name, hash, def: baseDef(server) });
  }
  return result;
}

// 요청 하나마다 자식 client 에 그대로 넘기는 얇은 MCP 서버를 만든다
function makeServer(name, client) {
  const caps = client.getServerCapabilities() ?? {};
  const capabilities = {};
  if (caps.tools) capabilities.tools = {};
  if (caps.resources) capabilities.resources = {};
  if (caps.prompts) capabilities.prompts = {};
  const server = new Server(
    { name: `mcp-hub:${name}`, version: "1.0.0" },
    { capabilities, instructions: client.getInstructions() },
  );
  if (caps.tools) {
    server.setRequestHandler(ListToolsRequestSchema, () => client.listTools());
    server.setRequestHandler(CallToolRequestSchema, (req) => client.callTool(req.params));
  }
  if (caps.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, () => client.listResources());
    server.setRequestHandler(ListResourceTemplatesRequestSchema, () => client.listResourceTemplates());
    server.setRequestHandler(ReadResourceRequestSchema, (req) => client.readResource(req.params));
  }
  if (caps.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, () => client.listPrompts());
    server.setRequestHandler(GetPromptRequestSchema, (req) => client.getPrompt(req.params));
  }
  return server;
}

// 작업 폴더마다 stdio 서버를 하나씩 둔다. 처음 요청이 올 때 켜고, 죽으면 다음 요청에 다시 켠다
function getChild(id, dir) {
  const key = `${id}\n${dir}`;
  let entry = children.get(key);
  if (!entry) {
    entry = { id, client: undefined, transport: undefined, ready: undefined };
    children.set(key, entry);
    entry.ready = startChild(key, entry, wanted.get(id), dir);
  }
  return entry;
}

async function startChild(key, entry, info, dir) {
  const label = dir ? `${entry.id} (${dir})` : entry.id;
  const [command, ...args] = info.def.command.map(fill);
  const transport = new StdioClientTransport({
    command,
    args,
    cwd: dir || undefined,
    env: { ...process.env },
    stderr: "ignore",
  });
  const client = new Client({ name: `mcp-hub:${entry.id}`, version: "1.0.0" });
  entry.transport = transport;
  try {
    await client.connect(transport);
  } catch (error) {
    console.error(`mcp-hub: ${label} 시작 실패 (${error.message})`);
    transport.close().catch(() => {});
    if (children.get(key) === entry) children.delete(key);
    return;
  }
  if (stopping || children.get(key) !== entry) {
    client.close().catch(() => {});
    return;
  }
  entry.client = client;
  console.log(`mcp-hub: ${label} 시작`);
  transport.onclose = () => {
    if (stopping || children.get(key) !== entry) return;
    children.delete(key);
    console.error(`mcp-hub: ${label} 종료됨`);
  };
}

function stopChild(key) {
  const entry = children.get(key);
  if (!entry) return;
  children.delete(key);
  entry.client?.close().catch(() => {});
  entry.transport?.close().catch(() => {});
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function findId(name, version) {
  if (version) return wanted.has(`${name}@${version}`) ? `${name}@${version}` : undefined;
  const matches = [...wanted.entries()].filter(([, info]) => info.name === name);
  return matches.length === 1 ? matches[0][0] : undefined;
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
  const name = decodeURIComponent(match[1]);
  const id = findId(name, url.searchParams.get("v"));
  if (!id) {
    res.writeHead(503, { "content-type": "text/plain" });
    res.end(`${name} 없음`);
    return;
  }
  const dir = url.searchParams.get("dir") ?? "";
  const child = getChild(id, dir);
  if (!child.client) await Promise.race([child.ready, new Promise((resolve) => setTimeout(resolve, 30000))]);
  if (!child.client) {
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
    const server = makeServer(name, child.client);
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
  for (const [key, child] of [...children]) {
    if (!desired.has(child.id)) stopChild(key);
  }
  if (announce) writePortFile(portServers(desired));
}

async function main() {
  clearOldPortFile();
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
    if (child.transport) closing.push(child.transport.close().catch(() => {}));
  }
  children.clear();
  httpServer.close();
  httpServer.closeAllConnections?.();
  await Promise.all(closing);
  process.exit(0);
}

if (process.argv[2] !== "connect") {
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

if (process.argv[2] !== "connect") main().catch((error) => {
  console.error(`mcp-hub: ${error.message}`);
  process.exit(1);
});
