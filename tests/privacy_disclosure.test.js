/**
 * tests/privacy_disclosure.test.js
 *
 * The privacy statement must be derived from the configuration, and the false one
 * must not be able to come back.
 *
 * The second half is the part that matters. A correct implementation plus a
 * static string left behind in the markup is exactly the state this replaced —
 * `public/index.html` said "All reasoning stays local. Cloud only sees task
 * descriptions." eight lines above a panel naming a cloud orchestrator, and no
 * test objected because nothing was asserting about prose.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { derivePrivacyPosture, POSTURE, INVARIANT } from '../src/trust/privacyPosture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

describe('privacy posture derivation', () => {
    test('no cloud key configured means nothing leaves', () => {
        const p = derivePrivacyPosture({ cloudKeyPresent: false });
        expect(p.state).toBe(POSTURE.LOCAL_ONLY);
        expect(p.routing).toBeNull();
        expect(p.pillars).toEqual([]);
        expect(p.headline).toMatch(/nothing leaves/i);
    });

    test('a configured key means routing egress is stated, naming the provider', () => {
        const p = derivePrivacyPosture({
            cloudKeyPresent: true,
            provider: 'gemini',
            model: 'gemini-3.6-flash',
            fleetConfig: {},
        });
        expect(p.state).toBe(POSTURE.CLOUD_ROUTING);
        expect(p.routing).toMatch(/gemini-3\.6-flash/);
        // The specific claim the old string denied: the message itself leaves.
        expect(p.routing).toMatch(/your message/i);
        expect(p.cloudPillarCount).toBe(0);
    });

    test('cloud-backed pillars are reported, and add a content class over routing', () => {
        const p = derivePrivacyPosture({
            cloudKeyPresent: true,
            provider: 'gemini',
            model: 'gemini-3.6-flash',
            fleetConfig: { overrides: { beacon: 'cloud:gemini:gemini-3.6-flash' } },
        });
        expect(p.state).toBe(POSTURE.CLOUD_PILLARS);
        expect(p.cloudPillarCount).toBe(1);
        expect(p.pillars[0].role).toBe('beacon');
        expect(p.details.join(' ')).toMatch(/file content|stored memory/i);
    });

    test('a cloud backing on a pinned-local pillar is not reported as egress', () => {
        // `validateBacking` refuses this at resolution time, so reporting it here
        // would frighten an operator about something that does not happen.
        const p = derivePrivacyPosture({
            cloudKeyPresent: true,
            provider: 'gemini',
            model: 'gemini-3.6-flash',
            fleetConfig: { overrides: { cairn: 'cloud:gemini:gemini-3.6-flash' } },
        });
        expect(p.pillars).toEqual([]);
        expect(p.state).toBe(POSTURE.CLOUD_ROUTING);
    });

    test('the invariant is present in every state and names local verification', () => {
        const states = [
            derivePrivacyPosture({ cloudKeyPresent: false }),
            derivePrivacyPosture({ cloudKeyPresent: true, provider: 'gemini', model: 'x' }),
            derivePrivacyPosture({
                cloudKeyPresent: true,
                provider: 'gemini',
                model: 'x',
                fleetConfig: { overrides: { forge: 'cloud:gemini:x' } },
            }),
        ];
        for (const s of states) {
            expect(s.invariant).toBe(INVARIANT);
            expect(s.invariant).toMatch(/verification/i);
            expect(s.invariant).toMatch(/ledger/i);
        }
    });
});

describe('the retired claim cannot return', () => {
    test('no file under public/ asserts that all reasoning stays local', async () => {
        const offenders = [];
        async function walk(dir) {
            for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name === 'assets') continue;
                    await walk(full);
                    continue;
                }
                if (!/\.(html|js|css)$/i.test(entry.name)) continue;
                const text = await fs.readFile(full, 'utf8');
                // Comments are stripped before scanning rather than skipped
                // line-by-line. A comment explaining why this claim was retired is
                // legitimate — and desirable, so the next author does not
                // reintroduce it — but the first version of this check tested each
                // line for a leading `<!--`, which a multi-line HTML comment does
                // not have on its continuation lines. It then failed on the very
                // comment documenting the fix.
                //
                // A per-line prefix test cannot police a multi-line construct.
                // Same lesson as a build-time regex failing to police a runtime
                // registry (handover §4).
                const withoutComments = text
                    .replace(/<!--[\s\S]*?-->/g, ' ')
                    .replace(/\/\*[\s\S]*?\*\//g, ' ')
                    .replace(/^\s*\/\/.*$/gm, ' ');
                for (const line of withoutComments.split('\n')) {
                    if (/All reasoning stays local/i.test(line)) {
                        offenders.push(`${entry.name}: ${line.trim().slice(0, 90)}`);
                    }
                }
            }
        }
        await walk(PUBLIC_DIR);
        expect(offenders).toEqual([]);
    });
});
