import { createHash } from 'crypto';
import { constants as fsConstants } from 'fs';
import { access, chmod, mkdir, open, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { spawn } from 'child_process';
import type { Credential } from './types.js';

const DEFAULT_CONTROL_PERSIST_SECONDS = 30 * 60;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 30;
const DEFAULT_INITIAL_BACKOFF_MS = 15_000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_LOCK_TIMEOUT_MS = 45_000;
const LOCK_POLL_MS = 50;

export interface ProcessResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

export type ProcessRunner = (command: string, args: string[]) => Promise<ProcessResult>;

interface FailureState {
    failures: number;
    retryAfter: number;
    message: string;
}

export interface ConnectionCacheOptions {
    cacheDir?: string;
    connectTimeoutSeconds?: number;
    controlPersistSeconds?: number;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    lockTimeoutMs?: number;
    now?: () => number;
    runner?: ProcessRunner;
    sleep?: (milliseconds: number) => Promise<void>;
}

export interface ConnectionCachePaths {
    controlPath: string;
    failurePath: string;
    lockPath: string;
}

export class ConnectionBackoffError extends Error {
    readonly retryAfterMs: number;

    constructor(retryAfterMs: number, previousMessage: string) {
        const waitSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
        const reason = previousMessage ? ` Last error: ${previousMessage}` : '';
        super(`SSH reconnect suppressed for ${waitSeconds}s to protect the host from repeated connection attempts.${reason}`);
        this.name = 'ConnectionBackoffError';
        this.retryAfterMs = retryAfterMs;
    }
}

function positiveInteger(value: string | undefined, fallback: number): number {
    if (value === undefined || value.length === 0) {
        return fallback;
    }
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function defaultCacheDir(): string {
    const runtimeDir = process.env.XDG_RUNTIME_DIR;
    if (runtimeDir && runtimeDir.startsWith('/')) {
        return join(runtimeDir, 'sshcli', 'connections');
    }
    return join(tmpdir(), `sshcli-${process.getuid?.() ?? 'user'}`, 'connections');
}

export function connectionCacheOptionsFromEnv(): ConnectionCacheOptions {
    return {
        cacheDir: process.env.SSHCLI_CACHE_DIR,
        connectTimeoutSeconds: positiveInteger(
            process.env.SSHCLI_CONNECT_TIMEOUT_SECONDS,
            DEFAULT_CONNECT_TIMEOUT_SECONDS,
        ),
        controlPersistSeconds: positiveInteger(
            process.env.SSHCLI_CONTROL_PERSIST_SECONDS,
            DEFAULT_CONTROL_PERSIST_SECONDS,
        ),
        initialBackoffMs: positiveInteger(
            process.env.SSHCLI_RECONNECT_BACKOFF_MS,
            DEFAULT_INITIAL_BACKOFF_MS,
        ),
        maxBackoffMs: positiveInteger(
            process.env.SSHCLI_RECONNECT_BACKOFF_MAX_MS,
            DEFAULT_MAX_BACKOFF_MS,
        ),
    };
}

export function validateSshEndpoint(credential: Pick<Credential, 'host' | 'username'>): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(credential.host)) {
        throw new Error('Credential host contains unsupported characters');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(credential.username)) {
        throw new Error('Credential username contains unsupported characters');
    }
}

export function connectionCacheKey(credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>): string {
    validateSshEndpoint(credential);
    const identity = [
        credential.host.toLowerCase(),
        credential.username,
        resolve(credential.privateKeyPath),
    ].join('\0');
    return createHash('sha256').update(identity).digest('hex').slice(0, 40);
}

export function connectionCachePaths(
    cacheDir: string,
    credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
): ConnectionCachePaths {
    const key = connectionCacheKey(credential);
    return {
        controlPath: join(cacheDir, `${key}.sock`),
        failurePath: join(cacheDir, `${key}.failure.json`),
        lockPath: join(cacheDir, `${key}.lock`),
    };
}

