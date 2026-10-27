import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Database } from 'sqlite';
import { Client, Server, utils, type ParsedKey } from 'ssh2';
import { expandHomePath, getCredentialByName, initDb, validatePrivateKeyPath } from '../db.js';
import { handleAddCredential } from '../handlers/credentials.js';
import { createHostKeyGuard, fingerprintHostKey, normalizeFingerprint } from '../host-keys.js';
import type { Credential } from '../types.js';

async function withDb(run: (db: Database, dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-host-keys-'));
    const db = await initDb(join(dir, 'ssh.db'));
    try {
        await run(db, dir);
    } finally {
        await db.close();
        await rm(dir, { recursive: true, force: true });
    }
}

async function addCredential(db: Database, dir: string, name: string, hostKeyFingerprint?: string): Promise<Credential> {
    const keyPath = join(dir, `${name}_key`);
    await writeFile(keyPath, utils.generateKeyPairSync('ed25519').private);
    const result = await handleAddCredential(
        { name, host: '127.0.0.1', username: 'deploy', privateKeyPath: keyPath, hostKeyFingerprint },
        db,
    );
    assert.equal(result.isError, undefined, result.content[0].text);
    const cred = await getCredentialByName(db, name);
    assert.ok(cred);
    return cred;
}

function publicBlob(privateKey: string): Buffer {
    const parsed = utils.parseKey(privateKey) as ParsedKey;
    return parsed.getPublicSSH() as Buffer;
}

function verifyWith(guard: ReturnType<typeof createHostKeyGuard>, key: Buffer): Promise<boolean> {
    return new Promise((resolve) => {
        guard.hostVerifier(key, resolve);
    });
}

test('home-relative key paths expand to the home directory', () => {
    assert.equal(expandHomePath('~'), homedir());
    assert.equal(expandHomePath('~/.ssh/id_ed25519'), join(homedir(), '.ssh/id_ed25519'));
    assert.equal(expandHomePath('/etc/~/x'), '/etc/~/x');
    assert.equal(expandHomePath('~other/key'), '~other/key');
});

test('validatePrivateKeyPath resolves ~ before checking the file exists', async () => {
    const dir = await mkdtemp(join(homedir(), '.ssh-mcp-key-test-'));
    try {
        const keyPath = join(dir, 'id_test');
        await writeFile(keyPath, 'key');
        const relative = '~/' + keyPath.slice(homedir().length + 1);
        assert.equal(validatePrivateKeyPath(relative), keyPath);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('fingerprints match ssh-keygen -lf output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-fp-'));
    try {
        const pair = utils.generateKeyPairSync('ed25519');
        const pubPath = join(dir, 'host.pub');
        await writeFile(pubPath, pair.public + '\n');
        const keygen = execFileSync('ssh-keygen', ['-lf', pubPath, '-E', 'sha256'], { encoding: 'utf8' });
        assert.equal(fingerprintHostKey(publicBlob(pair.private)), keygen.split(' ')[1]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('normalizeFingerprint accepts ssh-keygen fingerprints and rejects anything else', () => {
    const fp = fingerprintHostKey(Buffer.from('host key'));
    assert.equal(normalizeFingerprint(fp), fp);
    assert.equal(normalizeFingerprint(undefined), null);
    assert.equal(normalizeFingerprint(''), null);
    assert.throws(() => normalizeFingerprint('MD5:aa:bb'));
    assert.throws(() => normalizeFingerprint('SHA256:short'));
});

test('first connection pins the host key and later keys must match it', async () => {
    await withDb(async (db, dir) => {
        const cred = await addCredential(db, dir, 'prod');
        const trusted = Buffer.from('trusted host key');
        const attacker = Buffer.from('attacker host key');

        assert.equal(await verifyWith(createHostKeyGuard(db, cred), trusted), true);
        const pinned = await getCredentialByName(db, 'prod');
        assert.equal(pinned?.hostKeyFingerprint, fingerprintHostKey(trusted));

        assert.ok(pinned);
        assert.equal(await verifyWith(createHostKeyGuard(db, pinned), trusted), true);

        const guard = createHostKeyGuard(db, pinned);
        assert.equal(await verifyWith(guard, attacker), false);
        const failure = guard.describeConnectionError(new Error('Host denied (verification failed)'));
        assert.equal(failure.errorType, 'HOST_KEY_MISMATCH');
        assert.match(failure.stderr, new RegExp(fingerprintHostKey(attacker).replace(/[+/]/g, '\\$&')));
    });
});

test('a stale credential record cannot pin over a key another connection already pinned', async () => {
    await withDb(async (db, dir) => {
        const stale = await addCredential(db, dir, 'race');
        assert.equal(await verifyWith(createHostKeyGuard(db, stale), Buffer.from('first key')), true);
        // `stale` still has no fingerprint in memory; the database does.
        assert.equal(await verifyWith(createHostKeyGuard(db, stale), Buffer.from('second key')), false);
        assert.equal(await verifyWith(createHostKeyGuard(db, stale), Buffer.from('first key')), true);
    });
});

test('add_credential pins a supplied fingerprint and rejects a malformed one', async () => {
    await withDb(async (db, dir) => {
        const fp = fingerprintHostKey(Buffer.from('known key'));
        const cred = await addCredential(db, dir, 'pinned', fp);
        assert.equal(cred.hostKeyFingerprint, fp);
        assert.equal(await verifyWith(createHostKeyGuard(db, cred), Buffer.from('other key')), false);

        const bad = await handleAddCredential(
            { name: 'bad', host: '127.0.0.1', username: 'deploy', privateKeyPath: join(dir, 'pinned_key'), hostKeyFingerprint: 'nope' },
            db,
        );
        assert.equal(bad.isError, true);
    });
});

test('initDb adds the fingerprint column to an existing credentials table', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-mcp-migrate-'));
    try {
        const dbPath = join(dir, 'ssh.db');
        const legacy = await initDb(dbPath);
        await legacy.exec('DROP TABLE credentials');
        await legacy.exec('CREATE TABLE credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, username TEXT NOT NULL, privateKeyPath TEXT NOT NULL)');
        await legacy.run("INSERT INTO credentials (name, host, username, privateKeyPath) VALUES ('old', 'h', 'u', '/k')");
        await legacy.close();

        const db = await initDb(dbPath);
        const cred = await getCredentialByName(db, 'old');
        assert.equal(cred?.hostKeyFingerprint, null);
        await db.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

function startServer(hostKey: string): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
        const server = new Server({ hostKeys: [hostKey] }, (client) => {
            client.on('authentication', (ctx) => ctx.accept());
            client.on('error', () => undefined);
        });
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: (server.address() as AddressInfo).port });
        });
    });
}

