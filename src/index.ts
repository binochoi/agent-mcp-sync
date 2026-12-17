import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse, stringify } from "smol-toml";

export type Server =
  | { type: "remote"; url: string; headers?: Record<string, string> }
  | { type: "streamable-http"; url: string; headers?: Record<string, string> }
  | { type: "stdio"; command: string[] };

export type Servers = Record<string, Server>;

export type SyncOptions = {
  project?: string;
};

type Target = {
  path: string;
  key: string;
  convert: (server: Server) => unknown;
  create: boolean;
  toml?: boolean;
};

function fillEnv(value: string) {
  let missing = false;
  const result = value.replace(/\$\{(\w+)\}/g, (_, name: string) => {
    const found = process.env[name];
    if (!found) {
      console.warn(`${name} 환경변수가 없어서 헤더를 뺌 (secrets.local.zsh에 추가하고 다시 실행할 것)`);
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

// ${HOME} 같은 값을 켜는 순간 셸이 펼치게 sh로 감싼다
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

function writeTarget(servers: Servers, target: Target) {
  const found = existsSync(target.path);
  // 글로벌 설정 파일이 없으면 그 도구가 안 깔린 것으로 본다
  if (!found && !target.create) {
    console.log(`${target.path} 가 없어서 건너뜀`);
    return;
  }
  const read = target.toml ? parse : JSON.parse;
  const config: Record<string, any> = found ? read(readFileSync(target.path, "utf8")) : {};
  config[target.key] = { ...config[target.key] };
  for (const [name, server] of Object.entries(servers)) {
    config[target.key][name] = target.convert(server);
  }
  mkdirSync(dirname(target.path), { recursive: true });
  const text = target.toml ? stringify(config) : JSON.stringify(config, null, 2);
  writeFileSync(target.path, text + "\n");
  console.log(`${target.path} 에 ${Object.keys(servers).join(", ")} 반영함`);
}

export function readServers(path: string): Servers {
  const { $schema, ...servers } = JSON.parse(readFileSync(path, "utf8"));
  return servers;
}

export function syncMcp(servers: Servers, options: SyncOptions = {}) {
  const home = homedir();
  const root = options.project && resolve(options.project);
  // 프로젝트를 지정하면 그 프로젝트에만 쓰고 전역 설정은 건드리지 않는다
  const targets: Target[] = root
    ? [
        { path: join(root, ".mcp.json"), key: "mcpServers", convert: toClaude, create: true },
        { path: join(root, "opencode.json"), key: "mcp", convert: toOpencode, create: true },
        { path: join(root, ".codex", "config.toml"), key: "mcp_servers", convert: toCodex, create: true, toml: true },
      ]
    : [
        { path: join(home, ".claude.json"), key: "mcpServers", convert: toClaude, create: false },
        { path: join(home, ".config", "opencode", "opencode.json"), key: "mcp", convert: toOpencode, create: false },
        { path: join(home, ".codex", "config.toml"), key: "mcp_servers", convert: toCodex, create: false, toml: true },
      ];
  for (const target of targets) writeTarget(servers, target);
}
