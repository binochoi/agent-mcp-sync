import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";
import { hubToken } from "../bin/hub-token.mjs";

export type Client = "claude" | "opencode" | "codex";

export type ServerDef =
  | { type: "remote"; url: string; headers?: Record<string, string> }
  | { type: "streamable-http"; url: string; headers?: Record<string, string> }
  | { type: "stdio"; command: string[] };

// Some harnesses need different arguments; targets holds per-harness overrides.
// shared: run a stdio server once in mcp-hub for everyone (default true). share is the old name
// idleTime: minutes without a call before the hub stops a shared server (default 5, false keeps it running)
export type Server = ServerDef & { shared?: boolean; share?: boolean; idleTime?: number | false; targets?: Partial<Record<Client, Partial<ServerDef>>> };

export type Servers = Record<string, Server>;

// Addresses and token written by mcp-hub
export type HubServer = {
  name?: string;
  hash?: string;
  url: string;
  headers?: Record<string, string>;
};

export type HubInfo = {
  port: number;
  token: string;
  pid?: number;
  servers: Record<string, HubServer>;
};

export type SyncOptions = {
  project?: string;
};

type Target = {
  path: string;
  key: string;
  client: Client;
  convert: (server: ServerDef) => unknown;
  create: boolean;
  toml?: boolean;
};

// Apply a harness-specific override on top of the base server.
function forClient(server: Server, client: Client): ServerDef {
  const { targets, shared: _shared, share: _share, idleTime: _idleTime, ...base } = server;
  return { ...base, ...targets?.[client] } as ServerDef;
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Read the address list if mcp-hub is running.
export function readPorts(path = join(homedir(), ".mcp-hub.json")): HubInfo | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!data?.servers) return undefined;
    if (typeof data.pid === "number" && !isAlive(data.pid)) return undefined;
    return data as HubInfo;
  } catch {
    return undefined;
  }
}

