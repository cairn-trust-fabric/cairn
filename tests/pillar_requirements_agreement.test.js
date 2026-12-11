/**
 * tests/pillar_requirements_agreement.test.js
 *
 * A pillar is described in one place, and every surface that acts on it agrees.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * A pillar's requirements lived in five places: `ROLE_REQUIREMENTS`,
 * `PILLAR_SCHEMAS` and `CONTRACT_ENFORCEMENT`, `CAIRN_MAX_PARAMS_B`, and seven
 * hand-written prose labels in the SOTA prompt.
 *
 * The concrete failure was the size ceiling. `CAIRN_MAX_PARAMS_B = 4` was enforced
 * in `autoAssignSotaFleetRoles` and in `getBestModelForCapability`, and was **absent from
 * `ROLE_REQUIREMENTS`** — so `recommendFleet`, the panel with the Install button,
 * would offer a 32B model for CAIRN that assignment would then refuse to assign.
 * The operator is left to work out which of the two surfaces is lying, which is
 * the same shape as the daemon panel naming a script the vault did not contain.
 *
 * ── WHAT THIS FILE ASSERTS ──────────────────────────────────────────────────
 * Not that the number is 4. That the surfaces AGREE — so moving the number, or
 * adding a ceiling to a second pillar, cannot leave one of them behind.
 */

import {
    ROLE_REQUIREMENTS,
    PILLARS,
    meetsRole,
    fitsSizeCeiling,
    parseBadgeParamsB,
    describePillarsForPrompt,
} from '../src/fleet/modelAdvisor.js';
import { CONTRACT_ENFORCEMENT } from '../src/contracts/pillarContracts.js';
import { parseParamsB } from '../src/fleet/benchmarkPlausibility.js';

/** A library entry as `parseLibraryIndex` produces them. */
const entry = (name, parameterSizes, capabilities = []) => ({
    name,
    capabilities,
    parameterSizes,
    pulls: 1000,
    ageDays: 30,
});

describe('the size ceiling is one number, read by every surface', () => {
    test('CAIRN_MAX_PARAMS_B is the table, not a second copy of it', async () => {
        // The re-export must be derived. If someone reintroduces a literal here,
        // the two can drift again and nothing else in this file would notice.
        const { CAIRN_MAX_PARAMS_B } = await import('../src/fleet/index.js');
        expect(CAIRN_MAX_PARAMS_B).toBe(ROLE_REQUIREMENTS.cairn.maxParamsB);
    });

    test('recommendFleet will not offer for CAIRN what assignment would refuse', () => {
        // The regression, stated directly. A family whose smallest build exceeds
        // the ceiling is not offerable for CAIRN.
        const big = entry('huge-model', ['32b', '70b']);
        expect(meetsRole(big, 'cairn').ok).toBe(false);
        expect(meetsRole(big, 'cairn').reason).toMatch(/capped at 4B/);

        // And the same model IS offerable for a pillar with no ceiling, so the
        // filter discriminates rather than rejecting large models everywhere.
        expect(meetsRole(big, 'beacon').ok).toBe(true);
        expect(meetsRole(big, 'compass').ok).toBe(true);
    });

    test('a family with any build under the ceiling is offered', () => {
        // An entry is a FAMILY. qwen2.5 ships 0.5b through 72b, and the specific
        // build is chosen later by resolveModelForHost — so the question is
        // whether a usable build exists, not whether the family is small.
        expect(meetsRole(entry('mixed', ['1.5b', '7b', '32b']), 'cairn').ok).toBe(true);
        expect(meetsRole(entry('tiny', ['270m']), 'cairn').ok).toBe(true);
    });

    test('an unreadable size is not treated as too large', () => {
        // Unknown is not the same as oversized. Excluding on a parsing failure
        // would silently narrow the library whenever upstream changed its badges.
        expect(meetsRole(entry('nosize', []), 'cairn').ok).toBe(true);
        expect(meetsRole(entry('junk', ['enormous']), 'cairn').ok).toBe(true);
    });

    test('every pillar without a declared ceiling accepts any size', () => {
        for (const role of PILLARS) {
            if (ROLE_REQUIREMENTS[role].maxParamsB) continue;
            expect(fitsSizeCeiling(entry('x', ['405b']), role).ok).toBe(true);
        }
    });

    test('the two size parsers agree on the same model at the same boundary', () => {
        // `parseParamsB` reads an installed TAG, `parseBadgeParamsB` reads a library
        // BADGE. Two inputs, two parsers — and if they disagreed about what "7b"
        // means, the panel and the assigner would disagree about one model.
        for (const n of ['1.5', '4', '7', '32']) {
            expect(parseBadgeParamsB(`${n}b`)).toBe(parseParamsB(`model:${n}b`));
        }
        expect(parseBadgeParamsB('270m')).toBe(parseParamsB('model:270m'));
    });

    test('parseBadgeParamsB refuses what is not a bare size token', () => {
        // Deliberately strict. The reason this is a separate parser from
        // parseParamsB is that loosening that one to accept bare tokens would make
        // it match the "3b" inside a name like `qwen3b-instruct`.
        for (const junk of ['qwen3b-instruct', 'b', '', null, undefined, '0b', '-4b']) {
            expect(parseBadgeParamsB(junk)).toBeNull();
        }
    });
});

