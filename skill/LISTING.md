# Agensi listing copy - ssh-remote-ops

Paste each section into the matching field at https://www.agensi.io/dashboard/submit.
This file is not part of the ZIP.

## Skill Name (max 60)

SSH Remote Ops: Debug, Deploy & Tunnel From Your Agent

## Summary (max 300)

Let your agent work on your Linux servers over SSH: health checks, log triage, deploys with rsync, interactive shells and port-forwarding tunnels. Uses named stored credentials, asks before changing anything, and ships runbooks for disk-full, crash loops, 5xx errors and more.

## Full Description

Your agent can write the fix - this skill lets it **go apply it on the server**, safely.

**SSH Remote Ops** pairs with the open-source [ssh-mcp-server](https://github.com/KinoThe-Kafkaesque/ssh-mcp-server) (MIT, 15 tools) and teaches your agent when and how to use each one:

- **Run commands** with full shell features, or as argv arrays so regexes, quotes and user input never break or inject.
- **Triage incidents** with step-by-step runbooks: disk full, service down / crash-looping, high load, 5xx errors, TLS expiry, cron jobs that "don't run".
- **Deploy and sync files** - `scp` for single files, incremental `rsync` for directories, with the trailing-slash gotcha handled.
- **Drive interactive programs** (`psql`, `mysql`, `htop`, prompts) through real PTY sessions.
- **Open SSH tunnels** to reach a remote database or admin panel at `127.0.0.1` - and close them when done.

### Built to be safe on production

- **Host keys are pinned** on first connection (or up front from a fingerprint you supply); a server that suddenly presents a different identity is refused, not trusted.
- Servers are referenced by **name** (`prod-web`, `staging-db`). Hosts and key paths are stored once locally (`~/ssh.db`); key contents are never read into the chat.
- **Read before write**: the agent inspects and reports before touching anything.
- **Asks before every change** - restarts, config edits, deletions, upgrades - and shows the exact command and target host.
- Structured errors (`SSH_CONNECTION`, `AUTH_FAILURE`, `TIMEOUT`, ...) with a recovery strategy for each, so the agent doesn't retry blindly.

### What's in the package

- `SKILL.md` - rules, tool-selection table, core workflows
- `references/setup.md` - install + config for Claude Code, Claude Desktop, Cursor, VS Code Copilot, Codex CLI, Windsurf, Cline, Gemini CLI
- `references/tools.md` - every tool, argument, limit and error type
- `references/playbooks.md` - 9 production runbooks

**Requires:** Node.js 18+, the free ssh-mcp-server MCP server, and SSH key access to your servers.

## Demo - The request

> My API on prod-web started returning 502s about an hour ago. Figure out why.

## Demo - The result

```text
> list_credentials
  prod-web  deploy@203.0.113.10

> ssh_exec  prod-web
  curl -sS -o /dev/null -w "%{http_code}\n" http://127.0.0.1/api/health ; systemctl status api --no-pager | head -n 5
  502
  ● api.service - Node API
     Active: activating (auto-restart) (Result: exit-code) since 14:02:11 UTC

> ssh_exec_raw  prod-web  ["journalctl", "-u", "api", "-n", "40", "--no-pager"]
  14:01:58 node[8812]: Error: ENOSPC: no space left on device, write '/var/log/api/app.log'
  14:01:58 systemd[1]: api.service: Main process exited, code=exited, status=1/FAILURE

> ssh_exec  prod-web
  df -hT -x tmpfs -x devtmpfs ; du -xh --max-depth=1 /var/log 2>/dev/null | sort -rh | head -n 5
  /dev/vda1  ext4  40G  40G  0  100% /
  31G  /var/log
  30G  /var/log/api
```

**Diagnosis**

| | |
|---|---|
| Symptom | nginx returns 502 - upstream `api.service` is crash-looping |
| Cause | Root disk is 100 % full; the API dies with `ENOSPC` on its first log write |
| Culprit | `/var/log/api/app.log` - 30 GB, not covered by logrotate |

**Proposed fix (waiting for your OK - nothing has been changed yet)**

1. Truncate the oversized log to its last 50k lines: `tail -n 50000 app.log > app.log.tmp && mv app.log.tmp app.log`
2. `systemctl restart api`
3. Add `/etc/logrotate.d/api` (daily, rotate 7, compress) to prevent a repeat

Reply **"go"** and I'll apply steps 1-2, re-check health, and show you the logrotate file before installing it.

## Pricing

One-time - **$9**

## Tags

ssh, devops, server, linux, deployment, rsync, sftp, port-forwarding, incident-response, sysadmin, mcp

## Categories

DevOps & Cloud (primary), Security (secondary)

## Use cases

- Debug a production outage from your editor
- Deploy a static site or build output with rsync
- Check server health across several hosts
- Open a tunnel to a remote database
- Pull logs or backups to your machine

## Permissions

- Tools used: Terminal / Shell, Read Files, Write Files, Network Access
- Required tools & software:
  - ssh-mcp-server MCP server (https://github.com/KinoThe-Kafkaesque/ssh-mcp-server)
  - Node.js 18+
  - rsync + OpenSSH client (optional, for directory sync)
- Needs access to: your own SSH servers (key-based auth)
- File scopes: `~/ssh.db`, the SSH private key paths you register, and the local paths you choose to transfer

## Compatibility note

Works with any agent that supports MCP servers and SKILL.md: Claude Code, Claude Desktop, Cursor, VS Code Copilot, Codex CLI, Windsurf, Cline, Gemini CLI.
