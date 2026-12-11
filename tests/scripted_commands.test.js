/**
 * tests/scripted_commands.test.js
 * --------------------------------
 * Acceptance suite for: CAIRN must not tell the operator to say something it will
 * not answer.
 *
 * THE INCIDENT. The returning-session greeting ended with `Say "status" any time
 * for the full picture.` The operator said "status" and got:
 *
 *     I cannot provide information or guidance on illegal or harmful activities,
 *     including storing personal data without proper authorization.
 *
 * No exception, no failed tool, nothing in the logs. The word went to the routing
 * model like any other message and a small local model, handed one bare noun with
 * no surrounding context, produced a safety refusal instead of a routing
 * decision. The product had made a promise and then delegated keeping it to
 * inference.
 *
 * WHAT THESE TESTS PIN DOWN, in order of importance:
 *
 *  1. STRUCTURAL — every phrase any operator-facing surface tells the user to say
 *     has a deterministic handler. This is the test that would have caught the
 *     original bug, and it catches the next one too, because it scans the source
 *     for invitations rather than checking a list someone remembered to update.
 *  2. The matcher fires on the phrases as printed.
 *  3. The matcher does NOT fire on ordinary sentences that merely contain the
 *     word. Hijacking "what is the status of the download" would be a worse bug
 *     than the one being fixed, and a suite that only tested positives would ship
 *     it happily.
 *
 * Runs fully offline. No model, no tools, no filesystem beyond reading source.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    SCRIPTED_COMMANDS,
    SLASH_COMMANDS,
    matchScriptedCommand,
    matchSlashCommand,
    isSlashAttempt,
    unknownSlashResponse,
    helpText,
    invitation,
} from '../src/orchestrator/scriptedCommands.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..', 'src');
const REPO_ROOT = () => path.resolve(__dirname, '..');

async function* walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walk(full);
        else if (entry.name.endsWith('.js')) yield full;
    }
}

describe('every invitation has a handler', () => {
    test('no operator-facing surface invites a phrase written inline', async () => {
        // Scans for the literal pattern `Say "..."` / `say "..."` with a quoted
        // phrase, which is how every invitation in this codebase is worded. An
        // inline literal here is the defect: it means the phrase was authored
        // somewhere that has no idea whether anything answers it.
        //
        // Matching on source text rather than on a maintained list is deliberate.
        // A list would have to be updated by the same person who just introduced
        // the problem, which is precisely when it will not be.
        const offenders = [];
        const INVITE = /\b[Ss]ay ["'`]([^"'`\n]{2,40})["'`]/g;

        for await (const file of walk(SRC)) {
            // The table itself quotes phrases in its own documentation, and this
            // suite quotes them too.
            if (file.includes('scriptedCommands.js')) continue;
            const text = await fs.readFile(file, 'utf8');

            for (const m of text.matchAll(INVITE)) {
                const phrase = m[1];
                // Interpolated from the table — the correct form.
                if (phrase.startsWith('${')) continue;

                const lineStart = text.lastIndexOf('\n', m.index) + 1;
                const line = text.slice(lineStart, text.indexOf('\n', m.index));
                const before = text.slice(Math.max(0, m.index - 20), m.index);

                // Not every `say "..."` in the source is an invitation, and the two
                // kinds must be told apart or this test becomes noise that gets
                // switched off:
                //
                //  - Comments and JSDoc quote phrases while explaining them. Nothing
                //    in a comment is ever printed to the operator.
                //  - Prompt text instructs the MODEL, and is frequently a
                //    prohibition: `do not say "Based on the results"`. Treating a
                //    ban on a phrase as a promise to answer it is backwards.
                //
                // Only second-person imperatives aimed at the operator are promises.
                if (/^\s*(\*|\/\/)/.test(line)) continue;
                if (/(do not|don't|never|already|must not)\s*$/i.test(before)) continue;

                // A literal phrase is only acceptable if something actually answers it.
                if (!matchScriptedCommand(phrase)) {
                    offenders.push(`${path.relative(SRC, file)}: Say "${phrase}"`);
                }
            }
        }

        expect(offenders).toEqual([]);
    });

    test('invitation() refuses to print a phrase with no handler', () => {
        // Throwing beats returning a placeholder. A greeting that fails at startup
        // is fixed immediately; a greeting that prints an unanswerable phrase is
        // discovered by an operator trusting it.
        expect(() => invitation('no_such_command')).toThrow(/no command with id/i);
        expect(invitation('status')).toBe('status');
    });
});

describe('the phrases CAIRN prints are the phrases it matches', () => {
    // Only entries that HAVE an invited phrase. Slash-only commands were added
    // on 2026-08-16 and are covered by their own block below — CAIRN never
    // prints them in prose, so there is no invitation for them to break.
    test.each(SCRIPTED_COMMANDS.filter((c) => c.say).map((c) => [c.id, c.say]))(
        'the invited phrase for %s ("%s") resolves',
        (id, say) => {
            const matched = matchScriptedCommand(say);
            expect(matched).not.toBeNull();
            expect(matched.id).toBe(id);
        },
    );

    test.each([
        ['status', 'status'],
        ['Status', 'status'],
        ['  status  ', 'status'],
        ['status.', 'status'],
        ['cairn status', 'status'],
        ['run the assessment', 'assessment'],
        ['Run assessment', 'assessment'],
        ['start the fleet assessment', 'assessment'],
        ['is anything wrong', 'housekeeping'],
    ])('%s resolves to %s', (input, expectedId) => {
        expect(matchScriptedCommand(input)?.id).toBe(expectedId);
    });

    test('every scripted command names a tool OR a client action, never both', () => {
        // Client commands (/help, /new, /clear, /audit, /trust) were added on
        // 2026-08-16 and answer in the browser with no tool and no model. The
        // exclusivity is the part worth pinning: an entry declaring both would
        // take the tool path and silently never perform its client action.
        for (const cmd of SCRIPTED_COMMANDS) {
            const hasTool = typeof cmd.tool === 'string' && cmd.tool.length > 0;
            const hasClient = typeof cmd.client === 'string' && cmd.client.length > 0;
            expect({ id: cmd.id, exactlyOne: hasTool !== hasClient }).toEqual({
                id: cmd.id,
                exactlyOne: true,
            });
        }
    });

    test('the deterministic path runs its tool through the governance gate', async () => {
        // `_handleScriptedCommand` called `executeTool` imported straight from
        // tools/executor.js — a second execution path around the single
        // choke point, on the one route that deliberately runs without a routing
        // model. ADR-0001 and handover §3: one gate, default-deny, no second path.
        //
        // Asserted against the whole file with comments stripped, because the
        // comment recording this defect names the old call.
        const src = await fs.readFile(path.join(REPO_ROOT(), 'src/orchestrator/index.js'), 'utf8');
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

        // No bare executeTool call anywhere in the orchestrator.
        expect(code).not.toMatch(/[^.\w]executeTool\(/);
        // And the raw executor is not imported, so the bypass is not within reach
        // of the next edit. consumeLastSaveVerification reads state; it executes
        // nothing, so it stays.
        expect(code).not.toMatch(
            /import \{[^}]*\bexecuteTool\b[^}]*\} from '\.\.\/\.\.\/tools\/executor\.js'/,
        );
    });

    test('both scripted tools are auto-approved, so the gate adds no prompt', async () => {
        // Routing through the gate is only correct if it does not start
        // interrupting a phrase CAIRN itself invited the operator to say. If a
        // future scripted command names a tool outside these two sets, that is a
        // deliberate decision to make, not something to discover in the field.
        const src = await fs.readFile(path.join(REPO_ROOT(), 'tools/executor.js'), 'utf8');
        const setOf = (name) => {
            const start = src.indexOf(`const ${name} = new Set([`);
            return src.slice(start, src.indexOf(']);', start));
        };
        const autoApproved = setOf('READ_ONLY_TOOLS') + setOf('LOW_RISK_AUTO_TOOLS');
        // Tool-backed commands only. A client command never reaches the gate
        // because it never reaches a tool.
        for (const cmd of SCRIPTED_COMMANDS.filter((c) => c.tool)) {
            expect({ tool: cmd.tool, autoApproved: autoApproved.includes(`'${cmd.tool}'`) }).toEqual({
                tool: cmd.tool,
                autoApproved: true,
            });
        }
    });
});

describe('ordinary input is not hijacked', () => {
    // The inverse guarantee. A matcher greedy enough to catch every phrasing of
    // "status" would swallow real questions and answer them with a config dump,
    // which is a worse failure: the operator asked something specific and got
    // something unrelated, with no indication that their question was discarded.
    test.each([
        'what is the status of the download',
        'check the status of my scheduled tasks and tell me if any failed',
        'run the assessment script I saved yesterday against the new data',
        'is anything wrong with the monitor script I asked you to write',
        'status of the build?',
        'give me a status report on the vault',
    ])('"%s" is routed normally', (input) => {
        expect(matchScriptedCommand(input)).toBeNull();
    });

    test('empty and non-string input is safe', () => {
        expect(matchScriptedCommand('')).toBeNull();
        expect(matchScriptedCommand('   ')).toBeNull();
        expect(matchScriptedCommand(null)).toBeNull();
        expect(matchScriptedCommand(undefined)).toBeNull();
        expect(matchScriptedCommand({})).toBeNull();
    });
});

/**
 * ─── SLASH COMMANDS (added 2026-08-16) ──────────────────────────────────────
 *
 * The `/` form is a stronger version of the same guarantee, not a relaxation of
 * it. These tests pin the two properties that matter:
 *
 *   1. Every command offered in the menu has a handler. The menu is generated
 *      from the table, so this is true by construction — and asserted anyway,
 *      because "by construction" is what was believed about the invitation and
 *      the routing rule before they drifted apart.
 *   2. An unrecognised `/foo` is REFUSED. Falling through would hand a small
 *      local model a bare token with no context, which is exactly the input that
 *      produced the safety refusal this whole file exists because of.
 */
