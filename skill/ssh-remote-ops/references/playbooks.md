# Runbooks

Each runbook is read-only until the step marked **confirm**. Replace
`<cred>`, `<unit>` and paths with real values. Prefer `ssh_exec_raw` where a
step shows an array.

## Disk full

1. `df -hT -x tmpfs -x devtmpfs` - which filesystem is full.
2. `df -i` - rule out inode exhaustion (many small files).
3. Largest directories on that mount:
   `["du", "-xh", "--max-depth=2", "/var"]` then sort the result yourself, or
   `du -xh --max-depth=2 /var 2>/dev/null | sort -rh | head -n 20`.
4. Usual suspects: `journalctl --disk-usage`, `/var/log`, Docker
   (`docker system df`), old releases, core dumps, package caches.
5. Space held by deleted-but-open files: `lsof +L1 2>/dev/null | head -n 20`.
6. **confirm** a specific cleanup (for example `journalctl --vacuum-time=7d`,
   `docker image prune`, compressing or rotating one named log) and report
   space reclaimed with a second `df -h`.

## Service down or crash-looping

1. `systemctl status <unit> --no-pager -l` (exit code 3 just means inactive).
2. `journalctl -u <unit> -n 200 --no-pager` - first error after the last start.
3. Port actually listening? `ss -tlnp | grep -w <port>`.
4. Config check if the program has one (`nginx -t`, `apachectl configtest`,
   `sshd -t`, `docker compose config`).
5. Recent changes: `ls -lt /etc/<app> | head`, last deploy time, `last -n 10`.
6. **confirm** the fix and the restart; afterwards repeat steps 1-3.

For containers: `docker ps -a --format '{{.Names}}\t{{.Status}}'`, then
`docker logs --tail 200 <name>`.

## High load / slow server

1. `uptime; nproc` - load relative to cores.
2. `top -b -n 1 -o %CPU | head -n 20` and `-o %MEM`.
3. Memory pressure: `free -h; vmstat 1 5`; OOM kills:
   `journalctl -k --since "2 hours ago" | grep -i -m 20 "out of memory"`.
4. I/O wait: `iostat -x 1 3` (sysstat) or the `wa` column of `vmstat`.
5. Connections: `ss -s`; top talkers
   `ss -tn state established | awk 'NR>1{print $4}' | cut -d: -f1 | sort | uniq -c | sort -rn | head`.
6. Report the cause; **confirm** before stopping or renicing any process.

## Web app returns 5xx

1. Reproduce from the server itself: `["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code} %{time_total}\n", "http://127.0.0.1:<port>/health"]`.
2. Proxy error log: `tail -n 100 /var/log/nginx/error.log`.
3. App log / unit journal for the same timestamps.
4. Upstream reachable? DB / cache ports from the app host (`ss`, `nc -zv host port`).
5. Explain the chain (proxy -> app -> dependency) and where it breaks.

## TLS certificate expiry

1. `openssl s_client` waits for input, so feed it an empty line:
   `echo | openssl s_client -connect <domain>:443 -servername <domain> 2>/dev/null | openssl x509 -noout -dates -subject`.
2. Certbot: `certbot certificates`; renewal timer: `systemctl list-timers | grep -i certbot`.
3. **confirm** `certbot renew --dry-run` before a real renewal.

## Cron job "doesn't run"

1. Which crontab: `crontab -l`, `ls /etc/cron.d`, systemd timers
   (`systemctl list-timers --all`).
2. Did it fire: `journalctl -u cron -u crond --since today | tail -n 50`.
3. Cron has a minimal PATH and no `.bashrc` - compare `ssh_exec` (interactive
   shell) with `["env", "-i", "/bin/sh", "-c", "<the job command>"]` to
   reproduce cron's environment.
4. Check the script is executable and logs somewhere; suggest redirecting
   output to a log file.

## Reach a remote database safely

1. Confirm the DB listens only on localhost: `ss -tlnp | grep -E '5432|3306|6379|27017'`.
2. `ssh_tunnel_start` type `local`, e.g. `localPort 15432 -> localhost:5432`.
3. Give the user `127.0.0.1:15432` for their client; never print DB passwords.
4. `ssh_tunnel_stop` when done.

Alternatively open `ssh_session_start` and run the DB shell (`psql`, `mysql`)
inside it - the user types any password prompt themselves.

## Deploy a static site or build output

1. Build locally, verify the output folder.
2. Show the target: `ls -la <remote dir>`.
3. **confirm**, then `rsync_copy` `localPath: "./dist/"`, `remotePath: "<remote dir>/"`, `direction: "toRemote"`.
4. Fix ownership if needed (**confirm**), reload the web server if needed
   (**confirm**), then fetch the page with `curl -sI` from the server.

## Pull logs or a backup to this machine

- One file: `scp_copy` `direction: "fromRemote"`.
- Many files: create an archive on the server first
  (`tar -czf /tmp/logs-$(date +%F).tgz -C /var/log/app .`), copy it with
  `scp_copy`, then **confirm** removing the temporary archive.
