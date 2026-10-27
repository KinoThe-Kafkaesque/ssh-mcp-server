# ssh-mcp-server tool reference

All remote tools take a `credentialName` created with `add_credential`.

## Credentials

| Tool | Arguments | Notes |
|---|---|---|
| `add_credential` | `name`, `host`, `username`, `privateKeyPath`, `hostKeyFingerprint?` | Key file must exist locally; `~/` expands to home. Host: letters, digits, `.`, `-`, `_`, `:`. Optional fingerprint (`SHA256:...` from `ssh-keygen -lf`) pins the server key up front. |
| `list_credentials` | - | Returns stored records, including each pinned `hostKeyFingerprint`. |
| `remove_credential` | `name` | Deletes the record (and its pinned host key); the key file is untouched. |

**Host key pinning:** exec, SFTP, sessions and tunnels pin the server's host
key on a credential's first connection and refuse any different key later
(`HOST_KEY_MISMATCH`). `rsync_copy` uses the local OpenSSH client and its
`~/.ssh/known_hosts` with `StrictHostKeyChecking=accept-new`.

## Commands

| Tool | Arguments | Notes |
|---|---|---|
| `ssh_exec` | `credentialName`, `command` (string), `timeout?` | Runs `bash -ic '<command>'` on the server: pipes, `&&`, redirects, aliases and `.bashrc` PATH all work. Requires bash on the server. |
| `ssh_exec_raw` | `credentialName`, `command` (string array), `timeout?` | Each element is quoted as one argument. No shell features (no pipes or `$VAR` expansion) unless you pass `["sh", "-c", "..."]` yourself. |

- `timeout` is in milliseconds: default `120000`, capped at `600000`.
- A zero exit code returns plain stdout. Output above 100 KB is shortened to
  the first and last 50 KB with a size note; capture stops at 5 MB. For big
  output, redirect to a file on the server and read it in pieces.
- A non-zero exit code returns an error JSON (see below) that includes
  `stdout`, `stderr` and `exitCode`.

## File transfer

| Tool | Arguments | Notes |
|---|---|---|
| `scp_copy` | `credentialName`, `localPath`, `remotePath`, `direction` (`toRemote` / `fromRemote`) | Single file over SFTP. Destination directory must exist. 10-minute limit. |
| `rsync_copy` | same | `rsync -avz` over ssh. Directories, incremental, large trees. Paths may not contain shell metacharacters (`` ` $ " ' ; \ | & < > ``). Needs local `rsync` + `ssh`. |

Rsync trailing-slash rule: `localPath: "./site/"` copies the *contents* of
`site` into `remotePath`; `./site` creates `remotePath/site`.

## Interactive sessions (PTY)

| Tool | Arguments | Returns |
|---|---|---|
| `ssh_session_start` | `credentialName` | `sessionId` |
| `ssh_session_send` | `sessionId`, `input` | Bytes sent. Include `\n` to press Enter; `\u0003` = Ctrl+C, `\u0004` = Ctrl+D. |
| `ssh_session_read` | `sessionId`, `clear?` (default `true`) | Output buffered since the last read, or `[No new output]`. |
| `ssh_session_list` | - | Active sessions with last-activity time. |
| `ssh_session_end` | `sessionId` | Closes the shell. |

Sessions close after 30 minutes without activity. Each buffers up to 1 MB.
Output contains terminal escape codes - strip them mentally when summarizing.

## Tunnels

| Tool | Arguments | Notes |
|---|---|---|
| `ssh_tunnel_start` | `credentialName`, `type?` (`local` default / `remote`), `localPort`, `remoteHost`, `remotePort` | Returns `tunnelId`. |
| `ssh_tunnel_list` | - | Active tunnels. |
| `ssh_tunnel_stop` | `tunnelId` | Closes it. |

- **local** (`ssh -L`): listens on `127.0.0.1:localPort` here and forwards to
  `remoteHost:remotePort` as seen *from the server* (usually `localhost`).
- **remote** (`ssh -R`): the server listens on `remotePort` and forwards to
  `127.0.0.1:localPort` here. Whether it is reachable beyond the server's own
  loopback depends on the server's `GatewayPorts` setting - warn the user
  before exposing a local service this way.

## Error format

```json
{
  "errorType": "COMMAND_FAILED",
  "originalCommand": "systemctl status app",
  "exitCode": 3,
  "stdout": "...",
  "stderr": "...",
  "suggestion": "Command exited with code 3. Check stderr for details."
}
```

| errorType | Meaning | What to do |
|---|---|---|
| `SSH_CONNECTION` | Refused, unreachable, DNS failure, connect timeout | Check host/port/firewall with the user |
| `AUTH_FAILURE` | Key rejected, wrong user, host key problem | Check key path, `authorized_keys`, file permissions (600) |
| `SHELL_PARSE_ERROR` | Syntax error, bad substitution, command not found | Switch to `ssh_exec_raw`; verify the binary exists |
| `COMMAND_FAILED` | Non-zero exit | Read stderr and explain |
| `TIMEOUT` | Exceeded `timeout` | Raise it, or background the job and poll a log file |
| `HOST_KEY_MISMATCH` | Server key differs from the pinned fingerprint | Stop and show the user both fingerprints; re-add the credential only after they verify the new key |
| `SESSION_NOT_FOUND` | Session expired or closed | Start a new session |
| `TUNNEL_NOT_FOUND` | Tunnel closed | `ssh_tunnel_list`, then restart if needed |

Exit code 3 from `systemctl status` and exit code 1 from `grep` (no match)
are normal answers, not failures - interpret them before reporting an error.
