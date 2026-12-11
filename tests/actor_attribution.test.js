/**
 * tests/actor_attribution.test.js
 * -------------------------------
 * ONE PRINCIPAL, ONE NAME — and a column that says what it is naming.
 *
 * ── THE DEFECT THIS SUITE EXISTS FOR ────────────────────────────────────────
 *
 * B2's T0 measured the `actor` column of this install's ledger before any seat
 * code was written (`docs/B2-SEATS-PLAN.md` §T0). It found **17 distinct values
 * on a single-operator desktop**, and among them one human under two identifiers:
 *
 *     1,455  S-1-5-21-…-1001    2026-08-05 → 2026-09-03
 *        46  alex              2026-08-19 → 2026-09-02
 *
 * Interleaved in time, both at 2.9.0 / `6c2caa4`, both on the identical decision
 * string `ALLOW cairn_status`. One shipped version, two names, because
 * `governanceGate.js` wrote `identity.sid || identity.username` and the SID came
 * from a `whoami` resolved through PATH — which is Git for Windows' Unix `whoami`
 * in some shells, and rejects `/user`.
 *
 * ── WHAT IS TESTED, AND IN WHICH DIRECTION ──────────────────────────────────
 *
 * The headline property is a NEGATIVE and is written as one: **no sequence of
 * environments may produce two actor values for one principal on one machine.**
 * A test that only proved the happy case would pass against the code that had the
 * defect — it produced the right answer whenever `whoami` happened to work, which
 * was most of the time, which is exactly why nobody noticed for a month.
 *
 * The rest is the refusals. The reader must not call a pillar a person, must not
 * call a run name a person, must not report an inference as a statement, and must
 * not overwrite a damaged anchor. Standing lesson 4's control cases are here too:
 * an anchor that returned one value for everybody would satisfy a naive stability
 * test perfectly, so two DIFFERENT principals are driven through it as well.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

const { anchorActor, readActorAnchor, ANCHOR_STATE } = await import('../src/trust/actorAnchor.js');
const {
    actorForIdentity,
    subjectForIdentity,
    subjectForPillar,
    describeActorSubject,
    summariseActorSubjects,
    ACTOR_SUBJECT,
    SUBJECT_BASIS,
} = await import('../src/trust/actorSubject.js');
const { whoamiCommand } = await import('../src/trust/governanceGate.js');
const { describeActor } = await import('../src/trust/actorEra.js');

const SID = 'S-1-5-21-1104959137-86476498-1122741104-1001';

/** A resolved identity as `resolveIdentity` builds one, with the SID present or not. */
const osIdentity = ({ username = 'alex', sid = null, sidLookup = 'resolved' } = {}) => ({
    id: sid || `usr-${username}`,
    username,
    sid,
    sidLookup,
    provenance: { id: sid ? 'os' : 'os', username: 'os', role: 'builtin' },
});

let dir;
let previousVaultDir;

beforeEach(() => {
    previousVaultDir = process.env.CAIRN_VAULT_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-anchor-'));
    process.env.CAIRN_VAULT_DIR = dir;
});

afterEach(() => {
    if (previousVaultDir === undefined) delete process.env.CAIRN_VAULT_DIR;
    else process.env.CAIRN_VAULT_DIR = previousVaultDir;
    fs.rmSync(dir, { recursive: true, force: true });
});

/** What the ledger would record for this identity, anchoring included. */
function ledgerActorFor(identity) {
    const anchored = anchorActor(identity, { platform: 'win32' });
    return actorForIdentity({ ...identity, ledgerActor: anchored.actor });
}

// ─────────────────────────────────────────────────────────────────────────────

