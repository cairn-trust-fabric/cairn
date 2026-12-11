/**
 * tests/router_argument_contract.test.js
 * ---------------------------------------
 * The router must be SHOWN the argument contract it is required to satisfy, and
 * a call that is refused for not matching it must be repaired once rather than
 * narrated at the operator.
 *
 * THE OBSERVED FAILURE, 2026-08-28 (conv_1787916662054)
 * The operator asked "tell me my latest downloads". The router picked the right
 * tool and named its argument `path`; `list_directory` declares `dirPath`. The
 * argument-contract gate refused the call — correctly — and its explanatory
 * prose was then handed to the synthesiser as though it were a result to answer
 * from. The synthesiser returned nothing at all, so the composer-failure path
 * fired on top of it, and the operator received two stacked failure notices and
 * no answer for a question CAIRN can answer in milliseconds:
 *
 *     "Error: the call to 'list_directory' did not satisfy the tool's own contract..."
 *     "The model that composes replies failed on this turn..."
 *
 * Two defects, two fixes, both asserted here:
 *   1. `buildCapabilitySummary` published `name: description` and nothing else,
 *      so the router had to invent parameter names from prose. It now publishes
 *      the declared parameters — renderArgumentContract().
 *   2. Nothing ever recovered from the refusal — repairContractViolation(), wired
 *      into BOTH routing paths.
 */

import { renderArgumentContract } from '../src/orchestrator/index.js';
import { toolRegistry, isContractViolation, CONTRACT_VIOLATION_PREFIX } from '../src/gateway/toolRegistry.js';
import { toolDefinitions } from '../tools/definitions.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('the router is shown each tool argument contract', () => {
    test('required parameters are named and marked', () => {
        const rendered = renderArgumentContract({
            parameters: {
                type: 'object',
                properties: {
                    dirPath: { type: 'string' },
                    recursive: { type: 'boolean' },
                },
                required: ['dirPath'],
            },
        });

        expect(rendered).toContain('dirPath*');
        expect(rendered).toContain('recursive');
        expect(rendered).toContain('* = required');
        // Required first: the router reads top-down and only these refuse the call.
        expect(rendered.indexOf('dirPath')).toBeLessThan(rendered.indexOf('recursive'));
    });

    test('the exact argument the 2026-08-28 incident guessed wrong is now published', () => {
        const listDirectory = toolDefinitions.find((t) => t.name === 'list_directory');
        expect(listDirectory).toBeDefined();

        const rendered = renderArgumentContract(listDirectory);
        // `dirPath` is what the gate enforces. Before this, the only thing the
        // router saw was "List the contents of a local directory", from which
        // `path` is the obvious guess — and is what it guessed.
        expect(rendered).toContain('dirPath*');
        expect(rendered).not.toContain('path*');
    });

    test('MCP tools publish their contract too — inputSchema, not parameters', () => {
        // Reading only `parameters` would silently exempt every MCP tool, which is
        // the majority of the registry on a configured machine.
        const rendered = renderArgumentContract({
            inputSchema: { type: 'object', properties: { owner: {}, repo: {} }, required: ['owner', 'repo'] },
        });
        expect(rendered).toContain('owner*');
        expect(rendered).toContain('repo*');
    });

    test('a tool with no schema renders nothing at all, rather than claiming it takes no arguments', () => {
        // A tool with no declared schema is never refused by the gate, so saying
        // "args: none" would be a stronger claim than the registry makes.
        expect(renderArgumentContract({ name: 'x' })).toBe('');
        expect(renderArgumentContract({ parameters: { type: 'object', properties: {} } })).toBe('');
        expect(renderArgumentContract(null)).toBe('');
    });

    test('every native tool that declares a required argument publishes it', () => {
        const withRequired = toolDefinitions.filter((t) => (t.parameters?.required || []).length > 0);
        expect(withRequired.length).toBeGreaterThan(0);

        for (const tool of withRequired) {
            const rendered = renderArgumentContract(tool);
            for (const req of tool.parameters.required) {
                expect(rendered).toContain(`${req}*`);
            }
        }
    });
});