export function runProcess(command: string, args: string[]): Promise<ProcessResult> {
    return new Promise((resolveResult) => {
        const child = spawn(command, args, {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        child.on('error', (error) => {
            resolveResult({ exitCode: 1, stdout, stderr: `${stderr}${error.message}` });
        });
        child.on('close', (code) => {
            resolveResult({ exitCode: code ?? 1, stdout, stderr });
        });
    });
}

function delay(milliseconds: number): Promise<void> {
    return new Promise(resolveDelay => setTimeout(resolveDelay, milliseconds));
}

function compactError(result: ProcessResult): string {
    return (result.stderr || result.stdout || `ssh exited with code ${result.exitCode}`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 500);
}

export class SshConnectionCache {
    readonly cacheDir: string;
    readonly connectTimeoutSeconds: number;
    readonly controlPersistSeconds: number;
    readonly initialBackoffMs: number;
    readonly maxBackoffMs: number;
    readonly lockTimeoutMs: number;
    private readonly now: () => number;
    private readonly runner: ProcessRunner;
    private readonly sleep: (milliseconds: number) => Promise<void>;

    constructor(options: ConnectionCacheOptions = {}) {
        this.cacheDir = resolve(options.cacheDir ?? defaultCacheDir());
        this.connectTimeoutSeconds = options.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_SECONDS;
        this.controlPersistSeconds = options.controlPersistSeconds ?? DEFAULT_CONTROL_PERSIST_SECONDS;
        this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
        this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
        this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
        this.now = options.now ?? Date.now;
        this.runner = options.runner ?? runProcess;
        this.sleep = options.sleep ?? delay;
    }

    paths(credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>): ConnectionCachePaths {
        return connectionCachePaths(this.cacheDir, credential);
    }

    private async prepareCacheDir(): Promise<void> {
        await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
        await chmod(this.cacheDir, 0o700);
    }

    private connectionOptions(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        controlPath: string,
    ): string[] {
        validateSshEndpoint(credential);
        return [
            '-i', resolve(credential.privateKeyPath),
            '-o', 'BatchMode=yes',
            '-o', `ConnectTimeout=${this.connectTimeoutSeconds}`,
            '-o', 'ServerAliveInterval=30',
            '-o', 'ServerAliveCountMax=3',
            '-o', 'StrictHostKeyChecking=accept-new',
            '-o', `ControlPath=${controlPath}`,
        ];
    }

    private commonArgs(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        controlPath: string,
    ): string[] {
        return [
            ...this.connectionOptions(credential, controlPath),
            '-l', credential.username,
        ];
    }

    channelArgs(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        controlPath: string,
    ): string[] {
        return [
            ...this.commonArgs(credential, controlPath),
            '-o', 'ControlMaster=no',
        ];
    }

    sshTransportArgs(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        controlPath: string,
    ): string[] {
        return this.channelArgs(credential, controlPath);
    }

    scpArgs(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        controlPath: string,
    ): string[] {
        return [
            ...this.connectionOptions(credential, controlPath),
            '-o', 'ControlMaster=no',
        ];
    }

    private async checkMaster(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        controlPath: string,
    ): Promise<boolean> {
        const result = await this.runner('ssh', [
            ...this.commonArgs(credential, controlPath),
            '-O', 'check',
            credential.host,
        ]);
        return result.exitCode === 0;
    }

    private async readFailure(path: string): Promise<FailureState | undefined> {
        try {
            const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<FailureState>;
            if (
                Number.isInteger(parsed.failures) &&
                typeof parsed.retryAfter === 'number' &&
                typeof parsed.message === 'string'
            ) {
                return parsed as FailureState;
            }
        } catch {
            // Missing or malformed state is treated as an empty backoff cache.
        }
        return undefined;
    }

    private async writeFailure(path: string, previous: FailureState | undefined, message: string): Promise<FailureState> {
        const failures = (previous?.failures ?? 0) + 1;
        const backoffMs = Math.min(
            this.initialBackoffMs * (2 ** Math.min(failures - 1, 16)),
            this.maxBackoffMs,
        );
        const state: FailureState = {
            failures,
            retryAfter: this.now() + backoffMs,
            message,
        };
        await writeFile(path, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
        return state;
    }

    private async assertBackoffExpired(path: string): Promise<FailureState | undefined> {
        const failure = await this.readFailure(path);
        if (failure && failure.retryAfter > this.now()) {
            throw new ConnectionBackoffError(failure.retryAfter - this.now(), failure.message);
        }
        return failure;
    }

    private async lockIsStale(path: string): Promise<boolean> {
        try {
            const details = await stat(path);
            return this.now() - details.mtimeMs > this.lockTimeoutMs;
        } catch {
            return false;
        }
    }

    private async acquireLock(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
        paths: ConnectionCachePaths,
    ): Promise<'locked' | 'master-ready'> {
        const startedAt = this.now();
        for (;;) {
            try {
                const handle = await open(paths.lockPath, 'wx', 0o600);
                await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: this.now() }));
                await handle.close();
                return 'locked';
            } catch (error: unknown) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== 'EEXIST') {
                    throw error;
                }
            }

            if (await this.checkMaster(credential, paths.controlPath)) {
                return 'master-ready';
            }

            if (this.now() - startedAt > this.lockTimeoutMs) {
                if (await this.lockIsStale(paths.lockPath)) {
                    await rm(paths.lockPath, { force: true });
                    continue;
                }
                throw new Error('Timed out waiting for another sshcli process to establish the shared SSH connection');
            }
            await this.sleep(LOCK_POLL_MS);
        }
    }

    async ensure(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
    ): Promise<string> {
        await this.prepareCacheDir();
        const paths = this.paths(credential);
        if (await this.checkMaster(credential, paths.controlPath)) {
            return paths.controlPath;
        }

        const lockResult = await this.acquireLock(credential, paths);
        if (lockResult === 'master-ready') {
            return paths.controlPath;
        }

        try {
            if (await this.checkMaster(credential, paths.controlPath)) {
                return paths.controlPath;
            }

            const previousFailure = await this.assertBackoffExpired(paths.failurePath);
            // A crashed master can leave a dead Unix socket behind. OpenSSH
            // otherwise disables multiplexing and creates an untracked direct
            // connection, which is exactly what this cache must prevent.
            await rm(paths.controlPath, { force: true });
            const result = await this.runner('ssh', [
                ...this.commonArgs(credential, paths.controlPath),
                '-o', 'ControlMaster=yes',
                '-o', `ControlPersist=${this.controlPersistSeconds}`,
                '-N', '-f',
                credential.host,
            ]);

            if (result.exitCode !== 0) {
                const state = await this.writeFailure(paths.failurePath, previousFailure, compactError(result));
                throw new ConnectionBackoffError(state.retryAfter - this.now(), state.message);
            }
            if (!await this.checkMaster(credential, paths.controlPath)) {
                const failedCheck: ProcessResult = {
                    exitCode: 1,
                    stdout: '',
                    stderr: 'OpenSSH started but its control socket did not become ready',
                };
                const state = await this.writeFailure(paths.failurePath, previousFailure, compactError(failedCheck));
                throw new ConnectionBackoffError(state.retryAfter - this.now(), state.message);
            }

            await rm(paths.failurePath, { force: true });
            return paths.controlPath;
        } finally {
            await rm(paths.lockPath, { force: true });
        }
    }

    async status(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
    ): Promise<{ connected: boolean; controlPath: string; retryAfterMs?: number }> {
        await this.prepareCacheDir();
        const paths = this.paths(credential);
        const connected = await this.checkMaster(credential, paths.controlPath);
        const failure = connected ? undefined : await this.readFailure(paths.failurePath);
        return {
            connected,
            controlPath: paths.controlPath,
            retryAfterMs: failure && failure.retryAfter > this.now()
                ? failure.retryAfter - this.now()
                : undefined,
        };
    }

    async close(
        credential: Pick<Credential, 'host' | 'username' | 'privateKeyPath'>,
    ): Promise<boolean> {
        await this.prepareCacheDir();
        const paths = this.paths(credential);
        const connected = await this.checkMaster(credential, paths.controlPath);
        if (connected) {
            await this.runner('ssh', [
                ...this.commonArgs(credential, paths.controlPath),
                '-O', 'exit',
                credential.host,
            ]);
        }
        await Promise.all([
            rm(paths.controlPath, { force: true }),
            rm(paths.failurePath, { force: true }),
            rm(paths.lockPath, { force: true }),
        ]);
        return connected;
    }
}

export async function assertExecutableAvailable(command: string): Promise<void> {
    const pathEntries = (process.env.PATH ?? '').split(':').filter(Boolean);
    for (const entry of pathEntries) {
        try {
            await access(join(entry, command), fsConstants.X_OK);
            return;
        } catch {
            // Try the next PATH entry.
        }
    }
    throw new Error(`Required executable '${command}' was not found in PATH`);
}