describe('one principal cannot produce two actor values on one machine', () => {
    // INVARIANT: ADR-0021-5-actor-never-rewritten
    // The forward half of the same rule: the chain is never rewritten, so the
    // value written into it must not be able to change under the same person.

    test('a SID lookup that succeeds and then fails writes ONE name', () => {
        // The measured defect, reproduced as a sequence. Launch once from a shell
        // where `whoami /user` answers, once from a shell where it does not.
        const first = ledgerActorFor(osIdentity({ sid: SID }));
        const second = ledgerActorFor(osIdentity({ sid: null, sidLookup: 'failed: whoami not found' }));

        expect(first).toBe(SID);
        expect(second).toBe(first);
    });

    test('and in the other order, which is the case that would have been missed', () => {
        // A machine whose FIRST launch is degraded anchors to the username, and
        // must then keep it. Promoting to the SID later would be a correction —
        // and a correction is precisely the thing that puts one human into the
        // chain twice. The stronger identifier is not lost: it is kept as an
        // alias, and the record's own `payload.actorSubject.sid` carries it.
        const first = ledgerActorFor(osIdentity({ sid: null, sidLookup: 'failed: whoami not found' }));
        const second = ledgerActorFor(osIdentity({ sid: SID }));

        expect(first).toBe('alex');
        expect(second).toBe('alex');

        const entry = readActorAnchor().entries.find((e) => e.username === 'alex');
        expect(entry.actor).toBe('alex');
        expect(entry.aliases.map((a) => a.value)).toContain(SID);
    });

    test('across ten alternating launches the ledger sees exactly one value', () => {
        // Not a flourish. §102.2's rule: an intermittent defect cannot be
        // diagnosed — or defended against — by looking once. The environment that
        // produced this flipped back and forth for a month.
        //
        // The assertion is on the COUNT and not on which value won, and the first
        // draft of this test got that wrong: it demanded the SID, and the loop
        // starts on a degraded launch, so the machine legitimately anchors to
        // `alex`. Whichever is established first is the right answer — the
        // property being defended is that there is only ever one of them.
        const seen = new Set();
        for (let i = 0; i < 10; i++) {
            seen.add(ledgerActorFor(osIdentity(i % 2 ? { sid: SID } : { sid: null, sidLookup: 'failed' })));
        }
        expect(seen.size).toBe(1);
        expect([...seen][0]).toBe('alex');
    });

    test('CONTROL: two different principals still get two different actors', () => {
        // An anchor that returned one value for everybody would pass every test
        // above and would be catastrophic — it is the hub-attribution defect,
        // built on purpose. Standing lesson 4.
        expect(ledgerActorFor(osIdentity({ username: 'alex', sid: SID }))).toBe(SID);
        expect(ledgerActorFor(osIdentity({ username: 'dana' }))).toBe('dana');
    });

    test('the anchored actor is the one the gate would write', () => {
        // `actorForIdentity` is the single rule both ledger writers now use. If it
        // stopped preferring the anchor, every test above would still pass while
        // the product wrote the unanchored value.
        const anchored = anchorActor(osIdentity({ sid: SID }), { platform: 'win32' });
        expect(actorForIdentity({ ...osIdentity({ sid: null }), ledgerActor: anchored.actor })).toBe(SID);
    });
});

