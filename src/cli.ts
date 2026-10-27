#!/usr/bin/env node
import { Command } from 'commander';
import { spawn } from 'child_process';
import { resolve } from 'path';
import { initDb, getCredentialByName, validatePrivateKeyPath } from './db.js';
import {
    handleAddCredential,
    handleListCredentials,
    handleRemoveCredential,
} from './handlers/credentials.js';
import {
    assertExecutableAvailable,
    connectionCacheOptionsFromEnv,
    SshConnectionCache,
} from './ssh-connection-cache.js';
import { DEFAULT_TIMEOUT } from './constants.js';
import type { Credential } from './types.js';
import type { Database } from 'sqlite';

type McpResult = { content?: Array<{ type: string; text: string }>; isError?: boolean };

async function unwrap(p: Promise<McpResult>): Promise<number> {
    const r = await p;
    const text = r.content?.[0]?.text ?? JSON.stringify(r);
    if (r.isError) {
        console.error(text);
        return 1;
    }
    console.log(text);
    return 0;
}

function parsePositiveInteger(value: string, label: string): number {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) {
        console.error(`${label} must be a positive integer, got: ${value}`);
        process.exit(1);
    }
    return n;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function validateRemotePath(value: string): string {
    if (value.length === 0 || /[\r\n\0]/.test(value)) {
        throw new Error('remotePath must be non-empty and must not contain newlines or NUL bytes');
    }
    return value;
}