function connect(port: number, privateKey: Buffer, guard: ReturnType<typeof createHostKeyGuard>): Promise<string> {
    return new Promise((resolve) => {
        const conn = new Client();
        conn.on('ready', () => {
            conn.end();
            resolve('ready');
        });
        conn.on('error', (err) => resolve(guard.describeConnectionError(err).errorType));
        conn.connect({ host: '127.0.0.1', port, username: 'deploy', privateKey, hostVerifier: guard.hostVerifier });
    });
}

test('ssh2 connections succeed for the pinned server and fail with HOST_KEY_MISMATCH for an impostor', async () => {
    await withDb(async (db, dir) => {
        const cred = await addCredential(db, dir, 'live');
        const clientKey = Buffer.from(utils.generateKeyPairSync('ed25519').private);
        const real = await startServer(utils.generateKeyPairSync('ed25519').private);
        const impostor = await startServer(utils.generateKeyPairSync('ed25519').private);
        try {
            assert.equal(await connect(real.port, clientKey, createHostKeyGuard(db, cred)), 'ready');
            const pinned = await getCredentialByName(db, 'live');
            assert.ok(pinned);
            assert.equal(await connect(real.port, clientKey, createHostKeyGuard(db, pinned)), 'ready');
            assert.equal(await connect(impostor.port, clientKey, createHostKeyGuard(db, pinned)), 'HOST_KEY_MISMATCH');
        } finally {
            real.server.close();
            impostor.server.close();
        }
    });
});
