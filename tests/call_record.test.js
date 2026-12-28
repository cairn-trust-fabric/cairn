/**
 * tests/call_record.test.js
 * --------------------------
 * The ledger said EXECUTED for a call a person had declined, and nothing in the
 * chain ever corrected it (found 2026-12-28). These run harmless calls through
 * the real registry and read the chain back.
 */

import fs from 'fs';
import path from 'path';

import { toolDefinitions } from '../tools/definitions.js';
import { toolRegistry } from '../src/gateway/toolRegistry.js';
import { requestApproval, resolveApproval } from '../src/api/approvals.js';
import { callInboundTool } from '../src/gateway/mcp/inboundHandler.js';
import {
    clearRefusalWindow,
    noteNotRun,
    noteRanIn,
    recordInboundRefusal,
    withCallRecord,
} from '../src/trust/callRecord.js';
import { describeEntry } from '../src/trust/describeRecord.js';
import {
    appendDecision,
    browseDecisions,
    getDecision,
    getTrace,
    initLedger,
    recordMatchesItsHash,
    verifyChain,
} from '../src/trust/ledgerStore.js';

let n = 0;
const trace = () => `call-record-${process.pid}-${++n}`;
const kinds = (id) => getTrace(id).map((r) => `${r.decision.split(' ')[0]}:${r.outcome}`);
/** A console that answers every prompt the same way. */
const answering = (answer) => (msg) => {
    if (msg.type === 'approval_required') setImmediate(() => resolveApproval(msg.requestId, answer));
};

beforeAll(() => {
    initLedger();
    toolRegistry._nativeTools = toolDefinitions;
});
beforeEach(() => clearRefusalWindow());
afterAll(() => expect(verifyChain().valid).toBe(true));

describe('a call that went through the gate', () => {
    test('is followed by how it ended, linked to the gate record', async () => {
        const id = trace();
        const result = await toolRegistry.executeTool('calculate', { expression: '6*7' }, [], null, id);
        const [gate, outcome, ...rest] = getTrace(id);
        expect(rest).toEqual([]);
        expect(gate.decision).toBe('ALLOW calculate');
        expect(outcome).toMatchObject({ decision: 'RESULT calculate', outcome: 'RETURNED' });
        expect(outcome.payload).toMatchObject({
            kind: 'call-outcome',
            gateRecord: gate.id,
            outputChars: String(result).length,
        });
        expect(outcome.payload.outputDigest).toMatch(/^[0-9a-f]{64}$/);
    });

    test('and never reached the tool says so', async () => {
        const id = trace();
        // Declares a required argument, so the contract check refuses it before dispatch.
        await toolRegistry.executeTool('get_skill', {}, [], null, id);
        expect(kinds(id)).toEqual(['ALLOW:EXECUTED', 'RESULT:NOT_RUN']);
    });

    test('a refusal at the gate has no outcome to add', async () => {
        const id = trace();
        // A harmless call from a client that holds nothing: refused, and safe if it were not.
        await toolRegistry.executeTool('calculate', { expression: '1' }, [], null, id, {
            client: { name: 'holds-nothing', capabilities: [], scopes: [] },
        });
        expect(kinds(id)).toEqual(['DENY:REJECTED']);
    });
});

describe('what a person answered', () => {
    const run = async (answer) => {
        const id = trace();
        let ran = false;
        const gate = appendDecision({
            traceId: id,
            actor: 'x',
            decision: 'ALLOW t',
            outcome: 'EXECUTED',
            payload: { toolName: 't' },
        });
        await withCallRecord({ tool: 't', sessionId: id, gateRecord: gate.id }, async () => {
            const said = await requestApproval('t', {}, 'task', 'terminal', answering(answer), id);
            if (said === 'deny') return 'blocked';
            ran = true;
            return 'done';
        });
        return { ran, records: getTrace(id), gate };
    };

    test('declining is in the chain, before the outcome, and the outcome is not "returned"', async () => {
        const { ran, records, gate } = await run('deny');
        expect(ran).toBe(false);
        expect(records.map((r) => r.outcome)).toEqual(['EXECUTED', 'DECLINED', 'DECLINED']);
        expect(records[1].payload).toMatchObject({
            kind: 'human-decision',
            how: 'user',
            answer: 'deny',
            gateRecord: gate.id,
        });
        expect(records[1].actor).not.toMatch(/^cairn:/);
        expect(describeEntry({ record: records[0], after: records.slice(1) })).toMatchObject({
            result: 'Declined',
            outcomeKnown: true,
        });
    });
    test('approving is in the chain', async () => {
        const { ran, records } = await run('approve_always');
        expect(ran).toBe(true);
        expect(records.map((r) => r.outcome)).toEqual(['EXECUTED', 'APPROVED', 'RETURNED']);
        expect(records[1].reasoning).toMatch(/from now on/);
    });
    test('an answer that could not be read is not attributed to a person', async () => {
        const { records } = await run('yes please');
        expect(records[1]).toMatchObject({ outcome: 'DECLINED', actor: 'cairn:approvals' });
        expect(records[1].payload.how).toBe('unrecognised_decision');
    });
    test('having nobody to ask is recorded as that', async () => {
        const id = trace();
        expect(await requestApproval('t', {}, 'task', 'terminal', null, id)).toBe('deny');
        expect(getTrace(id)[0].payload).toMatchObject({ how: 'no_channel', gateRecord: null });
    });
});

