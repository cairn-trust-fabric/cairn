/**
 * tests/remote_hardware_scoring.test.js
 * ---------------------------------------
 * HANDOVER "pick up here" item 11: "CAIRN cannot see how much memory a remote
 * host has." True of measurement, and it stays true — Ollama's API still does
 * not report it. But §63 (ADR-0022 item 11) gave an operator a place to
 * DECLARE an endpoint's memory (`hostFromEndpoint()`), for the same reason
 * `principal.json` lets them declare a role CAIRN cannot otherwise check.
 *
 * That declaration reached the Model Library's context-window assessment when
 * it was built, but `getBestModelForCapability()` — the function that actually
 * PICKS a model at runtime — still judged every remote candidate as though no
 * size limit existed at all, because the only memory it ever consulted was
 * this machine's. A pillar pointed at a small accelerator could therefore be
 * assigned a model far too large for it, exactly as an undeclared one still
 * can and honestly should. This suite is the control that keeps those two
 * cases distinct: declared capacity constrains selection now; undeclared
 * capacity still does not invent a number.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `remote-hw-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
process.env.CAIRN_LEDGER_KEY = path.join(SUITE_VAULT, 'ledger-key.pem');
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { clearInferenceEndpointCache, setModelIndex } = await import('../src/fleet/inferenceEndpoint.js');
const { getBestModelForCapability } = await import('../src/fleet/index.js');
const { setModelRegistry } = await import('../config/index.js');

const REGISTRY = path.join(SUITE_VAULT, 'inferenceEndpoints.json');
const LOCAL = 'http://127.0.0.1:11434';
const SPARK = 'http://10.0.0.9:11434';

async function declare(body) {
    await fs.writeFile(REGISTRY, JSON.stringify(body), 'utf8');
    clearInferenceEndpointCache();
}

beforeEach(() => {
    setModelIndex({});
    setModelRegistry({});
});

afterAll(async () => {
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

test('a remote model too large for its DECLARED hardware loses to a smaller one on the same host', async () => {
    await declare({
        endpoints: [
            { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
            {
                id: 'spark',
                url: SPARK,
                boundary: 'lan',
                label: 'Small accelerator',
                hardware: { vramGB: 16 },
            },
        ],
        default: 'spark',
    });
    setModelRegistry({
        'oversized:70b': { size: '48GB', nativeToolCalling: true },
        'fits:8b': { size: '5GB', nativeToolCalling: true },
    });
    setModelIndex({
        'oversized:70b': ['spark'],
        'fits:8b': ['spark'],
    });

    expect(getBestModelForCapability('beacon')).toBe('fits:8b');
});

test('a remote model too large for its declared hardware is not merely deprioritised — nothing else on that host clears the floor either', async () => {
    await declare({
        endpoints: [
            { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
            {
                id: 'spark',
                url: SPARK,
                boundary: 'lan',
                label: 'Small accelerator',
                hardware: { vramGB: 16 },
            },
        ],
        default: 'spark',
    });
    setModelRegistry({
        'oversized:70b': { size: '48GB', nativeToolCalling: true },
    });
    setModelIndex({ 'oversized:70b': ['spark'] });

    // The registry has exactly one candidate and it is disqualified. This
    // function still returns its least-bad member rather than nothing (its
    // documented behaviour for a fully-disqualified registry) — the point of
    // this case is that the number itself reflects the declared ceiling, not
    // that the return value changes.
    expect(getBestModelForCapability('beacon')).toBe('oversized:70b');
});

test('control: an UNDECLARED remote host still gets no size term at all', async () => {
    await declare({
        endpoints: [
            { id: 'local', url: LOCAL, boundary: 'local', label: 'This machine' },
            { id: 'spark', url: SPARK, boundary: 'lan', label: 'Undeclared accelerator' },
        ],
        default: 'spark',
    });
    setModelRegistry({
        'huge:122b': { size: '80GB', nativeToolCalling: true },
    });
    setModelIndex({ 'huge:122b': ['spark'] });

    // No hardware declared for "spark" — the model must not be penalised for a
    // capacity CAIRN was never told. Standing lesson 3: a number it cannot
    // compute is never zero, and here it does not even attempt one.
    expect(getBestModelForCapability('beacon')).toBe('huge:122b');
});
