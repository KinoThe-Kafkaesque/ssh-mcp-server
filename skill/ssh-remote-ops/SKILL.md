---
name: ssh-remote-ops
description: Operate remote Linux servers over SSH through the ssh-mcp-server MCP tools - run commands, triage logs, transfer files, drive interactive programs, and open port-forwarding tunnels using named, stored credentials. Use when the user asks to check, debug, deploy to, copy files to or from, or reach a service on a remote server or VPS.
when_to_use: The user mentions a server, host, VPS, box, droplet, instance, or "prod"/"staging" machine and wants something done or inspected on it; or asks to upload/download files to a remote machine; or needs to reach a remote database or dashboard port from their machine.
argument-hint: "[credential name] [what to do on the server]"
---

# SSH Remote Ops

Drive remote servers through the **ssh-mcp-server** MCP tools. Every remote
action references a stored credential by name, so hosts and key paths never
need to appear in the conversation after setup.

If the tools (`ssh_exec`, `list_credentials`, ...) are not available in this
agent, the MCP server is not installed. Walk the user through
[references/setup.md](references/setup.md) and stop until it is connected.

## Golden rules

1. **Start with `list_credentials`.** Pick the credential the user meant. If
   it is ambiguous (several hosts could match "the server"), ask - do not guess.
2. **Read before you write.** Inspect state (status, disk, logs, config) before
   changing anything, and show the user what you found.
3. **Confirm before changing a server.** Restarting or stopping services,
   editing config, deleting or overwriting files, package upgrades, firewall
   changes and anything on a production host need an explicit "yes" from the
   user first. Say exactly which command will run on which credential.
4. **Prefer `ssh_exec_raw` when the command has quotes, `|` inside a regex,
   `$`, globs you want passed literally, or user-supplied values.** Each array
   element reaches the remote program as one argument - no escaping bugs, no
   injection.
5. **Bound your output.** Use `tail -n`, `head`, `--since`, `-n` and `grep -m`
   so results stay readable. Output over 100 KB is cut to its first and last
   50 KB.
6. **Never paste secrets into commands.** Don't echo private keys, tokens or
   `.env` contents back to the user unless they asked for that specific value.

## Choosing the tool

| Need | Tool |
|---|---|
| One-off command, pipes and shell features welcome | `ssh_exec` (runs via `bash -ic`, so the user's aliases and PATH apply) |
| Command with tricky quoting or untrusted values | `ssh_exec_raw` with an argv array |
| Long command (build, backup, migration) | either exec tool with `timeout` up to `600000` ms |
| Copy **one file** | `scp_copy` (SFTP, no local binaries needed) |
| Copy a **directory** or many/large files | `rsync_copy` (incremental; needs `rsync` + `ssh` locally) |
| Program that prompts, or a REPL / TUI (`htop`, `psql`, `mysql`, password prompt) | `ssh_session_*` |
| Reach a remote-only port (DB, admin UI) from this machine | `ssh_tunnel_start` type `local` |
| Let the server reach a port on this machine | `ssh_tunnel_start` type `remote` |

Full parameters and error types: [references/tools.md](references/tools.md).

## Core workflows

### First-time setup of a host

Ask for: a short name (e.g. `prod-web`), the host/IP, the username, and the
**path** to a private key already on this machine. Then:

```json
add_credential { "name": "prod-web", "host": "203.0.113.10", "username": "deploy", "privateKeyPath": "~/.ssh/id_ed25519" }
```

Verify with `ssh_exec { "credentialName": "prod-web", "command": "whoami && hostname && uptime" }`.
Never ask the user to paste key contents - only the path.

The first connection pins the server's host key. For production hosts, offer
to pin it up front instead: the user runs `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
on the server (console or an existing trusted session) and you pass the
`SHA256:...` value as `hostKeyFingerprint` to `add_credential`.

### Health check

Run one read-only `ssh_exec` and summarize, flagging anything abnormal
(disk > 85 %, load above core count, failed units, low memory):

```text
uptime; nproc; free -h; df -hT -x tmpfs -x devtmpfs; systemctl --failed --no-legend; ss -tlnp 2>/dev/null | head -n 30
```

### Log triage

Find the right log first, then narrow down. Prefer `ssh_exec_raw` for
patterns:

```json
ssh_exec_raw { "credentialName": "prod-web", "command": ["journalctl", "-u", "nginx", "--since", "1 hour ago", "--no-pager", "-p", "warning"] }
ssh_exec_raw { "credentialName": "prod-web", "command": ["grep", "-E", "-m", "200", "error|timeout|refused", "/var/log/app/app.log"] }
```

Report: what failed, when it started, how often, and the most likely cause,
quoting only the relevant lines.

### Deploy / sync files

1. Show what will change (`git status` or `ls -la` on both sides).
2. Get confirmation.
3. Transfer: `rsync_copy` for directories (a trailing `/` on the source copies
   its *contents*), `scp_copy` for a single file.
4. Run the restart/reload the user approved, then re-check health and logs.

### Interactive programs

```text
ssh_session_start { credentialName }          -> sessionId
ssh_session_send  { sessionId, input: "psql -U app appdb\n" }
ssh_session_read  { sessionId }               -> output since last read
ssh_session_end   { sessionId }               # always close when done
```

Output arrives asynchronously: if a read returns `[No new output]`, wait
briefly and read again. Send `\u0003` for Ctrl+C and `q` / `:q\n` to leave
pagers and editors. Sessions idle for 30 minutes are closed automatically.
If a command asks for a password, tell the user and let them decide - do not
invent or reuse one.

### Tunnels

```json
ssh_tunnel_start { "credentialName": "prod-db", "type": "local", "localPort": 15432, "remoteHost": "localhost", "remotePort": 5432 }
```

The service is then reachable at `127.0.0.1:15432` on this machine. Pick an
unused high local port, tell the user the address, and stop the tunnel with
`ssh_tunnel_stop` when finished (`ssh_tunnel_list` shows open ones).

## When something fails

Errors come back as JSON with an `errorType` and a `suggestion`:

- `SSH_CONNECTION` - host unreachable / DNS / firewall. Check the host value with the user.
- `AUTH_FAILURE` - wrong user, key not in `authorized_keys`, or key permissions. Do not retry in a loop.
- `SHELL_PARSE_ERROR` - quoting problem or missing binary. Retry with `ssh_exec_raw`, or check the binary exists (`command -v name`).
- `COMMAND_FAILED` - the command ran and exited non-zero. Read `stderr`, explain, propose a fix.
- `TIMEOUT` - raise `timeout`, or run long jobs in the background with output to a file and poll it.
- `HOST_KEY_MISMATCH` - the server's identity changed since it was pinned. **Stop.** Tell the user both fingerprints from `stderr` and that this can mean a reinstalled server or an interception attempt. Never remove and re-add the credential to get past it unless the user confirms the new fingerprint is legitimate.
- `SESSION_NOT_FOUND` / `TUNNEL_NOT_FOUND` - it expired or was closed; start a new one.

Ready-made, step-by-step runbooks (disk full, service down, high load,
SSL expiry, cron debugging, DB access): [references/playbooks.md](references/playbooks.md).