describe('slash commands', () => {
    test('every command in the menu resolves to itself', () => {
        for (const cmd of SLASH_COMMANDS) {
            const matched = matchScriptedCommand(cmd.slash);
            expect(matched).not.toBeNull();
            expect(matched.id).toBe(cmd.id);
        }
    });

    test('every command has either a tool or a client action, never neither', () => {
        // A command with no handler would appear in the menu, be selectable, and
        // do nothing — the failure mode this module was written to remove.
        for (const cmd of SLASH_COMMANDS) {
            expect(Boolean(cmd.tool) || Boolean(cmd.client)).toBe(true);
            expect(typeof cmd.summary).toBe('string');
            expect(cmd.summary.length).toBeGreaterThan(0);
        }
    });

    test('matching is case-insensitive and tolerates surrounding space', () => {
        expect(matchScriptedCommand('/STATUS').id).toBe('status');
        expect(matchScriptedCommand('  /privacy  ').id).toBe('privacy');
    });

    test('an unknown command is an attempt, so it can be refused', () => {
        // `isSlashAttempt` is true for anything slash-prefixed INCLUDING typos.
        // That is the point: the caller must be able to tell a mistyped command
        // from ordinary prose.
        expect(isSlashAttempt('/statuss')).toBe(true);
        expect(matchSlashCommand('/statuss')).toBeNull();
        expect(matchScriptedCommand('/statuss')).toBeNull();
    });

    test('the refusal names a near match when there is one', () => {
        const r = unknownSlashResponse('/statuss');
        expect(r).toMatch(/not a command/i);
        expect(r).toMatch(/\/status/);
        expect(r).toMatch(/\/help/);
    });

    test('ordinary prose is not a slash attempt', () => {
        // A message containing a slash must still route normally, or asking
        // about a file path would be refused as a bad command.
        expect(isSlashAttempt('what is in C:/Users/alex?')).toBe(false);
        expect(isSlashAttempt('read the file src/index.js')).toBe(false);
        expect(isSlashAttempt('and/or')).toBe(false);
    });

    test('a command with trailing arguments is not silently accepted', () => {
        // Arguments are not supported. Matching `/models qwen` and ignoring the
        // filter would give an unfiltered list with no sign the filter was
        // dropped — a wrong answer that looks right.
        expect(matchSlashCommand('/models qwen')).toBeNull();
        expect(isSlashAttempt('/models qwen')).toBe(true);
    });

    test('help lists every command and nothing else', () => {
        const text = helpText();
        for (const cmd of SLASH_COMMANDS) {
            expect(text).toContain(cmd.slash);
            expect(text).toContain(cmd.summary);
        }
        // Every `/word` printed must be a real command — a help text that lists
        // something unhandled is the original defect in a new place.
        for (const m of text.matchAll(/\/[a-z-]+/g)) {
            expect(SLASH_COMMANDS.some((c) => c.slash === m[0])).toBe(true);
        }
    });

    test('the long-message guard does not apply to slash commands', () => {
        // Natural phrases are capped at 40 characters so they cannot hijack a
        // sentence. A slash command cannot be hijacked, so the cap must not
        // apply — but nor may a long line be treated as one.
        expect(matchScriptedCommand('/status')).not.toBeNull();
        expect(matchScriptedCommand('/status and then tell me about the weather please')).toBeNull();
    });
});
