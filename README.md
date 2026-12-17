# agent-mcp-sync

Sync one `mcp.json` file into the MCP server settings of Claude Code, opencode and Codex.

## Install

```sh
npm install agent-mcp-sync
```

## Usage

### Write a config file

Create `mcp.json`:

```json
{
  "$schema": "node_modules/agent-mcp-sync/schema.json",
  "my-remote-server": {
    "type": "remote",
    "url": "https://mcp.example.com/sse",
    "headers": {
      "Authorization": "Bearer ${API_TOKEN}"
    }
  },
  "my-local-server": {
    "type": "stdio",
    "command": ["npx", "-y", "some-mcp-server"]
  }
}
```

### Server types

| Type | Required | Description |
|------|----------|-------------|
| `remote` | `url` | Remote server over HTTP. `headers` can use environment variables as `${ENV_NAME}` |
| `stdio` | `command` | Local server over standard input and output |

### CLI

```sh
# Default (uses mcp.json in the current directory)
agent-mcp-sync

# Use another config file
agent-mcp-sync --config=path/to/mcp.json

# Write project settings instead of global ones
agent-mcp-sync --project=./my-project
```

### API

```ts
import { readServers, syncMcp } from "agent-mcp-sync";

const servers = readServers("mcp.json");
syncMcp(servers, { project: "./my-project" });
```

## Targets

| Target | Path | Note |
|--------|------|------|
| Claude Code (global) | `~/.claude.json` | Skipped if the file does not exist |
| opencode (global) | `~/.config/opencode/opencode.json` | Skipped if the file does not exist |
| Codex (global) | `~/.codex/config.toml` | `[mcp_servers.<name>]`. Skipped if the file does not exist |
| Claude Code (project) | `<project>/.mcp.json` | Created with `--project` |
| opencode (project) | `<project>/opencode.json` | Created with `--project` |
| Codex (project) | `<project>/.codex/config.toml` | Created with `--project`. Codex reads it only for trusted projects |

Codex settings are TOML, so comments in `config.toml` are lost when the file is rewritten.

## Release

Pushing to `main` publishes to npm when the `version` in `package.json` is not on npm yet.

## License

MIT
