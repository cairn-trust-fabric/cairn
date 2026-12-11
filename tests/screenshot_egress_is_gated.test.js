/**
 * tests/screenshot_egress_is_gated.test.js
 *
 * A screenshot does not leave the machine without the egress gate deciding it.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * Found 2026-09-21. `desktop_screenshot_analyze` captures the operator's whole
 * desktop and sends it to a cloud vision model. In 2.10.7 it was:
 *
 *   - in tools/executor.js READ_ONLY_TOOLS -- so no human was ever asked;
 *   - calling the Gemini SDK directly -- so the egress gate never ran;
 *   - in src/trust/governanceGate.js READ_TOOLS -- classified as a read;
 *   - absent from the inbound MCP gateway's NETWORK_TOOLS -- so a served
 *     agent's call was treated as local-only.
 *
 * On Windows with any cloud key configured, a model turn -- including one
 * steered by content it had been asked to read -- could send the operator's
 * screen off the machine with no prompt and no policy applied.
 *
 * A second vision tool, `browser_analyze_screenshot`, was removed rather than
 * fixed: it imported a config export that does not exist, so it returned "key
 * required" on every call and never sent anything, and it opened a fresh
 * browser rather than the session its description promised.
 *
 * ── HOW THIS IS TESTED ──────────────────────────────────────────────────────
 * The tool refuses on platform before reaching the gate off Windows, and CI is
 * Linux, so the DECISION is tested by calling gateScreenEgress() directly, and
 * the tool's WIRING -- that it asks before it captures -- by its source order.
 * On Windows the refusal path is also driven end to end. The positive-control
 * path is deliberately not: it would take a real picture of the screen of
 * whoever runs the suite.
 */

import fs from 'fs/promises';
import path from 'path';

const { executeTool, gateScreenEgress } = await import('../tools/executor.js');
const { resolveApproval } = await import('../src/api/approvals.js');
const { _drainPendingWrites } = await import('../src/utils/audit.js');

const POLICY = path.join(process.env.CAIRN_VAULT_DIR, 'egress_policy.json');

async function setCloudPolicy(cloud) {
    const open = { allow: ['conversation'], ask: [], deny: [] };
    await fs.writeFile(
        POLICY,
        JSON.stringify({ asOf: 'test', boundaries: { local: open, lan: open, cloud } }),
    );
}

/** Answer any approval prompt the gate raises, as the socket route does. */
const answering = (answer, seen) => (m) => {
    if (m.type === 'approval_required') {
        if (seen) seen.push(m);
        setImmediate(() => resolveApproval(m.requestId, answer));
    }
};

const TOOL = 'desktop_screenshot_analyze';

beforeEach(async () => {
    delete global.wss;
    await fs.rm(POLICY, { force: true });
});

describe('the default policy: a screenshot leaves only with consent', () => {
    test('nobody to ask: refused', async () => {
        const out = await gateScreenEgress(TOOL, 'what is on screen?', null, 's1');
        expect(out).toMatch(/EGRESS REFUSED/);
        expect(out).toMatch(/Nothing was captured or sent/);
    });

    test('asked, and the question names what leaves; refused on no', async () => {
        const seen = [];
        const out = await gateScreenEgress(TOOL, 'describe it', answering('deny', seen), 's2');
        expect(seen).toHaveLength(1);
        expect(JSON.stringify(seen[0].args)).toMatch(/screenshot, to a cloud model/);
        expect(out).toMatch(/EGRESS REFUSED/);
    });

    test('POSITIVE CONTROL: asked, and allowed on yes', async () => {
        expect(await gateScreenEgress(TOOL, 'describe it', answering('approve'), 's3')).toBeNull();
    });

    test('an unreadable answer is not consent', async () => {
        const out = await gateScreenEgress(TOOL, 'describe it', answering('reject'), 's4');
        expect(out).toMatch(/EGRESS REFUSED/);
    });
});

