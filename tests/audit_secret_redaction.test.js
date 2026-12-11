/**
 * tests/audit_secret_redaction.test.js
 *
 * A credential must not become durable in the audit trail.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 * `redactSecrets` was written to close the egress half of the secret problem —
 * "encrypting them at rest does not help if they are then pasted into a prompt" —
 * and then had **no callers anywhere** in the repository. It was not merely
 * unwired: as written it decrypted every secret on every call, and on the DPAPI
 * backend one decryption is a `powershell.exe` spawn. Connecting it to the audit
 * writer, which runs on essentially every action, would have produced a redactor
 * so expensive that the first person to profile the product would have removed it.
 *
 * So the fix was two things: make it affordable (a process cache, invalidated on
 * every store mutation) and put it at the layer every record reaches.
 *
 * ── WHERE IT IS DELIBERATELY NOT WIRED ──────────────────────────────────────
 * Not the cloud egress path. `egressGate.js` DENIES `secret_like` content at every
 * boundary including local, and refusing to send is a stronger answer than sending
 * a redacted copy. Redaction belongs where a record MUST be written — an audit
 * entry cannot be refused, so the only choice is with the secret or without it.
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';

const CANARY = 'AIza-audit-canary-7c31e9f4a028';
const SHORT = 'abc';

let tmpVault;
let logAudit;
let setSecret;
let deleteSecret;
let redactSecrets;
let invalidateRedactionCache;

beforeAll(async () => {
    // A real vault on disk, because the point is what lands in the FILE.
    tmpVault = await fs.mkdtemp(path.join(os.tmpdir(), 'cairn-redact-'));
    process.env.CAIRN_VAULT_DIR = tmpVault;

    ({ logAudit } = await import('../src/utils/audit.js'));
    ({ setSecret, deleteSecret, redactSecrets, invalidateRedactionCache } =
        await import('../src/security/secretStore.js'));
});

afterAll(async () => {
    if (tmpVault) await fs.rm(tmpVault, { recursive: true, force: true }).catch(() => {});
});

/** Everything currently in the audit file, as raw text. */
async function auditText(vaultDir) {
    try {
        return await fs.readFile(path.join(vaultDir, 'audit.jsonl'), 'utf8');
    } catch {
        return '';
    }
}

describe('redactSecrets', () => {
    beforeEach(() => invalidateRedactionCache());

    test('replaces a stored value wherever it appears, and names the key', async () => {
        await setSecret('TEST_API_KEY', CANARY);
        const out = await redactSecrets(`before ${CANARY} after ${CANARY} end`);
        expect(out).not.toContain(CANARY);
        expect(out).toContain('[REDACTED:TEST_API_KEY]');
        // Both occurrences, not just the first.
        expect(out.match(/\[REDACTED:TEST_API_KEY\]/g)).toHaveLength(2);
        await deleteSecret('TEST_API_KEY');
    });

    test('leaves ordinary text untouched — the control', async () => {
        // Without this, "the output contained no secret" would also be satisfied
        // by a function that returned an empty string.
        await setSecret('TEST_API_KEY', CANARY);
        const plain = 'the daemon started and wrote 4 records to the vault';
        expect(await redactSecrets(plain)).toBe(plain);
        await deleteSecret('TEST_API_KEY');
    });

    test('ignores values too short to be distinctive', async () => {
        // A three-character "secret" would mangle every log line containing it.
        await setSecret('TEST_SHORT', SHORT);
        const text = 'abcdef is a perfectly ordinary abc word';
        expect(await redactSecrets(text)).toBe(text);
        await deleteSecret('TEST_SHORT');
    });

    test('redacts the longer of two overlapping secrets first', async () => {
        // One value being a prefix of another is not hypothetical: the set-api-key
        // route writes the same secret under two names. Shortest-first would leave
        // the tail of the longer value in the log.
        await setSecret('TEST_SHORT_KEY', 'secretvalue');
        await setSecret('TEST_LONG_KEY', 'secretvalue-with-more');
        const out = await redactSecrets('here is secretvalue-with-more in a line');
        expect(out).not.toContain('secretvalue');
        expect(out).not.toContain('-with-more');
        await deleteSecret('TEST_SHORT_KEY');
        await deleteSecret('TEST_LONG_KEY');
    });

    test('a rotated credential is redacted at its new value, not its old one', async () => {
        // The cache invalidation. Without it the redactor keeps stripping a value
        // nobody holds any more while the live one goes through in the clear —
        // the worst of both, and invisible.
        await setSecret('TEST_ROTATE', 'first-value-long');
        expect(await redactSecrets('x first-value-long y')).not.toContain('first-value-long');

        await setSecret('TEST_ROTATE', 'second-value-long');
        const out = await redactSecrets('x second-value-long y');
        expect(out).not.toContain('second-value-long');
        expect(out).toContain('[REDACTED:TEST_ROTATE]');
        await deleteSecret('TEST_ROTATE');
    });

    test('a deleted secret stops being redacted', async () => {
        await setSecret('TEST_GONE', 'value-to-remove');
        await deleteSecret('TEST_GONE');
        expect(await redactSecrets('value-to-remove')).toBe('value-to-remove');
    });

    test('non-string input is returned unchanged rather than thrown at', async () => {
        expect(await redactSecrets(null)).toBeNull();
        expect(await redactSecrets('')).toBe('');
        expect(await redactSecrets(42)).toBe(42);
    });
});