describe('enforcement is duplicated, so it is checked', () => {
    test('every pillar agrees with CONTRACT_ENFORCEMENT', () => {
        // ROLE_REQUIREMENTS cannot import pillarContracts.js — that module pulls in
        // the audit writer and the assurance grades, and this one is deliberately
        // light because the setup wizard and the agent runner import it. So the
        // duplication is prevented here rather than by an import.
        for (const role of PILLARS) {
            expect(ROLE_REQUIREMENTS[role].enforcement).toBe(CONTRACT_ENFORCEMENT[role]);
        }
    });

    test('the two tables describe the same set of pillars', () => {
        // A pillar added to one and not the other is the drift this file exists for,
        // and comparing values alone would not catch it.
        expect(PILLARS.slice().sort()).toEqual(Object.keys(CONTRACT_ENFORCEMENT).sort());
    });
});

describe('the SOTA prompt is generated from the table, not written beside it', () => {
    test('every pillar is described', () => {
        const block = describePillarsForPrompt();
        for (const role of PILLARS) expect(block).toContain(`"${role}"`);
    });

    test('it carries the constraints the hand-written version never mentioned', () => {
        const block = describePillarsForPrompt();

        // The one that mattered: CAIRN's ceiling was enforced in two functions and
        // the cloud model was never told, so it recommended models that would be
        // withheld or refused downstream.
        expect(block).toMatch(/4B parameters or smaller/);
        // ATLAS's hard requirement — the old prompt hinted at it with an
        // "e.g. nomic-embed-text", which names a model rather than a property.
        expect(block).toMatch(/"atlas".*MUST publish the embedding capability/);
        // The tools requirement, which appeared nowhere in the old prompt.
        expect(block).toMatch(/"path".*MUST publish the tools capability/);
        // And the consequence of a BLOCKING pillar, stated as a consequence rather
        // than as CAIRN's internal vocabulary.
        expect(block).toMatch(/STOPS the turn/);
        expect(block).not.toContain('BLOCKING');
    });

    test('an embedding exclusion is stated for every pillar that has one', () => {
        const block = describePillarsForPrompt();
        for (const role of PILLARS) {
            if (!ROLE_REQUIREMENTS[role].excludes.includes('embedding')) continue;
            const line = block.split('\n').find((l) => l.includes(`"${role}"`));
            expect(line).toContain('must NOT be embedding');
        }
    });

    test('a pillar with no structural constraint says so rather than trailing empty', () => {
        // BEACON is the case. An empty parenthesis would read as a truncated
        // instruction, and a model given a truncated instruction fills the gap.
        const line = describePillarsForPrompt()
            .split('\n')
            .find((l) => l.includes('"beacon"'));
        expect(line).not.toMatch(/\(\s*\)/);
        expect(line.length).toBeGreaterThan(40);
    });

    test('the harness prompt calls the generator instead of listing pillars itself', async () => {
        // Structural, and stated as such: the defect was hand-written prose sitting
        // beside the real table, which no behavioural test of the generator can see.
        const fsp = await import('fs/promises');
        const src = await fsp.readFile(new URL('../src/fleet/harness.js', import.meta.url), 'utf8');
        expect(src).toContain('describePillarsForPrompt()');
        // The retired labels must not come back alongside it.
        expect(src).not.toContain('Enterprise Security & Tool Gatekeeper');
        expect(src).not.toContain('Workflow Intelligence & Task Router');
    });
});

describe('the table stays well-formed', () => {
    test('every pillar declares every field, so none is silently undefined', () => {
        // `spec.maxParamsB` is read as a truthiness check in three places. A pillar
        // missing the key behaves identically to one declaring null — which is
        // correct, and is exactly why an omission would never be noticed.
        for (const role of PILLARS) {
            const spec = ROLE_REQUIREMENTS[role];
            expect(Array.isArray(spec.requires)).toBe(true);
            expect(Array.isArray(spec.excludes)).toBe(true);
            expect(Array.isArray(spec.prefers)).toBe(true);
            expect(spec).toHaveProperty('capability');
            expect(spec).toHaveProperty('maxParamsB');
            expect(spec).toHaveProperty('enforcement');
            expect(typeof spec.note).toBe('string');
            expect(spec.note.length).toBeGreaterThan(0);
        }
    });

    test('a declared ceiling is a positive number or null, never a string', () => {
        for (const role of PILLARS) {
            const cap = ROLE_REQUIREMENTS[role].maxParamsB;
            if (cap === null) continue;
            expect(typeof cap).toBe('number');
            expect(cap).toBeGreaterThan(0);
        }
    });
});
