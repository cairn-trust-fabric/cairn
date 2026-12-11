/**
 * tests/starter_prompts.test.js
 * ------------------------------
 * The starter chips are chosen from live context as of 2.2.3. This suite exists
 * because making them dynamic put a new way to reproduce §25 into the product.
 *
 * §25, in one line: "What can you do?" was the first starter suggestion from the
 * day the greeting was written, it had no handler, and clicking it returned "I am
 * CAIRN Trust Fabric, and I am a large language model." An invited phrase reached
 * a model, and the model answered as itself.
 *
 * A static list can be checked once, at import, against the command table. A
 * GENERATED list cannot — which is the whole hazard of this change. The answer is
 * structural: any phrase declared `scripted` must be a fixed string, so it is
 * checkable at import; anything assembled from context may not claim to be
 * scripted. Both halves are asserted here, and the second is the one that would
 * otherwise be a convention nobody enforces.
 */

import {
    assertScriptedCatalogue,
    selectStarters,
    classifyFleet,
    catalogueIds,
    MAX_STARTERS,
} from '../src/onboarding/starterPrompts.js';
import { matchScriptedCommand } from '../src/orchestrator/scriptedCommands.js';

const EMPTY_CTX = {
    connectors: [],
    scripts: [],
    unfinished: 0,
    cloudKeyPresent: false,
    fleetClass: 'local-capable',
};

describe('An offered phrase cannot reach a model by accident', () => {
    test('the live catalogue passes its own assertion', () => {
        // Called, not read. The equivalent assertion in firstRunGuide.js was
        // written as a loop at module scope precisely so that importing the
        // module runs it; this proves the moved version still fires.
        expect(() => assertScriptedCatalogue()).not.toThrow();
    });

    test('every scripted phrase resolves to the handler that shares its id', () => {
        // Existence is not enough. `/privacy` quietly matching `/status` would
        // satisfy a weaker check and put the wrong panel in front of someone who
        // clicked a chip about what leaves their machine.
        for (const ctx of [
            { ...EMPTY_CTX, fleetClass: 'minimal' },
            { ...EMPTY_CTX, fleetClass: 'local-capable' },
            { ...EMPTY_CTX, fleetClass: 'unknown' },
        ]) {
            for (const s of selectStarters(ctx, {})) {
                if (!s.scripted) continue;
                const hit = matchScriptedCommand(s.text);
                expect(hit).not.toBeNull();
                expect(hit.id).toBe(s.id);
            }
        }
    });

    test('a scripted phrase that no longer matches is a startup failure', () => {
        expect(() =>
            assertScriptedCatalogue([
                { id: 'capabilities', group: 'self', text: 'wibble', scripted: true, eligible: () => true },
            ]),
        ).toThrow(/no handler|resolves to/i);
    });

    test('a scripted phrase resolving to a DIFFERENT handler is refused', () => {
        expect(() =>
            assertScriptedCatalogue([
                { id: 'privacy', group: 'self', text: '/status', scripted: true, eligible: () => true },
            ]),
        ).toThrow(/"status"/);
    });

    test('a GENERATED phrase may not declare itself scripted', () => {
        // The structural half, and the one that matters most. A phrase assembled
        // at request time was never checked against the command table, so it may
        // not wear the label that says it was. Without this rule, adding
        // `scripted: true` to a `build()` candidate would pass every other test
        // in this file and restore §25 exactly.
        expect(() =>
            assertScriptedCatalogue([
                {
                    id: 'capabilities',
                    group: 'self',
                    build: () => 'What can you do?',
                    scripted: true,
                    eligible: () => true,
                },
            ]),
        ).toThrow(/generated|fixed string/i);
    });
});

describe('The strip is chosen from what this install can do', () => {
    test('a connector that is not connected suggests nothing', () => {
        // The connectors file records the last health verdict, and most entries
        // in a real vault are UNCONFIGURED or ERROR. Suggesting "search my
        // workspace" against one of those is an invitation kept by inference,
        // which is §6.
        const offered = selectStarters(
            { ...EMPTY_CTX, connectors: [{ type: 'GITHUB', connected: false }] },
            {},
        );
        expect(offered.map((s) => s.id)).not.toContain('connector-github');
    });

    test('a connected connector reaches the strip', () => {
        const offered = selectStarters(
            { ...EMPTY_CTX, connectors: [{ type: 'GITHUB', connected: true }] },
            {},
        );
        expect(offered.map((s) => s.id)).toContain('connector-github');
    });

    test('a returning operator with everything used still gets suggestions', () => {
        // The defect that motivated this: after the third chip was used the strip
        // was empty and stayed empty for the life of the install.
        const offered = selectStarters(
            { ...EMPTY_CTX, scripts: ['backup.ps1'] },
            { used: { capabilities: 1, downloads: 1, 'backup-script': 1 } },
        );
        expect(offered.length).toBeGreaterThan(0);
    });

    test('a suggestion naming a saved script names one that exists', () => {
        const offered = selectStarters({ ...EMPTY_CTX, scripts: ['fib.py'] }, { used: { capabilities: 1 } });
        const s = offered.find((x) => x.id === 'script-explain');
        expect(s.text).toContain('fib.py');

        // And with no scripts, the suggestion withdraws rather than naming a
        // placeholder. "[script name]" in a finished sentence is a fabrication
        // with the blank left in — §2's rule on placeholders.
        expect(selectStarters(EMPTY_CTX, {}).map((x) => x.id)).not.toContain('script-explain');
    });

    test('the strip is never entirely phrases answered without a model', () => {
        // A 1B offline fleet ranked the deterministic commands up, which is
        // right, and produced "What can you do? / /privacy / /status" — three
        // chips demonstrating only that the product can describe itself, on the
        // install where the operator most needs to see it do something.
        const offered = selectStarters({ ...EMPTY_CTX, fleetClass: 'minimal' }, {});
        expect(offered.length).toBe(MAX_STARTERS);
        expect(offered.filter((s) => s.scripted).length).toBeLessThan(offered.length);
    });

    test('nothing is withheld from a weak fleet, only reordered', () => {
        // §23 refused the recommendation that offers be HIDDEN on low-parameter
        // offline fleets, on §17's rule about withholding controls. This module
        // ranks; it does not remove. Every candidate available to a capable fleet
        // is still reachable on a minimal one, given enough slots.
        const capable = selectStarters({ ...EMPTY_CTX, fleetClass: 'local-capable' }, { limit: 99 });
        const minimal = selectStarters({ ...EMPTY_CTX, fleetClass: 'minimal' }, { limit: 99 });
        expect(minimal.map((s) => s.id).sort()).toEqual(capable.map((s) => s.id).sort());
    });

    test('every suggestion carries the basis it was chosen on', () => {
        for (const s of selectStarters({ ...EMPTY_CTX, scripts: ['a.ps1'] }, {})) {
            expect(s.basis).toBeTruthy();
        }
    });
});