describe('the recorder does not change the call', () => {
    test('an error is recorded by type, not by message, and is still thrown', async () => {
        const id = trace();
        const boom = new TypeError('contents of a private file');
        await expect(
            withCallRecord({ tool: 't', sessionId: id, gateRecord: 'g' }, async () => {
                throw boom;
            }),
        ).rejects.toBe(boom);
        const [r] = getTrace(id);
        expect(r.outcome).toBe('FAILED');
        expect(JSON.stringify(r)).not.toContain('private file');
        expect(r.reasoning).toContain('TypeError');
    });
    test('two calls at once do not take each other’s ending', async () => {
        const a = trace();
        const b = trace();
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        await Promise.all([
            withCallRecord({ tool: 'a', sessionId: a, gateRecord: 'ga' }, async () => {
                await pause(20);
                noteNotRun('stopped');
            }),
            withCallRecord({ tool: 'b', sessionId: b, gateRecord: 'gb' }, () => pause(40)),
        ]);
        expect(getTrace(a)[0].outcome).toBe('NOT_RUN');
        expect(getTrace(b)[0].outcome).toBe('RETURNED');
    });
});

describe('an agent turned away before the gate', () => {
    const refusals = () => browseDecisions({ q: 'TURNED AWAY', limit: 200 }).records.map((r) => r.record);

    test('leaves a record naming what it called itself and what it wanted', async () => {
        const out = await callInboundTool({ clientName: 'stranger', name: 'calculate', args: {} });
        expect(out.status).toBe(403);
        expect(refusals()[0]).toMatchObject({
            actor: 'client:stranger',
            outcome: 'REJECTED',
            payload: { client: { name: 'stranger', verified: false } },
        });
    });
    test('cannot fill the ledger by asking again, and the repeats are counted', async () => {
        const start = refusals().length;
        const ask = (i, t) => recordInboundRefusal({ clientName: `c${i}`, tool: 'x', reason: 'No.' }, t);
        for (let i = 0; i < 200; i++) await ask(i % 50, 1e12);
        expect(refusals()).toHaveLength(start + 30);
        await ask(0, 1e12 + 61_000);
        expect(refusals()[0].payload.unrecordedBefore).toBe(170);
    });
});

