import { createHash } from 'crypto';
import type { Database } from 'sqlite';
import type { HostVerifier } from 'ssh2';
import { getSuggestion } from './errors.js';
import type { Credential, SSHErrorType } from './types.js';

const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;

export interface ConnectionFailure {
    errorType: SSHErrorType;
    stderr: string;
    suggestion: string;
}

export interface HostKeyGuard {
    hostVerifier: HostVerifier;
    describeConnectionError(err: Error): ConnectionFailure;
}

// Same format as `ssh-keygen -lf`: SHA256 of the raw key blob, unpadded base64.
export function fingerprintHostKey(key: Buffer): string {
    return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function normalizeFingerprint(value: unknown): string | null {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    if (typeof value !== 'string' || !FINGERPRINT_PATTERN.test(value.trim())) {
        throw new Error('hostKeyFingerprint must look like SHA256:<43 base64 characters>, as printed by ssh-keygen -lf');
    }
    return value.trim();
}

// Trust on first use: pin the first key seen for a credential, reject any other key afterwards.
export function createHostKeyGuard(db: Database, cred: Credential): HostKeyGuard {
    let rejection: ConnectionFailure | undefined;

    const hostVerifier: HostVerifier = (key, verify) => {
        const presented = fingerprintHostKey(key);
        const reject = (pinned: string) => {
            rejection = {
                errorType: 'HOST_KEY_MISMATCH',
                stderr: `Host key for credential '${cred.name}' changed. Pinned: ${pinned}. Presented: ${presented}.`,
                suggestion: getSuggestion('HOST_KEY_MISMATCH'),
            };
            verify(false);
        };

        if (cred.hostKeyFingerprint) {
            if (cred.hostKeyFingerprint === presented) {
                verify(true);
            } else {
                reject(cred.hostKeyFingerprint);
            }
            return;
        }

        (async () => {
            const result = await db.run(
                'UPDATE credentials SET hostKeyFingerprint = ? WHERE name = ? AND hostKeyFingerprint IS NULL',
                [presented, cred.name],
            );
            if (result.changes) {
                console.error(`Pinned host key for credential ${cred.name}: ${presented}`);
                verify(true);
                return;
            }
            // Another connection pinned a key first; compare against it.
            const row = await db.get<{ hostKeyFingerprint: string | null }>(
                'SELECT hostKeyFingerprint FROM credentials WHERE name = ?',
                [cred.name],
            );
            if (row?.hostKeyFingerprint === presented) {
                verify(true);
            } else {
                reject(row?.hostKeyFingerprint ?? 'unavailable');
            }
        })().catch((error: unknown) => {
            rejection = {
                errorType: 'SSH_CONNECTION',
                stderr: `Could not record host key for credential '${cred.name}': ${error instanceof Error ? error.message : String(error)}`,
                suggestion: 'Check that ~/ssh.db is writable, then retry.',
            };
            verify(false);
        });
    };

    return {
        hostVerifier,
        describeConnectionError(err) {
            if (rejection) {
                return rejection;
            }
            const errorType = err.message.toLowerCase().includes('authentication') ? 'AUTH_FAILURE' : 'SSH_CONNECTION';
            return { errorType, stderr: err.message, suggestion: getSuggestion(errorType) };
        },
    };
}
