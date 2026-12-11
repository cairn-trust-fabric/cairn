/**
 * tests/routing_prompt.test.js
 * -----------------------------
 * Structural guard for the orchestrator routing prompt.
 *
 * WHY A TEST RATHER THAN CARE
 * The rule list is edited whenever a capability is added, usually by appending one
 * line under time pressure. That is how it reached twenty rules containing two
 * rule 12s and three rule 13s, four separate statements of the same search mandate,
 * and a cross-reference to "rule 13" that pointed at three different rules at once.
 *
 * None of that produced an error. A prompt cannot fail to compile, so drift in it is
 * invisible until the model starts behaving oddly — and by then the cause looks like
 * model flakiness rather than a numbering collision. Every check below is something
 * a person would have to notice by reading carefully, which is exactly the kind of
 * vigilance that does not survive a busy week.
 *
 * WHAT IS DELIBERATELY NOT TESTED
 * Whether the rules are GOOD. This is a structural guard: unique numbering,
 * resolvable references, mandates still present, no unbounded growth. Judging
 * whether a rule earns its place is a human decision and should stay one.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/orchestrator/index.js'), 'utf8');

/**
 * Reconstruct CONDUCT_RULES from source so the block can be checked as the model
 * will actually receive it. Testing the raw template would miss the interpolated
 * rules entirely, and those are the safety ones.
 */
function conductRules() {
    const m = SRC.match(/function CONDUCT_RULES\(from = 1\) \{[\s\S]*?\n\}/);
    expect(m).not.toBeNull();
    // eslint-disable-next-line no-new-func
    return new Function('return (' + m[0].replace('function CONDUCT_RULES', 'function') + ')')();
}

/** The rule block as rendered, with interpolated conduct rules expanded. */
function ruleBlock() {
    const start = SRC.indexOf('## Routing Rules:');
    const end = SRC.indexOf('## Output Schema:');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = conductRules();
    return SRC.slice(start, end).replace(/\$\{CONDUCT_RULES\((\d+)\)\}/g, (_, n) => fn(Number(n)));
}

/** The local answering model's rule block, likewise rendered. */
function localRuleBlock() {
    const start = SRC.indexOf('CRITICAL BEHAVIOR RULES:');
    expect(start).toBeGreaterThan(-1);
    const fn = conductRules();
    return SRC.slice(start, start + 2500).replace(/\$\{CONDUCT_RULES\((\d+)\)\}/g, (_, n) => fn(Number(n)));
}

/** Top-level numbered rules only: "N. TEXT" at the start of a line. */
function numberedRules() {
    return [...ruleBlock().matchAll(/^(\d+)\.\s+(.+)$/gm)].map((m) => ({
        n: Number(m[1]),
        text: m[2],
    }));
}