// Base definition without targets/share. Same launch command means same shared server.
function baseServer(server: Server): ServerDef {
  const { targets, shared: _shared, share: _share, idleTime: _idleTime, ...base } = server;
  return base as ServerDef;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

// Ignore only the patch part of a version in command arguments (1.2.3 -> 1.2).
// Different major/minor versions, or anything else in the definition, stay separate.
function dropPatch(part: string) {
  return part.replace(/(^|==|~=|>=|<=|[@=~^<>!, ])(v?)(\d+)\.(\d+)\.(\d+)(?=$|[-+]|[^.\d])/g, (_, pre, v, major, minor) => `${pre}${v}${major}.${minor}`);
}

function hashBase(server: Server): ServerDef {
  const base = baseServer(server);
  if (base.type === "stdio") return { ...base, command: base.command.map(dropPatch) };
  return base;
}

export function serverHash(server: Server) {
  return createHash("sha256").update(JSON.stringify(canonical(hashBase(server)))).digest("hex").slice(0, 12);
}

// The hub runs in the home folder, so a command with ./ or ../ has to be run by the client itself
function needsFolder(server: Server) {
  return server.type === "stdio" && server.command.some((part) => /(^|[\s="'])\.\.?\//.test(part));
}

function isShared(server: Server) {
  return (server.shared ?? server.share) !== false && !needsFolder(server);
}

function serverId(name: string, server: Server) {
  return `${name}@${serverHash(server)}`;
}

type Cache = {
  version: number;
  servers: Record<string, any>;
  // Which syncs registered each entry. Kept outside the entry, because a hub hashes every field in it
  from: Record<string, string[]>;
};

// Syncing a name into the same place again replaces what that place registered before
function dropOld(cache: Cache, names: string[], ids: string[], owner: string) {
  for (const [key, entry] of Object.entries(cache.servers)) {
    const { name, ...server } = entry;
    const id = `${name}@${serverHash(server as Server)}`;
    // An older version's key for the same definition would override the new entry in the hub
    const copy = key !== id && ids.includes(id);
    const owners = cache.from[key];
    if (!copy && !owners) continue;
    const left = copy ? [] : owners.filter((from) => !(from === owner && names.includes(name)) && (from === "global" || existsSync(from)));
    if (left.length) {
      cache.from[key] = left;
    } else {
      delete cache.servers[key];
      delete cache.from[key];
    }
  }
}

// Collect synced stdio definitions in the cache file read by mcp-hub.
// owner is the project folder, or "global"
function updateCache(servers: Servers, owner: string) {
  const path = join(homedir(), ".cache", "agent-mcp-sync", "mcp.json");
  const entries: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.type !== "stdio") continue;
    const id = serverId(name, server);
    entries[id] = { name, ...baseServer(server), ...(isShared(server) ? {} : { shared: false }), ...(server.idleTime === undefined ? {} : { idleTime: server.idleTime }) };
  }
  // A server that is no longer stdio may still have an old entry to drop
  if (!Object.keys(entries).length && !existsSync(path)) return;
  withLock(path, () => {
    let data: Cache = { version: 1, servers: {}, from: {} };
    if (existsSync(path)) {
      try {
        data = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        data = { version: 1, servers: {}, from: {} };
      }
    }
    if (!data || typeof data !== "object" || !data.servers || typeof data.servers !== "object" || Array.isArray(data.servers)) {
      data = { version: 1, servers: {}, from: {} };
    }
    data.version = 1;
    data.from ??= {};
    dropOld(data, Object.keys(servers), Object.keys(entries), owner);
    Object.assign(data.servers, entries);
    for (const id of Object.keys(entries)) data.from[id] = [...new Set([...(data.from[id] ?? []), owner])];
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, path);
    chmodSync(path, 0o600);
  });
}

// The build may move this code into dist/_chunks, so look upward for bin
function hubPath() {
  const near = fileURLToPath(new URL("../bin/hub.mjs", import.meta.url));
  return existsSync(near) ? near : fileURLToPath(new URL("../../bin/hub.mjs", import.meta.url));
}

// Shared stdio servers run through `agent-mcp-hub connect`, which starts the hub when needed.
// Written without a local path, so a committed config works on every machine
function resolveShared(servers: Servers): Servers {
  const result: Servers = {};
  for (const [name, server] of Object.entries(servers)) {
    result[name] = server.type === "stdio" && isShared(server)
      ? { ...server, command: ["npx", "-y", "-p", "agent-mcp-sync@^1.8.0", "agent-mcp-hub", "connect", name, serverHash(server)] }
      : server;
  }
  return result;
}

// opencode starts its MCP servers again for every directory, so connect commands pile up.
// Point it at the hub address instead. Global config only: the token must not land in a repository.
function useHubAddress(servers: Servers): Servers {
  const port = Number(process.env.MCP_HUB_PORT || 4310);
  const result: Servers = {};
  for (const [name, server] of Object.entries(servers)) {
    const base = forClient(server, "opencode");
    // A per-harness command differs from the one the hub runs, so leave it as it is
    result[name] = server.type === "stdio" && isShared(server) && !server.targets?.opencode
      ? { type: "remote", url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(name)}?v=${serverHash(server)}`, headers: { Authorization: `Bearer ${hubToken()}` } }
      : base;
  }
  return result;
}

// Start mcp-hub now, since a client using its address cannot start it
function startHub() {
  if (readPorts()) return;
  const dir = join(homedir(), ".cache", "agent-mcp-sync");
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, "hub.log"), "a", 0o600);
  const hub = hubPath();
  // A second hub cannot take the port and exits
  spawn(process.execPath, [hub], { cwd: homedir(), detached: true, stdio: ["ignore", log, log] }).unref();
  closeSync(log);
}

function fillEnv(value: string) {
  let missing = false;
  const result = value.replace(/\$\{(\w+)\}/g, (_, name: string) => {
    const found = process.env[name];
    if (!found) {
      console.warn(`${name} is not set, so the header was skipped. Set it and run again`);
      missing = true;
    }
    return found ?? "";
  });
  return missing ? undefined : result;
}

function fillHeaders(headers?: Record<string, string>) {
  if (!headers) return undefined;
  const filled = Object.fromEntries(
    Object.entries(headers)
      .map(([k, v]) => [k, fillEnv(v)])
      .filter(([, v]) => v),
  );
  return Object.keys(filled).length ? filled : undefined;
}

// Wrap in sh so the shell expands values like ${HOME} at start
function wrapCommand(command: string[]) {
  const line = command.map((part) => `"${part.replace(/["\\`]/g, "\\$&")}"`).join(" ");
  return ["sh", "-c", `exec ${line}`];
}

function toClaude(server: Server) {
  if (server.type === "remote" || server.type === "streamable-http") {
    const headers = fillHeaders(server.headers);
    return { type: "http", url: server.url, ...(headers && { headers }) };
  }
  const [command, ...args] = wrapCommand(server.command);
  return { type: "stdio", command, args };
}

function toOpencode(server: Server) {
  if (server.type === "remote" || server.type === "streamable-http") {
    const headers = fillHeaders(server.headers);
    return { type: "remote", url: server.url, ...(headers && { headers }) };
  }
  return { type: "local", command: wrapCommand(server.command) };
}

function toCodex(server: Server) {
  if (server.type === "remote" || server.type === "streamable-http") {
    const headers = fillHeaders(server.headers);
    return { url: server.url, ...(headers && { http_headers: headers }) };
  }
  const [command, ...args] = wrapCommand(server.command);
  return { command, args };
}

function wait(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Several agents may sync into the same file at once, so let only one write at a time
function withLock(path: string, work: () => void) {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  for (let tries = 0; ; tries++) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      // A lock older than about 10 seconds is left over from a dead run
      if (tries > 200) rmSync(lock, { recursive: true, force: true });
      wait(50);
    }
  }
  try {
    work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function writeTarget(servers: Servers, target: Target) {
  // No global config file means the tool is not installed
  if (!existsSync(target.path) && !target.create) {
    console.log(`${target.path} not found, skipped`);
    return;
  }
  withLock(target.path, () => updateTarget(servers, target));
}

function updateTarget(servers: Servers, target: Target) {
  const found = existsSync(target.path);
  const read = target.toml ? parse : JSON.parse;
  const config: Record<string, any> = found ? read(readFileSync(target.path, "utf8")) : {};
  config[target.key] = { ...config[target.key] };
  for (const [name, server] of Object.entries(servers)) {
    config[target.key][name] = target.convert(forClient(server, target.client));
  }
  const text = target.toml ? stringify(config) : JSON.stringify(config, null, 2);
  // Leave the file alone when nothing changed, so running clients do not reload
  if (found && readFileSync(target.path, "utf8") === text + "\n") return;
  // Write to a temp file and swap it in, so a half-written file is never left
  const temp = `${target.path}.${process.pid}.tmp`;
  writeFileSync(temp, text + "\n");
  renameSync(temp, target.path);
  console.log(`Wrote ${Object.keys(servers).join(", ")} to ${target.path}`);
}

export function readServers(path: string): Servers {
  const { $schema, ...servers } = JSON.parse(readFileSync(path, "utf8"));
  return servers;
}

export function syncMcp(servers: Servers, options: SyncOptions = {}) {
  const home = homedir();
  const root = options.project && resolve(options.project);
  // With a project, write only to it and leave global configs alone
  const targets: Target[] = root
    ? [
        { path: join(root, ".mcp.json"), key: "mcpServers", client: "claude", convert: toClaude, create: true },
        { path: join(root, "opencode.json"), key: "mcp", client: "opencode", convert: toOpencode, create: true },
        { path: join(root, ".codex", "config.toml"), key: "mcp_servers", client: "codex", convert: toCodex, create: true, toml: true },
      ]
    : [
        { path: join(home, ".claude.json"), key: "mcpServers", client: "claude", convert: toClaude, create: false },
        { path: join(home, ".config", "opencode", "opencode.json"), key: "mcp", client: "opencode", convert: toOpencode, create: false },
        { path: join(home, ".codex", "config.toml"), key: "mcp_servers", client: "codex", convert: toCodex, create: false, toml: true },
      ];
  updateCache(servers, root || "global");
  const resolved = resolveShared(servers);
  for (const target of targets) {
    const direct = !root && target.client === "opencode";
    writeTarget(direct ? useHubAddress(servers) : resolved, target);
  }
  if (Object.values(servers).some((server) => server.type === "stdio" && isShared(server))) startHub();
}