describe('browsing', () => {
    test('a call and what became of it are one entry', async () => {
        const id = trace();
        await toolRegistry.executeTool('calculate', { expression: '1+1' }, [], null, id);
        const page = browseDecisions({ limit: 1 });
        expect(page.records[0].record.traceId).toBe(id);
        expect(page.records[0].after.map((r) => r.outcome)).toEqual(['RETURNED']);
        expect(page.total).toBeGreaterThan(page.entries);
    });
    test('pages cover every entry once, and stay put while records are added', () => {
        const seen = [];
        let before = null;
        do {
            const page = browseDecisions({ before, limit: 7 });
            seen.push(...page.records.map((r) => r.record.id));
            before = page.older;
            appendDecision({ decision: 'LATER', outcome: 'RECORDED' });
        } while (before !== null);
        expect(new Set(seen).size).toBe(seen.length);
        expect(seen.length).toBeGreaterThan(20);
    });
    test('"refused" finds a call the gate allowed and a person then declined', () => {
        const gate = appendDecision({
            decision: 'ALLOW zed',
            outcome: 'EXECUTED',
            payload: { toolName: 'zed' },
        });
        const find = () =>
            browseDecisions({ show: 'refused', limit: 200 }).records.some((r) => r.record.id === gate.id);
        expect(find()).toBe(false);
        appendDecision({ decision: 'RESULT zed', outcome: 'DECLINED', payload: { gateRecord: gate.id } });
        expect(find()).toBe(true);
    });
    test('search treats % and _ as themselves', () => {
        appendDecision({ decision: 'literal 50%_done', outcome: 'RECORDED' });
        expect(browseDecisions({ q: '50%_done' }).matching).toBe(1);
        expect(browseDecisions({ q: '50x_done' }).matching).toBe(0);
        expect(() => browseDecisions({ show: 'nonsense' })).toThrow(/filter/);
        expect(() => browseDecisions({ before: 'x' })).toThrow(/position/);
    });
    test('one record can be checked against its own hash', () => {
        const { id } = appendDecision({ decision: 'check me', outcome: 'RECORDED' });
        const record = getDecision(id);
        expect(recordMatchesItsHash(record)).toBe(true);
        expect(recordMatchesItsHash({ ...record, outcome: 'EXECUTED' })).toBe(false);
    });
    test('an allowed call with no outcome is not described as having run', () => {
        const { id } = appendDecision({
            decision: 'ALLOW old',
            outcome: 'EXECUTED',
            payload: { toolName: 'old' },
        });
        expect(describeEntry({ record: getDecision(id) })).toMatchObject({
            result: 'Allowed',
            outcomeKnown: false,
        });
    });
    test('reading does not write', () => {
        const { total } = browseDecisions();
        browseDecisions({ q: 'x', show: 'high-risk' });
        expect(browseDecisions().total).toBe(total);
    });
});

test('the console puts record text in as text, never as markup', () => {
    const src = fs.readFileSync(path.resolve('public/components/record.js'), 'utf8');
    expect(src).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});

test('an evidence bundle counts answers and endings apart, and says that EXECUTED means allowed', async () => {
    const { exportEvidenceBundle } = await import('../src/compliance/evidenceBundle.js');
    const id = trace();
    await toolRegistry.executeTool('calculate', { expression: '1+1' }, [], null, id);
    await requestApproval(
        'execute_command',
        { command: 'echo hi' },
        'task',
        'terminal',
        answering('deny'),
        id,
    );
    const out = await exportEvidenceBundle({ reason: 'record kinds' });
    const { counts } = JSON.parse(fs.readFileSync(path.join(out.dir, 'manifest.json'), 'utf8'));
    expect(counts.callOutcomes).toBeGreaterThan(0);
    expect(counts.humanAnswers).toBeGreaterThan(0);
    expect(counts.decisions).toBeGreaterThan(counts.callOutcomes + counts.humanAnswers);
    const howTo = fs.readFileSync(path.join(out.dir, 'VERIFY.md'), 'utf8');
    expect(howTo).toContain('`EXECUTED` on a gate decision means "allowed", not "ran"');
    expect(howTo).not.toContain('undefined');
});

test('the ending names the sandbox a call ran in, and claims none when none was reported', async () => {
    const id = trace();
    await withCallRecord({ tool: 'execute_command', sessionId: id, gateRecord: 'g' }, async () => {
        noteRanIn('windows_sandbox');
        return 'hello';
    });
    await withCallRecord({ tool: 'calculate', sessionId: id, gateRecord: 'h' }, async () => '42');
    const [boxed, plain] = getTrace(id);
    expect(boxed.payload.ranIn).toBe('windows_sandbox');
    expect(boxed.reasoning).toContain('in a sandbox (windows_sandbox)');
    expect(plain.payload.ranIn).toBeNull();
    expect(plain.reasoning).not.toContain('sandbox');
});

test('the prompt names the outside agent that asked, and names none when CAIRN asked', async () => {
    const asked = [];
    const console_ = (msg) => {
        asked.push(msg);
        answering('deny')(msg);
    };
    const ask = () =>
        requestApproval('write_file', { path: 'x' }, 'native_exec', 'terminal', console_, trace());
    await withCallRecord({ tool: 'write_file', gateRecord: 'g', client: 'claude-code' }, ask);
    await withCallRecord({ tool: 'write_file', gateRecord: 'h' }, ask);
    expect(asked.map((m) => m.outsideAgent)).toEqual(['claude-code', null]);
});