describe('an explicit policy decides', () => {
    test('POSITIVE CONTROL: a policy ALLOWING screen_content proceeds without asking', async () => {
        await setCloudPolicy({ allow: ['conversation', 'screen_content'], ask: [], deny: ['secret_like'] });
        const asked = [];
        expect(await gateScreenEgress(TOOL, 'describe it', answering('deny', asked), 's5')).toBeNull();
        expect(asked).toHaveLength(0);
    });

    test('a policy DENYING it blocks, and the refusal is recorded', async () => {
        await setCloudPolicy({ allow: ['conversation'], ask: [], deny: ['secret_like', 'screen_content'] });
        const out = await gateScreenEgress(TOOL, 'describe it', null, 's6');
        expect(out).toMatch(/EGRESS BLOCKED/);

        await _drainPendingWrites();
        const audit = await fs.readFile(path.join(process.env.CAIRN_VAULT_DIR, 'audit.jsonl'), 'utf8');
        expect(audit).toMatch(/EGRESS_DENIED[^\n]*desktop_screenshot_analyze/);
    });

    test('a policy written before this tag existed refuses it: unlisted means denied', async () => {
        // An organisation's policy from 2.10.7 or earlier cannot mention
        // screen_content, and default-deny on unlisted tags is the point.
        await setCloudPolicy({
            allow: ['conversation', 'vault_index'],
            ask: ['file_content', 'memory'],
            deny: [],
        });
        expect(await gateScreenEgress(TOOL, 'describe it', answering('approve'), 's7')).toMatch(
            /EGRESS BLOCKED/,
        );
    });

    test('the prompt is payload: a secret in it is refused even where screenshots are allowed', async () => {
        // The prompt was a text channel off the machine in its own right.
        await setCloudPolicy({ allow: ['conversation', 'screen_content'], ask: [], deny: ['secret_like'] });
        const out = await gateScreenEgress(TOOL, 'context: AKIAIOSFODNN7EXAMPLE is the key', null, 's8');
        expect(out).toMatch(/EGRESS BLOCKED/);
    });
});

describe('the tool is wired to the gate, and classified as what it does', () => {
    const between = (src, marker) => {
        const start = src.indexOf(`const ${marker}`);
        return src.slice(start, src.indexOf(']);', start));
    };

    test('it asks BEFORE it captures, and before the SDK is reached', async () => {
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const body = src.slice(src.indexOf(`if (name === '${TOOL}')`));
        const gate = body.indexOf('await gateScreenEgress(name,');
        expect(gate).toBeGreaterThan(-1);
        expect(gate).toBeLessThan(body.indexOf('CopyFromScreen'));
        expect(gate).toBeLessThan(body.indexOf('new GoogleGenerativeAI'));
    });

    test('every direct cloud SDK call in the executor is behind that gate', async () => {
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        const code = src
            .split('\n')
            .filter((l) => !/^\s*(\/\/|\*)/.test(l))
            .join('\n');
        const sdk = code.split('new GoogleGenerativeAI(').length - 1;
        const gated = code.split('await gateScreenEgress(name,').length - 1;
        expect(sdk).toBeGreaterThan(0);
        expect(sdk).toBe(gated);
    });

    test('it asks for approval itself, rather than being waved through as a read', async () => {
        const src = await fs.readFile(new URL('../tools/executor.js', import.meta.url), 'utf8');
        expect(between(src, 'READ_ONLY_TOOLS')).not.toContain(`'${TOOL}'`);
        expect(between(src, 'SELF_GATED_TOOLS')).toContain(`'${TOOL}'`);
    });

    test('the governance gate classes it WRITE, not READ', async () => {
        const src = await fs.readFile(new URL('../src/trust/governanceGate.js', import.meta.url), 'utf8');
        expect(between(src, 'READ_TOOLS')).not.toContain(`'${TOOL}'`);
        expect(between(src, 'WRITE_TOOLS')).toContain(`'${TOOL}'`);
    });

    test('the inbound gateway treats a served agent calling it as reaching the network', async () => {
        const { NETWORK_TOOLS } = await import('../src/gateway/mcp/inboundEgress.js');
        expect(NETWORK_TOOLS.has(TOOL)).toBe(true);
    });

    test('the dead vision tool is gone from everything the model or a client can reach', async () => {
        const { toolDefinitions } = await import('../tools/definitions.js');
        expect(toolDefinitions.map((t) => t.name)).not.toContain('browser_analyze_screenshot');
    });
});

const onWindows = process.platform === 'win32' ? describe : describe.skip;
onWindows('on Windows, end to end: refused means nothing was captured', () => {
    test('default policy, nobody to ask: refused, and no screenshot file was written', async () => {
        const sandbox = path.join(process.env.CAIRN_VAULT_DIR, '_sandbox');
        const before = await fs.readdir(sandbox).catch(() => []);
        const prevKey = process.env.CLOUD_API_KEY;
        const out = String(await executeTool(TOOL, { prompt: 'describe it' }, [], null, 's9'));
        // Refused by the gate, or stopped earlier for want of a key. Either way
        // the capture must not have run -- that is the property under test.
        expect(out).toMatch(/EGRESS REFUSED|key required/i);
        const after = await fs.readdir(sandbox).catch(() => []);
        expect(after.filter((f) => f.startsWith('desktop_')).length).toBe(
            before.filter((f) => f.startsWith('desktop_')).length,
        );
        process.env.CLOUD_API_KEY = prevKey;
    });
});