describe('routing prompt structure', () => {
    test('rule numbers are unique', () => {
        const rules = numberedRules();
        const seen = new Map();
        const duplicates = [];
        for (const r of rules) {
            if (seen.has(r.n)) duplicates.push({ n: r.n, first: seen.get(r.n), second: r.text });
            else seen.set(r.n, r.text);
        }
        // A duplicate number is not cosmetic: it makes any cross-reference to that
        // number ambiguous, and it hides a rule from anyone scanning the list.
        expect(duplicates).toEqual([]);
    });

    test('rule numbers are sequential from 1 with no gaps', () => {
        const nums = numberedRules().map((r) => r.n);
        expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => i + 1));
    });

    test('no rule cross-references another by NUMBER', () => {
        // Numbered references break silently the moment a rule is inserted above
        // them. Named references either resolve or are obviously wrong.
        const offenders = numberedRules().filter((r) => /\brules?\s+\d+/i.test(r.text));
        expect(offenders.map((r) => `${r.n}: ${r.text.slice(0, 80)}`)).toEqual([]);
    });

    test('every named cross-reference resolves to a real rule name', () => {
        const block = ruleBlock();
        // Rule names are the SHOUTED phrase before the first colon.
        const names = new Set(
            [...block.matchAll(/^\d+\.\s+([A-Z][A-Z —,'-]{3,}?)(?::| —)/gm)].map((m) => m[1].trim()),
        );
        expect(names.size).toBeGreaterThan(5);

        // "see X" / "see the X rule" references used in the prose.
        const refs = [...block.matchAll(/see (?:the )?([A-Z][A-Z ]{3,}?)(?: rule)?[.),]/g)].map((m) =>
            m[1].trim(),
        );
        const unresolved = refs.filter((r) => ![...names].some((n) => n.startsWith(r) || r.startsWith(n)));
        expect(unresolved).toEqual([]);
    });
});

describe('routing prompt mandates survive edits', () => {
    // Each entry is a behaviour that was deliberately encoded and must not be lost
    // in a future consolidation. The consolidation that produced this list merged
    // 22 overlapping statements into 18 rules; this is what stops the next one
    // dropping something on the way.
    const MANDATES = [
        ['freshness / no answering live facts from memory', /NEVER answer these from model knowledge/i],
        ['date anchoring on "latest" queries', /latest.*newest.*most recent|append the current period/i],
        ['browser MCP explicitly permitted', /Playwright Browser MCP/i],
        ['reuse vault scripts before generating', /REUSE BEFORE CREATING/],
        ['save_script vs run_saved_script distinction', /CREATE VERSUS RUN/],
        ['recurring work needs schedule_task or daemon', /RECURRING WORK NEEDS A SCHEDULE/],
        // Added after a monitoring run was reported to the operator as a results
        // table containing "[CPU usage value]". The script had been started with
        // run_daemon_script, whose return value is a status and never carried any
        // output, so the model filled the gap. These three mandates are what stop
        // that: use the right starter, never narrate an unobserved run, and offer
        // persistence rather than assuming or omitting it.
        ['sampler vs daemon distinction', /SAMPLER/],
        ['never narrate unobserved runs', /NEVER REPORT RESULTS YOU HAVE NOT RECEIVED/],
        ['no placeholders in reports', /\[CPU usage value\]/],
        ['persistence is offered, not assumed', /OFFER PERSISTENCE, DO NOT ASSUME IT/],
        ['memory stores capability not output', /NEVER store the OUTPUT of an execution/],
        ['self-administration routes to cairn_status', /cairn_status/],
        ['licence activation routes to activate_licence', /activate_licence/],
        // Matched on the BEHAVIOUR, not the exact object of the sentence.
        //
        // The original pattern was `…or reformat a key`. When licence-by-file was
        // added the rule became `…or reformat a licence or a path`, and this test
        // failed even though the mandate was intact and had in fact been broadened.
        // A guard that breaks on rewording trains people to edit the assertion
        // rather than read it, which is how a genuinely dropped mandate eventually
        // gets waved through.
        ['never invent a licence or a path', /Never invent, guess, complete or reformat/],
        ['fleet assessment routes to run_fleet_assessment', /run_fleet_assessment/],
        ['local admin is legitimate but still gated', /still passes the standard approval gate/],
        ['secrets never typed into chat', /NEVER ask the user to type a password/],
        ['act rather than instruct', /DO IT, DO NOT DESCRIBE IT/],
        ['single JSON object only', /JSON ONLY/],
        ['no emojis', /NO EMOJIS/],
        ['clarify when critically vague', /needs_clarification/],
        ['delegate compound requests', /spawn_agents/],
    ];

    test.each(MANDATES)('mandate retained: %s', (_label, pattern) => {
        expect(ruleBlock()).toMatch(pattern);
    });
});

describe('routing prompt stays maintainable', () => {
    test('the rule list has not grown unbounded', () => {
        // Not an arbitrary limit. Past roughly this length the model starts dropping
        // rules from the middle, and the ones it drops are silent mandates like
        // FRESHNESS rather than anything that produces a visible error. If this
        // fails, consolidate or move detail into the tool description — do not
        // simply raise the number.
        expect(numberedRules().length).toBeLessThanOrEqual(24);
    });

    test('the search mandate is stated exactly once', () => {
        // It was previously stated four times: in the anti-hallucination preamble,
        // in rule 1, in rule 7, and again in the date-anchoring rule. Repetition
        // reads as emphasis but competes for attention with everything else, and
        // makes the true rule harder to find when it needs changing.
        const block = ruleBlock();
        const statements = [...block.matchAll(/MUST route to "search_web"/g)];
        expect(statements.length).toBe(1);
    });

    test('conduct rules exist in exactly one place', () => {
        // The router prompt and the local answering prompt both need these, and both
        // previously carried their own copy in wording that had already diverged.
        // Two copies of a safety rule is one copy that will silently fall behind.
        // They are now generated by CONDUCT_RULES() and interpolated into each.
        const literalCopies = [...SRC.matchAll(/NEVER ask the user to type a password/g)];
        expect(literalCopies.length).toBe(1);

        const callSites = [...SRC.matchAll(/\$\{CONDUCT_RULES\(\d+\)\}/g)];
        expect(callSites.length).toBeGreaterThanOrEqual(2);
    });

    test('the local answering prompt carries the same conduct rules, numbered cleanly', () => {
        const block = localRuleBlock();
        for (const pattern of [
            /still passes the standard approval gate/,
            /NEVER ask the user to type a password/,
            /DO IT, DO NOT DESCRIBE IT/,
        ]) {
            expect(block).toMatch(pattern);
        }
        const nums = [...block.matchAll(/^(\d+)\.\s+/gm)].map((m) => Number(m[1]));
        expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => i + 1));
    });

    test('no rule is a near-duplicate of another', () => {
        // Catches the append-instead-of-merge habit that caused the original drift.
        const rules = numberedRules();
        const sig = (t) =>
            new Set(
                t
                    .toLowerCase()
                    .replace(/[^a-z_ ]/g, ' ')
                    .split(/\s+/)
                    .filter((w) => w.length > 4),
            );
        const overlaps = [];
        for (let i = 0; i < rules.length; i++) {
            for (let j = i + 1; j < rules.length; j++) {
                const a = sig(rules[i].text);
                const b = sig(rules[j].text);
                if (a.size < 5 || b.size < 5) continue;
                const shared = [...a].filter((w) => b.has(w)).length;
                const ratio = shared / Math.min(a.size, b.size);
                if (ratio > 0.6)
                    overlaps.push(`${rules[i].n} and ${rules[j].n} overlap ${Math.round(ratio * 100)}%`);
            }
        }
        expect(overlaps).toEqual([]);
    });
});