function validateRsyncPath(value: string): string {
    const path = validateRemotePath(value);
    if (/[`$"';\\|&<>]/.test(path)) {
        throw new Error('remotePath contains shell metacharacters that are not supported by rsync');
    }
    return path;
}

function remoteSpec(credential: Credential, remotePath: string): string {
    const host = credential.host.includes(':') ? `[${credential.host}]` : credential.host;
    return `${credential.username}@${host}:${remotePath}`;
}

async function loadCliCredential(credentialName: string): Promise<Credential> {
    const db = await initDb();
    try {
        const credential = await getCredentialByName(db, credentialName);
        if (!credential) {
            throw new Error(`Credential '${credentialName}' not found.`);
        }
        return {
            ...credential,
            privateKeyPath: validatePrivateKeyPath(credential.privateKeyPath),
        };
    } finally {
        await db.close();
    }
}

function runForeground(command: string, args: string[], timeout?: number): Promise<number> {
    return new Promise((resolveCode) => {
        const child = spawn(command, args, {
            shell: false,
            stdio: 'inherit',
        });
        let timedOut = false;
        let settled = false;
        const timeoutId = timeout === undefined
            ? undefined
            : setTimeout(() => {
                timedOut = true;
                child.kill('SIGTERM');
            }, timeout);

        const finish = (code: number) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timeoutId !== undefined) {
                clearTimeout(timeoutId);
            }
            resolveCode(code);
        };

        child.on('error', (error) => {
            console.error(`${command} failed to start: ${error.message}`);
            finish(1);
        });
        child.on('close', (code, signal) => {
            if (timedOut) {
                console.error(`${command} timed out after ${timeout}ms`);
                finish(124);
                return;
            }
            if (signal) {
                finish(signal === 'SIGINT' ? 130 : 1);
                return;
            }
            finish(code ?? 1);
        });
    });
}

function createConnectionCache(): SshConnectionCache {
    return new SshConnectionCache(connectionCacheOptionsFromEnv());
}

async function cachedCredential(credentialName: string): Promise<{
    cache: SshConnectionCache;
    controlPath: string;
    credential: Credential;
}> {
    await assertExecutableAvailable('ssh');
    const credential = await loadCliCredential(credentialName);
    const cache = createConnectionCache();
    const controlPath = await cache.ensure(credential);
    return { cache, controlPath, credential };
}

async function main(): Promise<number> {
    const program = new Command();
    program
        .name('sshcli')
        .description('SSH CLI backed by stored credentials')
        .version('1.0.0');

    // exec <credentialName> <command...>
    program
        .command('exec <credentialName> <command...>')
        .description('Run a remote shell command. Put flags before the command; the variadic captures the rest.')
        .option('-t, --timeout <ms>', 'timeout in milliseconds')
        .option('--raw', 'pass command as an argv array to ssh_exec_raw')
        .action(async (credentialName: string, command: string[], opts: { timeout?: string; raw?: boolean }) => {
            const timeout = opts.timeout !== undefined
                ? parsePositiveInteger(opts.timeout, '--timeout')
                : DEFAULT_TIMEOUT;
            const { cache, controlPath, credential } = await cachedCredential(credentialName);
            const remoteCommand = opts.raw
                ? command.map(shellQuote).join(' ')
                : `bash -ic ${shellQuote(command.join(' '))}`;
            const code = await runForeground('ssh', [
                ...cache.channelArgs(credential, controlPath),
                credential.host,
                remoteCommand,
            ], timeout);
            process.exit(code);
        });

    // scp <credentialName> <localPath> <remotePath> [direction]
    program
        .command('scp <credentialName> <localPath> <remotePath>')
        .description('Copy a single file over SFTP. direction: toRemote | fromRemote')
        .argument('[direction]', 'toRemote | fromRemote', 'toRemote')
        .action(async (credentialName: string, localPath: string, remotePath: string, direction: string) => {
            if (direction !== 'toRemote' && direction !== 'fromRemote') {
                console.error(`direction must be 'toRemote' or 'fromRemote', got: ${direction}`);
                process.exit(1);
            }
            await assertExecutableAvailable('scp');
            const { cache, controlPath, credential } = await cachedCredential(credentialName);
            const absoluteLocalPath = resolve(localPath);
            const remote = remoteSpec(credential, validateRemotePath(remotePath));
            const source = direction === 'toRemote' ? absoluteLocalPath : remote;
            const destination = direction === 'toRemote' ? remote : absoluteLocalPath;
            const code = await runForeground('scp', [
                ...cache.scpArgs(credential, controlPath),
                source,
                destination,
            ]);
            process.exit(code);
        });

    // rsync <credentialName> <localPath> <remotePath> [direction]
    program
        .command('rsync <credentialName> <localPath> <remotePath>')
        .description('Copy directories or larger trees with rsync. direction: toRemote | fromRemote')
        .argument('[direction]', 'toRemote | fromRemote', 'toRemote')
        .action(async (credentialName: string, localPath: string, remotePath: string, direction: string) => {
            if (direction !== 'toRemote' && direction !== 'fromRemote') {
                console.error(`direction must be 'toRemote' or 'fromRemote', got: ${direction}`);
                process.exit(1);
            }
            await assertExecutableAvailable('rsync');
            const { cache, controlPath, credential } = await cachedCredential(credentialName);
            const absoluteLocalPath = resolve(localPath);
            const remote = remoteSpec(credential, validateRsyncPath(remotePath));
            const source = direction === 'toRemote' ? absoluteLocalPath : remote;
            const destination = direction === 'toRemote' ? remote : absoluteLocalPath;
            const sshTransport = ['ssh', ...cache.sshTransportArgs(credential, controlPath)]
                .map(shellQuote)
                .join(' ');
            const code = await runForeground('rsync', [
                '-avz',
                '--protect-args',
                '-e', sshTransport,
                source,
                destination,
            ]);
            process.exit(code);
        });

    // creds command group
    const creds = program.command('creds').description('Manage stored SSH credentials');

    creds
        .command('add <name>')
        .description('Save a named credential')
        .requiredOption('--host <host>', 'remote host')
        .requiredOption('--user <username>', 'ssh username')
        .requiredOption('--key <privateKeyPath>', 'path to private key')
        .option('--host-key <fingerprint>', 'expected host key fingerprint (SHA256:...) for MCP connections')
        .action(async (name: string, opts: { host: string; user: string; key: string; hostKey?: string }) => {
            const db: Database = await initDb();
            const code = await unwrap(
                handleAddCredential(
                    { name, host: opts.host, username: opts.user, privateKeyPath: opts.key, hostKeyFingerprint: opts.hostKey },
                    db,
                ),
            );
            process.exit(code);
        });

    const cacheCommands = program.command('cache').description('Inspect or close shared SSH connections');

    cacheCommands
        .command('status <credentialName>')
        .description('Show whether the credential has a live shared connection')
        .action(async (credentialName: string) => {
            await assertExecutableAvailable('ssh');
            const credential = await loadCliCredential(credentialName);
            const status = await createConnectionCache().status(credential);
            console.log(JSON.stringify({
                credentialName,
                connected: status.connected,
                controlPath: status.controlPath,
                retryAfterMs: status.retryAfterMs ?? 0,
            }, null, 2));
            process.exit(status.connected ? 0 : 1);
        });

    cacheCommands
        .command('close <credentialName>')
        .description('Close the credential shared connection and clear its reconnect backoff')
        .action(async (credentialName: string) => {
            await assertExecutableAvailable('ssh');
            const credential = await loadCliCredential(credentialName);
            const closed = await createConnectionCache().close(credential);
            console.log(closed
                ? `Closed the shared SSH connection for '${credentialName}'.`
                : `No shared SSH connection was active for '${credentialName}'.`);
            process.exit(0);
        });

    creds
        .command('list')
        .description('List stored credential records')
        .action(async () => {
            const db: Database = await initDb();
            const code = await unwrap(handleListCredentials(db) as Promise<McpResult>);
            process.exit(code);
        });

    creds
        .command('rm <name>')
        .description('Delete a stored credential')
        .action(async (name: string) => {
            const db: Database = await initDb();
            const code = await unwrap(handleRemoveCredential({ name }, db));
            process.exit(code);
        });

    // session <credentialName> — foreground live interactive PTY shell
    program
        .command('session <credentialName>')
        .description('Open a live interactive SSH shell. Ctrl+D or exit to close.')
        .action(async (credentialName: string) => {
            try {
                const { cache, controlPath, credential } = await cachedCredential(credentialName);
                const code = await runForeground('ssh', [
                    ...cache.channelArgs(credential, controlPath),
                    '-tt',
                    credential.host,
                ]);
                process.exit(code);
            } catch (error: unknown) {
                console.error(error instanceof Error ? error.message : String(error));
                process.exit(1);
            }
        });

    // tunnel <credentialName> — foreground port-forward until SIGINT
    program
        .command('tunnel <credentialName>')
        .description('Run a foreground SSH port-forward. Ctrl+C to stop.')
        .option('--type <type>', 'local | remote', 'local')
        .requiredOption('--local-port <number>', 'local port to bind/expose')
        .requiredOption('--remote-host <host>', 'target host from the SSH server')
        .requiredOption('--remote-port <number>', 'target port on remote-host')
        .action(async (credentialName: string, opts: { type: string; localPort: string; remoteHost: string; remotePort: string }) => {
            const type = opts.type;
            if (type !== 'local' && type !== 'remote') {
                console.error(`--type must be 'local' or 'remote', got: ${type}`);
                process.exit(1);
            }
            const localPort = parsePositiveInteger(opts.localPort, '--local-port');
            const remotePort = parsePositiveInteger(opts.remotePort, '--remote-port');
            if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(opts.remoteHost)) {
                console.error('--remote-host contains unsupported characters');
                process.exit(1);
            }
            const { cache, controlPath, credential } = await cachedCredential(credentialName);
            const forward = type === 'local'
                ? ['-L', `127.0.0.1:${localPort}:${opts.remoteHost}:${remotePort}`]
                : ['-R', `0.0.0.0:${remotePort}:127.0.0.1:${localPort}`];
            console.log(type === 'local'
                ? `Forwarding 127.0.0.1:${localPort} to ${opts.remoteHost}:${remotePort} through ${credential.host}.`
                : `Forwarding ${credential.host}:${remotePort} to 127.0.0.1:${localPort}.`);
            console.error('Tunnel running in foreground. Press Ctrl+C to stop.');
            const code = await runForeground('ssh', [
                ...cache.channelArgs(credential, controlPath),
                '-o', 'ExitOnForwardFailure=yes',
                '-N', '-T',
                ...forward,
                credential.host,
            ]);
            process.exit(code);
        });

    await program.parseAsync(process.argv);
    return 0;
}

main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    });