describe('The follow-up names the script the operator was last working on', () => {
    // ── FOUND BY RUNNING IT, NOT BY A TEST ──────────────────────────────────
    // The first version sorted the vault's scripts alphabetically under a
    // comment that said "newest first", and offered "Explain what Node.js does
    // and when I would run it". `Node.js` is a real saved script in the author's
    // vault, badly named by a past save, and it won on the letter N. The chip
    // reads as a question about the Node.js runtime.
    //
    // Two defects, and the ordering is the lesser one: the comment asserted a
    // property the code did not have, which is §25's `.input-area` defect
    // committed in the session that quoted it.
    let VAULT;
    beforeAll(async () => {
        const fsp = await import('fs/promises');
        const path = await import('path');
        const cfg = await import('../config/index.js');
        VAULT = cfg.VAULT_DIR;

        const dir = path.join(VAULT, 'scripts');
        await fsp.mkdir(dir, { recursive: true });

        // Written oldest-last so alphabetical and chronological disagree. `Aaa`
        // sorts first and is the oldest; `zzz` sorts last and is the newest.
        await fsp.writeFile(path.join(dir, 'Aaa_oldest.ps1'), '# old', 'utf8');
        await fsp.writeFile(path.join(dir, 'zzz_newest.ps1'), '# new', 'utf8');
        const old = new Date(Date.now() - 86_400_000);
        await fsp.utimes(path.join(dir, 'Aaa_oldest.ps1'), old, old);

        // Not a script, and not named like one either. It must not become a chip.
        await fsp.writeFile(path.join(dir, 'meta.json'), '{}', 'utf8');
        await fsp.writeFile(path.join(dir, 'notes.txt'), 'hello', 'utf8');
    });

    test('the newest script is the one named, not the first alphabetically', async () => {
        const { gatherStarterContext } = await import('../src/onboarding/starterPrompts.js');
        const ctx = await gatherStarterContext();
        expect(ctx.scripts[0]).toBe('zzz_newest.ps1');

        const offered = selectStarters(ctx, { used: { capabilities: 1 }, limit: 99 });
        const s = offered.find((x) => x.id === 'script-explain');
        expect(s.text).toContain('zzz_newest.ps1');
    });

    test('the vault metadata and non-script files are never suggested', async () => {
        const { gatherStarterContext } = await import('../src/onboarding/starterPrompts.js');
        const ctx = await gatherStarterContext();
        expect(ctx.scripts).not.toContain('meta.json');
        expect(ctx.scripts).not.toContain('notes.txt');
    });
});

describe('Fleet capability is derived, never assumed', () => {
    test('a cloud key means the fleet is not the constraint', () => {
        expect(classifyFleet({ cloudKeyPresent: true, models: ['llama3.2:1b'] })).toBe('cloud-assisted');
    });

    test('no fleet config is unknown, not minimal', () => {
        // Guessing "minimal" from an unread file would change the ranking on the
        // strength of a file nobody could open.
        expect(classifyFleet({ cloudKeyPresent: false, models: [] })).toBe('unknown');
        expect(classifyFleet({ cloudKeyPresent: false, models: ['some-model:latest'] })).toBe('unknown');
    });

    test('the boundary is the largest model, not the smallest', () => {
        // Every fleet pins llama3.2:1b as a baseline, so reading the smallest
        // would classify every install on this planet as minimal.
        expect(classifyFleet({ models: ['llama3.2:1b', 'qwen2.5-coder:14b'] })).toBe('local-capable');
        expect(classifyFleet({ models: ['llama3.2:1b', 'llama3.2:3b'] })).toBe('minimal');
    });
});

describe('A generated id is still an id the server knows', () => {
    test('every id the catalogue can emit is known at import', () => {
        // `markStarterUsed` refuses an id it does not recognise, which is what
        // surfaces a client sending something the server never offered. A
        // generated id has to be inside that set or clicking a chip would retire
        // nothing and the suggestion would return on the next render.
        const known = catalogueIds();
        const contexts = [
            EMPTY_CTX,
            { ...EMPTY_CTX, fleetClass: 'minimal' },
            { ...EMPTY_CTX, scripts: ['x.ps1'], unfinished: 2 },
            {
                ...EMPTY_CTX,
                connectors: [
                    { type: 'GITHUB', connected: true },
                    { type: 'JIRA', connected: true },
                    { type: 'LOCAL_WORKSPACE', connected: true },
                ],
            },
        ];
        for (const ctx of contexts) {
            for (const s of selectStarters(ctx, { limit: 99 })) {
                expect(known).toContain(s.id);
            }
        }
    });
});