describe('the anchor never rewrites what it has already recorded', () => {
    test('an existing entry keeps its actor and gains an alias', () => {
        anchorActor(osIdentity({ sid: SID }), { platform: 'win32' });
        const before = readActorAnchor().entries[0];

        const second = anchorActor(osIdentity({ sid: null, sidLookup: 'failed: x' }), {
            platform: 'win32',
        });
        const after = readActorAnchor().entries[0];

        expect(second.state).toBe(ANCHOR_STATE.ANCHORED);
        expect(after.actor).toBe(before.actor);
        expect(after.firstSeen).toBe(before.firstSeen);
        expect(second.reason).toMatch(/one person into the chain under two names/i);
    });

    test('a damaged anchor is left exactly as it was found', () => {
        // `vaultOwner.js` rule 3. A damaged record is evidence, and replacing it
        // destroys the only thing that could explain what happened.
        const file = path.join(dir, 'actor-anchor.json');
        fs.writeFileSync(file, '{ this is not json', 'utf8');

        const result = anchorActor(osIdentity({ sid: SID }), { platform: 'win32' });

        expect(result.state).toBe(ANCHOR_STATE.UNREADABLE);
        expect(result.reason).toMatch(/left in place rather than replaced/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('{ this is not json');
    });

    test('a damaged anchor still yields an actor, and says it is not pinned', () => {
        // The gate must not stop authorising because a JSON file is unreadable —
        // that would be a denial of service wearing a governance feature. But the
        // record must not imply a stability it does not have either.
        fs.writeFileSync(path.join(dir, 'actor-anchor.json'), 'null', 'utf8');
        const result = anchorActor(osIdentity({ sid: SID }), { platform: 'win32' });
        expect(result.actor).toBe(SID);
        expect(result.state).toBe(ANCHOR_STATE.UNREADABLE);
        expect(subjectForIdentity(osIdentity({ sid: SID })).anchored).toBe(false);
    });

    test('a username the OS never supplied is not pinned', () => {
        // `resolveIdentity` falls back to the string `unknown`. Writing that down
        // as this machine's permanent name for somebody would turn a fallback into
        // a record — §55.4, with a name rather than a number as its subject.
        const result = anchorActor(
            { username: 'unknown', sid: null, provenance: { id: 'builtin', username: 'builtin' } },
            { platform: 'win32' },
        );
        expect(result.state).toBe(ANCHOR_STATE.NOT_APPLICABLE);
        expect(readActorAnchor().existed).toBe(false);
    });

    test('an IdP subject is not pinned per machine', () => {
        // It is already stable everywhere, and a per-machine pin is a statement
        // about the machine — wrong on the one deployment (a hub) where several
        // people share an install.
        const result = anchorActor(
            { id: 'entra:abc-123', username: 'dana@example.com', provenance: { id: 'idp', username: 'idp' } },
            { platform: 'win32' },
        );
        expect(result.state).toBe(ANCHOR_STATE.NOT_APPLICABLE);
        expect(result.actor).toBe('entra:abc-123');
    });

    test('an SSO principal is recorded by subject, not by display name', () => {
        // The latent half of the same defect: `sid || username` discarded the
        // provider's subject entirely, so two SSO users called `dana` collided.
        const identity = {
            id: 'entra:abc-123',
            username: 'dana@example.com',
            provenance: { id: 'idp', username: 'idp' },
        };
        expect(actorForIdentity(identity)).toBe('entra:abc-123');
        expect(subjectForIdentity(identity).idKind).toBe('idp-subject');
    });
});

describe('the SID lookup does not ask PATH where whoami lives', () => {
    // The cause that was actually observed. Pure and platform-parameterised so
    // both branches run on every host — §56.16, after a Windows-only assumption
    // let half of `principalsMatch` go undriven on Linux CI.

    test('on Windows it names the System32 binary absolutely', () => {
        const cmd = whoamiCommand({ SystemRoot: 'C:\\WINDOWS' }, 'win32');
        expect(cmd).toBe('C:\\WINDOWS\\System32\\whoami.exe');
    });

    test('it is never the bare name a PATH search would resolve', () => {
        // The defect in one assertion: `whoami` unqualified is what picked up Git
        // for Windows' Unix binary and wrote 46 records under the wrong key.
        expect(whoamiCommand({ SystemRoot: 'C:\\WINDOWS' }, 'win32')).not.toBe('whoami');
    });

    test('an absent SystemRoot falls back to a path, not to a search', () => {
        expect(whoamiCommand({}, 'win32')).toBe('C:\\Windows\\System32\\whoami.exe');
    });

    test('off Windows it is the ordinary POSIX whoami', () => {
        // There is no SID to look up, and there is no System32 to look in.
        expect(whoamiCommand({}, 'linux')).toBe('whoami');
        expect(whoamiCommand({}, 'darwin')).toBe('whoami');
    });
});

describe('the reader can tell a pillar from a person', () => {
    const stamped = (subject, extra = {}) => ({
        actor: 'x',
        payload: { actorSubject: subject, cairnBuild: { version: '2.9.1' }, ...extra },
    });

    test('a stamped record states its own kind and says it did', () => {
        const d = describeActorSubject(stamped(subjectForIdentity(osIdentity({ sid: SID }))));
        expect(d.kind).toBe(ACTOR_SUBJECT.PERSON);
        expect(d.basis).toBe(SUBJECT_BASIS.STAMPED);
    });

    test('a stamped pillar record is a pillar, not a person', () => {
        const d = describeActorSubject(stamped(subjectForPillar('PATH')));
        expect(d.kind).toBe(ACTOR_SUBJECT.PILLAR);
        expect(d.basis).toBe(SUBJECT_BASIS.STAMPED);
    });

    test('a comma-joined list is its own kind and is split', () => {
        // 73 records on the measured install name six subjects in one field.
        // Counting them as one actor is as wrong as counting them as six.
        const s = subjectForPillar('path, beacon, compass, atlas, forge, crucible');
        expect(s.kind).toBe(ACTOR_SUBJECT.PILLARS);
        expect(s.pillars).toHaveLength(6);
        expect(describeActorSubject(stamped(s)).kind).toBe(ACTOR_SUBJECT.PILLARS);
    });

    test('an unstamped gate record is a person, on the writer rather than the string', () => {
        // The 1,501 historical governance records. `policyContext` is
        // chain-protected and identifies the writer, whose actor is always the
        // resolved principal — stronger evidence than the shape of `alex`.
        const d = describeActorSubject({
            actor: 'alex',
            payload: { policyContext: { engine: 'COMPASS_V2' }, cairnBuild: { version: '2.9.0' } },
        });
        expect(d.kind).toBe(ACTOR_SUBJECT.PERSON);
        expect(d.basis).toBe(SUBJECT_BASIS.WRITER);
        // And it does NOT claim to know WHICH person, which is the whole point.
        expect(d.note).toMatch(/depending on which shell launched CAIRN/i);
    });

    test('an unstamped spend record is a pillar, on the writer', () => {
        const d = describeActorSubject({ actor: 'PATH', payload: { pillar: 'PATH' } });
        expect(d.kind).toBe(ACTOR_SUBJECT.PILLAR);
        expect(d.basis).toBe(SUBJECT_BASIS.WRITER);
    });

    test.each([
        [SID, ACTOR_SUBJECT.PERSON],
        ['PATH', ACTOR_SUBJECT.PILLAR],
        ['forge', ACTOR_SUBJECT.PILLAR],
        ['beacon, compass, forge, crucible', ACTOR_SUBJECT.PILLARS],
        ['cairn:lifecycle', ACTOR_SUBJECT.SUBSYSTEM],
        ['scheduler:proactive', ACTOR_SUBJECT.SUBSYSTEM],
        ['unassigned', ACTOR_SUBJECT.PLACEHOLDER],
        ['unattributed', ACTOR_SUBJECT.PLACEHOLDER],
        ['restricted', ACTOR_SUBJECT.PLACEHOLDER],
    ])('%s is inferred from its shape as %s', (actor, kind) => {
        const d = describeActorSubject({ actor });
        expect(d.kind).toBe(kind);
        expect(d.basis).toBe(SUBJECT_BASIS.SHAPE);
    });

    test('REFUSAL: a run name and a probe account are not called people', () => {
        // Both are really in this column. A reader that guessed "person" for
        // anything it did not recognise would inflate a headcount by two on the
        // one install that has ever been measured.
        for (const actor of ['affectionate-sweet-sagan', 'ProbeOperator']) {
            expect(describeActorSubject({ actor }).kind).toBe(ACTOR_SUBJECT.UNKNOWN);
        }
        expect(describeActorSubject({ actor: 'ProbeOperator' }).note).toMatch(/would inflate a headcount/i);
    });

    test('REFUSAL: a record with no actor claims nothing', () => {
        const d = describeActorSubject({ actor: null });
        expect(d.kind).toBe(ACTOR_SUBJECT.UNKNOWN);
        expect(d.basis).toBe(SUBJECT_BASIS.NONE);
    });

    test('the stamp beats the shape, because the record outranks our guess', () => {
        // An operator genuinely called `forge` would be a person, and the record
        // says so. Letting the shape win would rename them.
        const d = describeActorSubject({
            actor: 'forge',
            payload: { actorSubject: subjectForIdentity(osIdentity({ username: 'forge' })) },
        });
        expect(d.kind).toBe(ACTOR_SUBJECT.PERSON);
        expect(d.basis).toBe(SUBJECT_BASIS.STAMPED);
    });

    test('a V1-era pillar record is not described as an acting principal', () => {
        // `describeActor` said "Its actor is the acting principal" for every
        // record at or above 2.6.0 — including the 228 written by pillars.
        const d = describeActor({
            actor: 'PATH',
            payload: { pillar: 'PATH', cairnBuild: { version: '2.9.0' } },
        });
        expect(d.era).toBe('principal');
        expect(d.subject.kind).toBe(ACTOR_SUBJECT.PILLAR);
        expect(d.meaning).toMatch(/NOT a person/);
        expect(d.meaning).not.toMatch(/is the acting principal/);
    });
});

describe('the summary reports a bound, never a headcount', () => {
    const gateRecord = (actor) => ({ actor, payload: { policyContext: { engine: 'COMPASS_V2' } } });
    const stampedRecord = (identity) => ({
        actor: actorForIdentity(identity),
        payload: { actorSubject: subjectForIdentity(identity) },
    });

    test('the measured shape: two actors, one human, and the caveat that says so', () => {
        const s = summariseActorSubjects([
            gateRecord(SID),
            gateRecord(SID),
            gateRecord('alex'),
            { actor: 'PATH', payload: { pillar: 'PATH' } },
            { actor: 'unattributed' },
        ]);
        expect(s.people.records).toBe(3);
        expect(s.people.distinctActors).toBe(2);
        expect(s.people.unstamped).toBe(3);
        expect(s.byKind[ACTOR_SUBJECT.PILLAR]).toBe(1);
        expect(s.byKind[ACTOR_SUBJECT.PLACEHOLDER]).toBe(1);
        expect(s.note).toMatch(/UPPER BOUND/);
        expect(s.note).toMatch(/never as a headcount/i);
    });

    test('stamped records reconcile one human written two ways', () => {
        // The forward property that makes B2's roster possible: the stamp carries
        // the username beside the actor, so a SID-keyed record and a name-keyed
        // record for one person collapse instead of minting a second seat.
        const s = summariseActorSubjects([
            stampedRecord({ ...osIdentity({ sid: SID }), ledgerActor: SID }),
            stampedRecord({ ...osIdentity({ sid: null }), ledgerActor: 'alex' }),
        ]);
        expect(s.people.distinctActors).toBe(2);
        expect(s.people.reconciled).toBe(1);
        expect(s.people.unstamped).toBe(0);
        expect(s.note).toMatch(/reconciled by username rather than counted twice/i);
        expect(s.note).not.toMatch(/UPPER BOUND/);
    });

    test('a window of nothing but pillars says no person is in it', () => {
        const s = summariseActorSubjects([
            { actor: 'PATH', payload: { pillar: 'PATH' } },
            { actor: 'cairn:lifecycle' },
        ]);
        expect(s.people.records).toBe(0);
        expect(s.note).toMatch(/None of these 2 record\(s\) names a person/);
    });

    test('an empty window claims nothing rather than reporting a clean result', () => {
        // §55.4 — a number you cannot compute is never zero.
        expect(summariseActorSubjects([]).note).toMatch(/nothing is claimed/i);
    });
});

describe('the defective expression is gone from the source', () => {
    // A behavioural test cannot catch somebody re-inlining `identity.sid ||
    // identity.username` at a THIRD ledger writer — it would look correct in
    // isolation and be wrong for the same reason as the first two. This is the
    // guard for that, and it is a source assertion for the same reason
    // `tests/orchestrator_scope.test.js` is one.
    const SRC = path.resolve('src');

    function walk(d, out = []) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) walk(full, out);
            else if (e.name.endsWith('.js')) out.push(full);
        }
        return out;
    }

    /**
     * Comments stripped before the search.
     *
     * The first version of this test failed on `actorAnchor.js`, whose header
     * quotes the defective expression in order to explain it — a checker that
     * fires on the documentation of a fix is a checker that gets switched off,
     * which is `orphan-exports.mjs`'s stated reason for erring toward silence.
     */
    const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    test('no module builds a ledger actor from `sid || username` any more', () => {
        const offenders = walk(SRC).filter((f) =>
            /actor:\s*identity\.sid\s*\|\|/.test(code(fs.readFileSync(f, 'utf8'))),
        );
        expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
    });

    test('CONTROL: the search would still find the expression if it came back', () => {
        // Without this, a regex that had stopped matching anything at all would
        // look exactly like a clean tree. The same control-case rule the ladder
        // and capability suites follow.
        expect(/actor:\s*identity\.sid\s*\|\|/.test(code('actor: identity.sid || identity.username,'))).toBe(
            true,
        );
    });
});
