/**
 * tests/actor_era.test.js
 * ------------------------
 * ADR-0021 §5. What the `actor` on a decision record means, per era.
 *
 * ── THE PROPERTY THIS EXISTS TO DEFEND ──────────────────────────────────────
 *
 * **The ledger is never rewritten.** `actor` is inside the hashed body, so
 * restating it is indistinguishable from tampering — and the chain being
 * recomputable by a stranger is the product. The meaning is versioned instead,
 * against `payload.cairnBuild`, which every record already carried.
 *
 * So the tests below are weighted towards what is REFUSED: no guessing at an
 * unstamped record's build, no reading a pre-V1 actor as a principal, and no
 * reporting "authenticated" for a decision that established nothing.
 */

const { describeActor, summariseActorEras, ACTOR_ERA, ACTOR_PRINCIPAL_SINCE } =
    await import('../src/trust/actorEra.js');

const rec = (version, basis) => ({
    actor: 'somebody',
    payload: {
        ...(version ? { cairnBuild: { version } } : {}),
        ...(basis !== undefined ? { policyContext: { autonomy: { identityBasis: basis } } } : {}),
    },
});

describe('the boundary is a historical fact, not the running version', () => {
    // INVARIANT: ADR-0021-5-actor-never-rewritten
    // The field's MEANING is versioned; the hashed `actor` is never restated.
    test('it is pinned to the release where the meaning changed', () => {
        // Tying this to "whatever is running" would silently re-date every past
        // record on the next release, which is the defect it exists to prevent.
        expect(ACTOR_PRINCIPAL_SINCE).toBe('2.6.0');
    });
});

describe('a record written before the identity model names a login, not a person', () => {
    test.each(['2.5.1', '2.0.0', '1.9.9'])('%s is the os-login era', (v) => {
        const d = describeActor(rec(v));
        expect(d.era).toBe(ACTOR_ERA.OS_LOGIN);
        expect(d.authenticated).toBe(false);
        expect(d.meaning).toMatch(/login session/i);
    });

    test('the meaning warns against reading it as accountability', () => {
        expect(describeActor(rec('2.5.1')).meaning).toMatch(/not.*accountable|do not read it/i);
    });

    test('it carries no basis, rather than a weak one', () => {
        // Pre-V1 records have no identity basis at all. Reporting `asserted` would
        // claim the ladder considered something it never did.
        expect(describeActor(rec('2.5.1')).basis).toBeNull();
    });
});

describe('an unstamped record is not guessed at', () => {
    test('a record with no build says the build cannot be named', () => {
        const d = describeActor({ actor: 'alex' });
        expect(d.era).toBe(ACTOR_ERA.UNSTAMPED);
        expect(d.build).toBeNull();
        expect(d.meaning).toMatch(/cannot be named/i);
    });

    test('it is still stated to be pre-principal, because that much IS known', () => {
        // The stamp is older than 2.6.0, so an unstamped record is definitely
        // pre-V1. Refusing to say so would be a different kind of dishonesty.
        expect(describeActor({ actor: 'alex' }).meaning).toMatch(/login session/i);
        expect(describeActor({ actor: 'alex' }).authenticated).toBe(false);
    });
});

describe('a V1 record reports the basis its own decision recorded', () => {
    test('2.6.0 and later are the principal era', () => {
        expect(describeActor(rec('2.6.0')).era).toBe(ACTOR_ERA.PRINCIPAL);
        expect(describeActor(rec('2.7.0')).era).toBe(ACTOR_ERA.PRINCIPAL);
        expect(describeActor(rec('10.0.0')).era).toBe(ACTOR_ERA.PRINCIPAL);
    });

    test('an authenticated basis is reported as authenticated', () => {
        const d = describeActor(rec('2.6.0', 'authenticated'));
        expect(d.authenticated).toBe(true);
        expect(d.meaning).toMatch(/operating system or from an operator-declared vault file/i);
    });

    test('an asserted basis says the ceiling was honoured, not enforced', () => {
        const d = describeActor(rec('2.6.0', 'asserted'));
        expect(d.authenticated).toBe(false);
        expect(d.meaning).toMatch(/honoured, not enforced/i);
    });

    test('no basis at all is not reported as authenticated', () => {
        // A ladder that read no identity attribute established nothing. That is
        // not the same as establishing it was unverified — and it is equally not
        // a check, so it must not count as one.
        const d = describeActor(rec('2.6.0', null));
        expect(d.authenticated).toBe(false);
        expect(d.meaning).toMatch(/nothing is claimed/i);
    });
});

describe('version comparison is numeric, not lexical', () => {
    test('2.10.0 is after 2.6.0', () => {
        // The bug a string compare would produce: "2.10.0" < "2.6.0" lexically,
        // so every record from 2.10 onward would be re-dated as pre-V1.
        expect(describeActor(rec('2.10.0')).era).toBe(ACTOR_ERA.PRINCIPAL);
    });

    test('2.5.10 is still before 2.6.0', () => {
        expect(describeActor(rec('2.5.10')).era).toBe(ACTOR_ERA.OS_LOGIN);
    });
});

describe('the summary answers what an auditor asks first', () => {
    test('it counts each era and says how much predates the model', () => {
        const s = summariseActorEras([
            rec('2.6.0', 'authenticated'),
            rec('2.6.0', 'asserted'),
            rec('2.5.1'),
            { actor: 'old' },
        ]);
        expect(s.total).toBe(4);
        expect(s[ACTOR_ERA.PRINCIPAL]).toBe(2);
        expect(s[ACTOR_ERA.OS_LOGIN]).toBe(1);
        expect(s[ACTOR_ERA.UNSTAMPED]).toBe(1);
        expect(s.authenticated).toBe(1);
        expect(s.note).toMatch(/2 of 4/);
    });

    test('the note states the chain is intact and not rewritten', () => {
        // The reassurance that matters: a reader learning the field meant something
        // weaker must not conclude the history was edited.
        const s = summariseActorEras([rec('2.5.1')]);
        expect(s.note).toMatch(/chain over them is intact/i);
        expect(s.note).toMatch(/indistinguishable\s+from tampering/i);
    });

    test('an empty window claims nothing rather than reporting a clean result', () => {
        // §55.4 — a number you cannot compute is never zero.
        const s = summariseActorEras([]);
        expect(s.total).toBe(0);
        expect(s.note).toMatch(/nothing is claimed/i);
    });
});
