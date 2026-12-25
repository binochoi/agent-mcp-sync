# agent-mcp-sync

Write your MCP servers once. Use them in Claude Code, Codex and opencode.

- **One file, every harness.** Each AI coding harness keeps MCP servers in its own file and format. Describe your servers once in `mcp.json`, and `agent-mcp-sync` writes them into all three.
- **Per-repository MCP.** Point it at a repository and the servers are written to that repository's own config files, not your global ones. Everyone who clones the repo gets the same servers, in whichever harness they use.

```
                 ┌─> .mcp.json            (Claude Code)
mcp.json ─sync──┼─> .codex/config.toml   (Codex)
                 └─> opencode.json        (opencode)
```

## Install

```sh
npm install -D agent-mcp-sync
```

## Quick start

1. Create `mcp.json` at the root of your repository:

   ```json
   {
     "$schema": "node_modules/agent-mcp-sync/schema.json",
     "docs": {
       "type": "remote",
       "url": "https://mcp.example.com/mcp",
       "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
     },
     "files": {
       "type": "stdio",
       "command": ["npx", "-y", "some-mcp-server", "${HOME}/work"]
     }
   }
   ```

2. Write it into the repository's harness configs:

   ```sh
   npx agent-mcp-sync --project .
   ```

3. Open the repository in Claude Code, Codex or opencode. The servers are there.

## Per-repository MCP

With `--project <dir>`, only these files are written. Your global configs are not touched.

| Harness | File |
|---------|------|
| Claude Code | `<dir>/.mcp.json` |
| Codex | `<dir>/.codex/config.toml` |
| opencode | `<dir>/opencode.json` |

Missing files are created. Existing files keep their other settings; only the servers named in `mcp.json` are added or replaced.

Codex reads `.codex/config.toml` only in projects you have marked as trusted.

### Sync on install

Add a `prepare` script so the configs are refreshed every time someone runs `npm install` (or `pnpm install`):

```json
{
  "scripts": {
    "prepare": "agent-mcp-sync --project ."
  }
}
```

In a monorepo, each package can keep its own `mcp.json` and write into the repository root:

```json
{
  "scripts": {
    "prepare": "agent-mcp-sync -c mcp.json -p ../.."
  }
}
```

Servers from every package are merged into the same root files.

## Global MCP

Without `--project`, servers go into your user-level configs:

| Harness | File |
|---------|------|
| Claude Code | `~/.claude.json` |
| Codex | `~/.codex/config.toml` |
| opencode | `~/.config/opencode/opencode.json` |

A harness whose file does not exist is skipped, since it is probably not installed.

## Server types

| Type | Required | Description |
|------|----------|-------------|
| `remote` | `url` | Server over HTTP. Optional `headers`. |
| `streamable-http` | `url` | Same as `remote`. |
| `stdio` | `command` | Local process. `command` is an array: the program and its arguments. |

Each server is converted to the format each harness expects (`http` / `stdio` for Claude Code, `remote` / `local` for opencode, `url` / `command` for Codex).

### Shared local servers

The package includes `agent-mcp-hub`, which runs one shared stdio process per server name and major/minor version and exposes it over authenticated local HTTP. Global and per-repository syncs register their stdio definitions in `~/.cache/agent-mcp-sync/mcp.json`. Keep your original `mcp.json` files as the source of truth. Syncing a server again into the same project (or globally) drops what it registered there before, and entries of deleted project folders are dropped too.

There is nothing to install or keep running. Sync writes shared stdio servers as `npx ... agent-mcp-hub connect` commands, with no path from your machine in them. When a client starts one, it starts the hub if it is not running, then forwards messages to it. No address or token is written to these configs, except the global opencode config: opencode starts MCP servers again for every directory, so sync writes the hub address and token there and starts the hub itself. After a reboot, run sync again or open Claude Code or Codex before opencode. The hub log is `~/.cache/agent-mcp-sync/hub.log`. Set `"shared": false` on a server to run it directly. A server whose command has a relative path (`./.env`, `../tool`) is always run directly, because the hub does not run in your project folder.

If you installed the macOS service with an earlier version, remove it after syncing again:

```sh
launchctl bootout gui/$(id -u)/com.agent-mcp-sync.hub
rm ~/Library/LaunchAgents/com.agent-mcp-sync.hub.plist
```

A shared server is stopped after 5 minutes without a call and started again on the next one. The hub keeps its tool list, so opening a session does not start it. Set `"idleTime"` (minutes) to change the time, or `"idleTime": false` for a server that holds state you do not want to lose, such as open browser pages.

```json
{
  "browser": { "type": "stdio", "command": ["npx", "-y", "some-browser-mcp"], "idleTime": 30 },
  "recorder": { "type": "stdio", "command": ["npx", "-y", "some-recorder-mcp"], "idleTime": false }
}
```

### Environment variables

- **Headers:** `${NAME}` is filled in from the environment at sync time. If the variable is not set, that header is left out and a warning is printed. Set it and run again.
- **Commands:** `stdio` commands are wrapped in `sh -c`, so `${HOME}` and other variables are expanded when the harness starts the server, not at sync time. No secrets are written into the command.

## CLI

```
agent-mcp-sync [--config <file>] [--project <dir>]
```

| Option | Short | Default | Description |
|--------|-------|---------|-------------|
| `--config` | `-c` | `mcp.json` | Server list to read |
| `--project` | `-p` | | Write to this repository instead of the global configs |

## API

```ts
import { readServers, syncMcp } from "agent-mcp-sync";

syncMcp(readServers("mcp.json"), { project: "." });
```

## Notes

- Codex config is TOML. Comments in `config.toml` are lost when it is rewritten.
- Header values are written into the target files as plain text. Do not commit project config files that contain secrets.

## Release

Pushing to `main` publishes to npm when the `version` in `package.json` is not on npm yet.

## License

MIT