describe('the audit trail', () => {
    test('a credential passed in metadata never becomes durable', async () => {
        await setSecret('TEST_LEAK_KEY', CANARY);
        invalidateRedactionCache();

        const vault = process.env.CAIRN_VAULT_DIR;
        const before = await auditText(vault);
        expect(before).not.toContain(CANARY);

        // The realistic shape of the leak: not a field called `password`, but a
        // credential riding inside a tool's recorded arguments.
        await logAudit('sess-redact', 'CAIRN', 'TOOL_CALL', `syncing with ${CANARY}`, {
            args: { url: 'https://api.example.com', token: CANARY },
            nested: { deeper: [{ alsoHere: CANARY }] },
        });

        const after = await auditText(vault);

        // The record was written — redaction must not cost the entry.
        expect(after).toContain('TOOL_CALL');
        expect(after.length).toBeGreaterThan(before.length);

        // And the secret is not in it, in any of the three places it was put.
        expect(after).not.toContain(CANARY);
        expect(after).toContain('[REDACTED:TEST_LEAK_KEY]');

        // The line is still valid JSON. A redactor that corrupts the audit format
        // has destroyed the record while appearing to protect it.
        const lastLine = after.trim().split('\n').pop();
        const parsed = JSON.parse(lastLine);
        expect(parsed.decision).toBe('TOOL_CALL');
        expect(parsed.metadata.args.token).toBe('[REDACTED:TEST_LEAK_KEY]');
        expect(parsed.metadata.nested.deeper[0].alsoHere).toBe('[REDACTED:TEST_LEAK_KEY]');

        await deleteSecret('TEST_LEAK_KEY');
    });

    test('an ordinary record is written byte-for-byte as before — the control', async () => {
        // Proves the writer is not simply mangling everything. If this fails, the
        // assertion above proves nothing about discrimination.
        const vault = process.env.CAIRN_VAULT_DIR;
        await logAudit('sess-plain', 'CAIRN', 'ORDINARY_ACTION', 'nothing sensitive here', {
            count: 3,
            path: 'vault/scripts/hello.ps1',
        });

        const lastLine = (await auditText(vault)).trim().split('\n').pop();
        const parsed = JSON.parse(lastLine);
        expect(parsed.decision).toBe('ORDINARY_ACTION');
        expect(parsed.rationale).toBe('nothing sensitive here');
        expect(parsed.metadata.path).toBe('vault/scripts/hello.ps1');
        expect(lastLine).not.toContain('REDACTED');
    });
});
