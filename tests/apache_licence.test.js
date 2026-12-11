/**
 * The source is Apache 2.0 (2026-12-11, open core) — the evidence for the
 * "The source is published under Apache 2.0" row of docs/CLAIMS.md.
 *
 * What a test can establish here: that LICENSE is the unmodified Apache 2.0
 * text (a "lightly edited" licence is a different licence), that package.json
 * declares the same SPDX identifier the file is, and that NOTICE keeps the
 * trademark terms the commercial editions depend on. That the public repository
 * exists is established by publishing it, and checked by the claims workflow.
 */
import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));

// sha256 of the canonical text at https://www.apache.org/licenses/LICENSE-2.0.txt
// as distributed (with its appendix), LF line endings.
const APACHE_2_SHA256 = 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4';

describe('the source is licensed under Apache 2.0', () => {
    test('THE PROPERTY: LICENSE is the canonical Apache 2.0 text, unmodified', async () => {
        const text = (await readFile(at('LICENSE'), 'utf8')).replace(/\r\n/g, '\n');
        expect(createHash('sha256').update(text).digest('hex')).toBe(APACHE_2_SHA256);
    });

    test('package.json declares the licence the file is', async () => {
        const pkg = JSON.parse(await readFile(at('package.json'), 'utf8'));
        expect(pkg.license).toBe('Apache-2.0');
    });

    test('NOTICE keeps the name out of the licence, and says which releases were BUSL', async () => {
        const notice = await readFile(at('NOTICE'), 'utf8');
        expect(notice).toMatch(/Apache License, Version 2\.0/);
        expect(notice).toMatch(/grants no rights in\s+these marks/);
        expect(notice).toMatch(/up to and including\s+2\.10\.18/);
        expect(notice).not.toMatch(/This product is licensed under the Business Source License/);
    });
});
