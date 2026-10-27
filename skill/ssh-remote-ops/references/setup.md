# Installing the ssh-mcp-server MCP server

This skill tells the agent *how* to operate servers; the actual SSH work is
done by the open-source **ssh-mcp-server** (MIT):
https://github.com/KinoThe-Kafkaesque/ssh-mcp-server

## Requirements

- Node.js 18 or newer
- A private key for each server, already on this machine, whose public key is
  in the server's `~/.ssh/authorized_keys`
- Optional, for `rsync_copy` only: `rsync` and the OpenSSH `ssh` client in PATH
  locally, and `rsync` on the server

## 1. Build the server

```bash
git clone https://github.com/KinoThe-Kafkaesque/ssh-mcp-server.git
cd ssh-mcp-server
npm install
npm run build
```

Note the absolute path to `build/index.js` - the examples below use
`/opt/ssh-mcp-server/build/index.js`.

## 2. Register it with your agent

The server speaks MCP over stdio. Use the server name `ssh-server` so tool
names match this skill.

**Claude Code**

```bash
claude mcp add ssh-server -- node /opt/ssh-mcp-server/build/index.js
```

**Claude Desktop** - `claude_desktop_config.json`, or install through Smithery:

```bash
npx -y @smithery/cli install @KinoThe-Kafkaesque/ssh-mcp-server --client claude
```

**Cursor** - `~/.cursor/mcp.json`; **Windsurf**, **Cline**, **Gemini CLI** and
most other agents accept the same shape in their MCP settings file:

```json
{
  "mcpServers": {
    "ssh-server": {
      "command": "node",
      "args": ["/opt/ssh-mcp-server/build/index.js"]
    }
  }
}
```

**VS Code (GitHub Copilot)** - `.vscode/mcp.json`:

```json
{
  "servers": {
    "ssh-server": {
      "type": "stdio",
      "command": "node",
      "args": ["/opt/ssh-mcp-server/build/index.js"]
    }
  }
}
```

**Codex CLI** - `~/.codex/config.toml`:

```toml
[mcp_servers.ssh-server]
command = "node"
args = ["/opt/ssh-mcp-server/build/index.js"]
```

Restart the agent, then ask it to "list my SSH credentials". An empty list
means the server is connected.

## 3. Add your first server

Ask the agent: *"Add an SSH credential called prod-web for deploy@203.0.113.10
using the key at ~/.ssh/id_ed25519, then check its uptime."*

The server's host key is pinned on that first connection. To pin it before
ever connecting, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the
server and give the agent the `SHA256:...` value as well.

## Where things are stored

- Credentials (name, host, username, key **path** - never key contents, and
  the pinned host key fingerprint): SQLite database at `~/ssh.db`. Delete an
  entry with `remove_credential`.
- Sessions and tunnels live in the server process memory and end when the
  agent restarts.

## Optional: shell CLI

The same repository ships `sshcli`, sharing `~/ssh.db`, with connection reuse
for scripts and terminals - see the repository README.
