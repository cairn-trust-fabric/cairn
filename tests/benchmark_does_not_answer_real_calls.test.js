/**
 * tests/benchmark_does_not_answer_real_calls.test.js
 * ---------------------------------------------------
 * While a benchmark ran, every tool call in CAIRN was answered by its mocks: no
 * gate, no ledger record, and "Accepted" for a script that was never saved.
 */

import { withMockedTools, _getRealExecuteTool } from '../src/fleet/harness.js';
import { toolRegistry } from '../src/gateway/toolRegistry.js';
import { getTrace, initLedger } from '../src/trust/ledgerStore.js';

const gateOf = () => {
    let open;
    const opened = new Promise((r) => (open = r));
    return { open, opened };
};

beforeAll(() => initLedger());

test('the benchmark gets mocks; a real call at the same moment gets the tool, the gate and a record', async () => {
    const { open, opened } = gateOf();
    let mocked;
    const run = withMockedTools(async () => {
        await opened;
        // After an await and a timer, which is where a lost context would show.
        await new Promise((r) => setTimeout(r, 5));
        mocked = await toolRegistry.executeTool('calculate', { expression: '6*7' }, [], null, 'bench');
    });
    const real = await toolRegistry.executeTool('calculate', { expression: '6*7' }, [], null, 'real');
    open();
    await run;
    expect(real).toContain('42');
    expect(getTrace('real').map((r) => r.outcome)).toEqual(['EXECUTED', 'RETURNED']);
    expect(mocked).toMatch(/benchmark harness/);
    expect(getTrace('bench')).toEqual([]);
});

test('one run finishing does not take the mocks away from another', async () => {
    const { open, opened } = gateOf();
    const slow = withMockedTools(async () => {
        await opened;
        return toolRegistry.executeTool('execute_command', { command: 'echo no' }, [], null, 'bench-2');
    });
    await withMockedTools(async () => {});
    open();
    expect(await slow).toMatch(/does not run commands/);
    expect(getTrace('bench-2')).toEqual([]);
});

test('the real executor is back afterwards, also after a failure', async () => {
    await expect(
        withMockedTools(async () => {
            throw new Error('stop');
        }),
    ).rejects.toThrow('stop');
    expect(toolRegistry.executeTool).toBe(_getRealExecuteTool());
});