describe('a refused call is repaired against the registry, not against a copy of it', () => {
    beforeAll(() => {
        // discover() would reach for MCP servers and the vault index. Staging the
        // native definitions is what tests/tool_contract.test.js does for the same
        // reason, and keeps this hermetic.
        toolRegistry._nativeTools = toolDefinitions;
    });

    test('describeArgumentContract reads the schema the gate actually enforces', () => {
        const contract = toolRegistry.describeArgumentContract('list_directory');
        expect(contract).not.toBeNull();
        expect(contract.required).toContain('dirPath');
        expect(Object.keys(contract.properties)).toContain('dirPath');

        // The refusal the repair reacts to must name the same parameter.
        const refusal = toolRegistry.__testCheck('list_directory', { path: '~/Downloads' });
        expect(refusal.ok).toBe(false);
        expect(refusal.missing).toEqual(['dirPath']);
        expect(refusal.unrecognised).toEqual(['path']);
    });

    test('an unknown tool has no contract to repair against', () => {
        expect(toolRegistry.describeArgumentContract('no_such_tool_exists')).toBeNull();
    });

    test('the refusal is recognised by the shared prefix, not by a re-typed sentence', () => {
        const refusal = toolRegistry.__testCheck('list_directory', { path: '~/Downloads' });
        expect(refusal.message.startsWith(CONTRACT_VIOLATION_PREFIX)).toBe(true);
        expect(isContractViolation(refusal.message)).toBe(true);

        // Anything else, including the other refusal shapes, must not be repaired.
        expect(isContractViolation('SECURITY BLOCK: User denied permission.')).toBe(false);
        expect(isContractViolation('')).toBe(false);
        expect(isContractViolation(null)).toBe(false);
    });
});

describe('the repair is wired into both routing paths, not one', () => {
    // Same structural check the repeat guard carries, for the same reason: a
    // recovery attached to processIntent alone acquires a gap the moment
    // processIntentLocalFirst is exercised — and the local-first route is the one
    // the 2026-08-28 incident actually happened on.
    const code = fs.readFileSync(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');

    test('one implementation', () => {
        const declarations = code.match(/async function repairContractViolation\(/g) || [];
        expect(declarations).toHaveLength(1);
    });

    test('called from exactly two places', () => {
        const calls = code.match(/await repairContractViolation\(/g) || [];
        expect(calls).toHaveLength(2);
    });

    test('both inner methods call it after dispatch', () => {
        for (const method of ['#processIntentInner', '#processIntentLocalFirstInner']) {
            const start = code.indexOf(`async ${method}(`);
            expect(start).toBeGreaterThan(-1);
            const nextMethod = code.slice(start + 1).search(/\n    (async )?#[a-zA-Z]/);
            const body = code.slice(start, nextMethod === -1 ? undefined : start + 1 + nextMethod);
            expect(body).toContain('repairContractViolation(');
            // The repair must come after the tool has actually run — repairing a
            // refusal that has not happened yet is not a thing.
            expect(body.indexOf('toolRegistry.executeTool(')).toBeLessThan(
                body.indexOf('repairContractViolation('),
            );
        }
    });
});

describe('a repair that loses the operator data is refused, not reported as success', () => {
    // FOUND BY RUNNING THE PRODUCT, 2026-08-29 — not by a test.
    //
    // "remember this for later: my project codename is Bramblewick" routed to
    // save_skill with {skillName, value}; the contract wants
    // {name, description, workflowMd}. The repair renamed correctly and, having
    // no field a bare value fits, invented prose for the other two:
    //
    //     supplied   {"skillName":"project_codename","value":"Bramblewick"}
    //     corrected  {"name":"project_codename","description":"Remember the ...",
    //                 "workflowMd":"Save the project codename for future reference."}
    //
    // The call succeeded and was logged TOOL_CONTRACT_REPAIRED. "Bramblewick"
    // appears nowhere in the file that was written. A schema-valid call that has
    // lost what the operator said, reported as a success, is the exact failure
    // this codebase is organised against — arriving inside the fix for another one.
    const code = fs.readFileSync(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');

    test('supplied values are checked for survival into the corrected call', () => {
        expect(code).toMatch(/const droppedValues = Object\.entries\(toolArgs \|\| \{\}\)/);
        // Short strings are not checked: a one- or two-character argument is as
        // likely to appear by coincidence as by carry-over.
        expect(code).toMatch(/typeof v === 'string' && v\.trim\(\)\.length > 2/);
    });

    test('a dropped value abandons the repair rather than running it', () => {
        expect(code).toMatch(/if \(corrected && droppedValues\.length > 0\)/);
        const idx = code.indexOf('if (corrected && droppedValues.length > 0)');
        const block = code.slice(idx, idx + 900);
        expect(block).toMatch(/TOOL_CONTRACT_REPAIR_ABANDONED/);
        expect(block).toMatch(/return \{ repaired: false/);
        // It must not reach executeTool with the lossy arguments.
        expect(block).not.toMatch(/executeTool/);
    });

    test('the abandonment names the values that went missing', () => {
        // An operator whose words were dropped is entitled to see which ones.
        expect(code).toMatch(/no longer carried \$\{droppedValues\.length === 1 \? 'a value' : 'values'\}/);
        expect(code).toMatch(/droppedValues \}/);
    });

    test('the check runs before the empty-args check, so a lossy repair cannot slip past it', () => {
        const lossy = code.indexOf('const droppedValues = Object.entries(toolArgs || {})');
        const empty = code.indexOf('if (!corrected || typeof corrected !== ');
        expect(lossy).toBeGreaterThan(-1);
        expect(empty).toBeGreaterThan(-1);
        expect(lossy).toBeLessThan(empty);
    });
});
