import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    ConnectionBackoffError,
    connectionCacheKey,
    SshConnectionCache,
    type ProcessRunner,
} from '../ssh-connection-cache.js';
import type { Credential } from '../types.js';

const credential: Credential = {
    name: 'primary',
    host: 'rate-limited.example.com',
    username: 'deploy',
    privateKeyPath: '/tmp/test-id_ed25519',
};

async function withCacheDir(run: (cacheDir: string) => Promise<void>): Promise<void> {
    const cacheDir = await mkdtemp(join(tmpdir(), 'sshcli-cache-test-'));
    try {
        await run(cacheDir);
    } finally {
        await rm(cacheDir, { recursive: true, force: true });
    }
}

test('connection identity is shared by aliases for the same endpoint and key', () => {
    const alias = { ...credential, name: 'alias', host: 'RATE-LIMITED.EXAMPLE.COM' };
    assert.equal(connectionCacheKey(credential), connectionCacheKey(alias));
    assert.notEqual(
        connectionCacheKey(credential),
        connectionCacheKey({ ...credential, username: 'another-user' }),
    );
});

test('repeated and concurrent ensure calls start only one master connection', async () => {
    await withCacheDir(async (cacheDir) => {
        let masterReady = false;
        let starts = 0;
        const runner: ProcessRunner = async (_command, args) => {
            const operation = args[args.indexOf('-O') + 1];
            if (operation === 'check') {
                return { exitCode: masterReady ? 0 : 1, stdout: '', stderr: '' };
            }
            if (args.includes('ControlMaster=yes')) {
                starts += 1;
                await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
                masterReady = true;
                return { exitCode: 0, stdout: '', stderr: '' };
            }
            return { exitCode: 1, stdout: '', stderr: 'unexpected operation' };
        };
        const firstProcessCache = new SshConnectionCache({ cacheDir, runner });
        const secondProcessCache = new SshConnectionCache({ cacheDir, runner });

        const [first, second] = await Promise.all([
            firstProcessCache.ensure(credential),
            secondProcessCache.ensure(credential),
        ]);
        const third = await secondProcessCache.ensure(credential);

        assert.equal(first, second);
        assert.equal(second, third);
        assert.equal(starts, 1);
    });
});

test('failed connection attempts create an exponential reconnect backoff', async () => {
    await withCacheDir(async (cacheDir) => {
        let now = 1_000;
        let starts = 0;
        const runner: ProcessRunner = async (_command, args) => {
            const operation = args[args.indexOf('-O') + 1];
            if (operation === 'check') {
                return { exitCode: 1, stdout: '', stderr: 'no master' };
            }
            if (args.includes('ControlMaster=yes')) {
                starts += 1;
                return { exitCode: 255, stdout: '', stderr: 'Too many connections' };
            }
            return { exitCode: 1, stdout: '', stderr: 'unexpected operation' };
        };
        const cache = new SshConnectionCache({
            cacheDir,
            runner,
            now: () => now,
            initialBackoffMs: 1_000,
            maxBackoffMs: 10_000,
        });

        await assert.rejects(cache.ensure(credential), (error: unknown) => {
            assert.ok(error instanceof ConnectionBackoffError);
            assert.equal(error.retryAfterMs, 1_000);
            assert.match(error.message, /Too many connections/);
            return true;
        });
        const nextProcessCache = new SshConnectionCache({
            cacheDir,
            runner,
            now: () => now,
            initialBackoffMs: 1_000,
            maxBackoffMs: 10_000,
        });
        await assert.rejects(nextProcessCache.ensure(credential), ConnectionBackoffError);
        assert.equal(starts, 1, 'backoff must refuse another TCP connection attempt');

        now = 2_001;
        await assert.rejects(cache.ensure(credential), (error: unknown) => {
            assert.ok(error instanceof ConnectionBackoffError);
            assert.equal(error.retryAfterMs, 2_000);
            return true;
        });
        assert.equal(starts, 2);
    });
});

test('close terminates a live master and clears cached state', async () => {
    await withCacheDir(async (cacheDir) => {
        let masterReady = true;
        let exits = 0;
        const runner: ProcessRunner = async (_command, args) => {
            const operation = args[args.indexOf('-O') + 1];
            if (operation === 'check') {
                return { exitCode: masterReady ? 0 : 1, stdout: '', stderr: '' };
            }
            if (operation === 'exit') {
                exits += 1;
                masterReady = false;
                return { exitCode: 0, stdout: '', stderr: '' };
            }
            return { exitCode: 1, stdout: '', stderr: 'unexpected operation' };
        };
        const cache = new SshConnectionCache({ cacheDir, runner });

        assert.equal(await cache.close(credential), true);
        assert.equal(exits, 1);
        assert.equal((await cache.status(credential)).connected, false);
    });
});
