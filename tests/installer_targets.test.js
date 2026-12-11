/**
 * tests/installer_targets.test.js
 *
 * Two Windows installers must never resolve to the same install directory.
 *
 * ── WHAT WAS WRONG ──────────────────────────────────────────────────────────
 * `electron-builder.json` shipped an NSIS `.exe` and an MSI from 2.0.0 to 2.5.0.
 * Neither target declared an install location, so both resolved to
 * `%ProgramFiles%\CAIRN Trust Fabric`. Windows Installer removes the files its
 * own component list owns and knows nothing about files NSIS has since replaced,
 * so uninstalling either destroyed the other.
 *
 * On 2026-08-22 that removed the executable and every shortcut of a working
 * 2.5.0 install, while Add/Remove Programs still listed the product as present
 * (docs/HANDOVER.md §45). 2.5.0's own release notes told operators to remove the
 * other product, so the release steered people into it.
 *
 * ── WHY IT IS A DIRECTORY COLLISION AND NOT A SETTING ───────────────────────
 * Both targets derive the directory from the SAME function on the SAME value:
 *
 *     NsisTarget.js:156   APP_FILENAME:                 getWindowsInstallationDirName(appInfo, ...)
 *     MsiTarget.js:150    installationDirectoryWixName: getWindowsInstallationDirName(appInfo, ...)
 *     targetUtil.js:40    -> appInfo.productFilename
 *
 * NSIS lays that under Program Files directly (`templates/nsis/multiUser.nsh:38`,
 * `StrCpy $INSTDIR "$0\${APP_FILENAME}"`). The MSI lays it under Program Files
 * with one optional `COMPANYDIR` level in between, named by `menuCategory`
 * (`templates/msi/template.xml:83-88`).
 *
 * So the roadmap's cheapest-looking option — "give the MSI its own install
 * directory" — is NOT a directory setting. `MsiOptions` has no
 * `installDirectory`; separating them means setting `msi.menuCategory`, and
 * getting a distinct install path as a side effect of a Start-menu option. That
 * is worth knowing before anyone reaches for it, which is why it is written here
 * and enforced below rather than remembered.
 *
 * ── WHY THE MSI IS GONE RATHER THAN MOVED ───────────────────────────────────
 * It had never been installed or tested, in any version, while
 * `docs/ENTERPRISE_DEPLOYMENT_GUIDE.md` documented it as the Intune/GPO channel.
 * An installer that has never been run is not a channel. It comes back when a
 * clean-machine install has actually been performed — see ROADMAP-V3 R1b.
 */

import fs from 'fs/promises';

const BUILDER = new URL('../electron-builder.json', import.meta.url);
const CHECKLIST = new URL('../docs/RELEASE-CHECKLIST.md', import.meta.url);

/** Windows targets that install into Program Files and can therefore collide. */
const PROGRAM_FILES_TARGETS = new Set(['nsis', 'msi', 'msiWrapped']);

/** The `gh release create` fenced block in the checklist, which calls itself exhaustive. */
const RELEASE_UPLOAD_BLOCK = /^gh release create[\s\S]*?```/m;

/** Target names from `win.target`, which accepts strings or objects. */
function windowsTargets(config) {
    const raw = config?.win?.target ?? [];
    const list = Array.isArray(raw) ? raw : [raw];
    return list.map((t) => (typeof t === 'string' ? t : t.target)).filter(Boolean);
}

/**
 * The Program Files subpath a target installs into, reproducing electron-builder.
 * `menuCategory` inserts a COMPANYDIR level for the MSI only; NSIS uses it for
 * the Start menu and never for $INSTDIR.
 */
function installSubpath(target, config) {
    const productDir = config.productName;
    if (target === 'msi' || target === 'msiWrapped') {
        const category = config[target]?.menuCategory;
        return typeof category === 'string' && category ? `${category}\${productDir}` : productDir;
    }
    return productDir;
}

describe('a customer-facing tool must be runnable by a customer', () => {
    // ── FOUND 2026-09-05, BEFORE THE RELEASE THAT WOULD HAVE SHIPPED IT ─────
    //
    // `tools/cairn-aggregate/` is registered in `docs/CLAIMS.md` as **Works**,
    // and described as "standalone, node built-ins, no install, runs where the
    // artefacts are". `electron-builder.json` includes `tools/**/*` in `files`,
    // which packs it INSIDE `app.asar` — a 246 MB archive. `node
    // resources/app.asar/tools/...` does not run.
    //
    // Verified against the real installed 2.9.0 on this machine:
    // `app.asar.unpacked` held `bin`, `node_modules` and `public`, and nothing
    // else. So the row would have been true for anyone with a repo checkout and
    // false for every customer — the register's own characteristic failure,
    // introduced the same day the row was written.
    //
    // `tools/licence-minter` is deliberately NOT here: it runs on the issuer's
    // machine, never on a customer's, and shipping a licence minter inside the
    // product would be the opposite of a fix.

    let config;
    beforeAll(async () => {
        config = JSON.parse(await fs.readFile(BUILDER, 'utf8'));
    });

    test('the aggregator is unpacked from the asar, not sealed inside it', () => {
        const unpack = config.asarUnpack || [];
        expect(unpack.some((p) => p.startsWith('tools/cairn-aggregate/'))).toBe(true);
    });

    test('and it is still included in the package at all', () => {
        // Unpacking something the `files` list excludes would produce nothing.
        const files = config.files || [];
        expect(files.some((p) => p === 'tools/**/*' || p.startsWith('tools/cairn-aggregate'))).toBe(true);
        expect(files).not.toContain('!tools/**/*');
    });
});

describe('Windows installer targets', () => {
    let config;
    beforeAll(async () => {
        config = JSON.parse(await fs.readFile(BUILDER, 'utf8'));
    });

    test('no two Windows installers share an install directory', async () => {
        // The assertion §45 needed. If the MSI is ever reinstated it must carry a
        // menuCategory, or this fails the build the way it should have in 2.0.0.
        const seen = new Map();
        const collisions = [];
        for (const target of windowsTargets(config)) {
            if (!PROGRAM_FILES_TARGETS.has(target)) continue;
            const dir = installSubpath(target, config);
            if (seen.has(dir))
                collisions.push(
                    [seen.get(dir), 'and', target, 'both install to %ProgramFiles% subpath:', dir].join(' '),
                );
            else seen.set(dir, target);
        }
        expect(collisions).toEqual([]);
    });

    test('the MSI is not currently shipped', async () => {
        // Stated separately from the collision rule, because the reason is that
        // it has never been installed or tested -- not that it collides. Deleting
        // this test is the honest way to reinstate it; passing it by adding a
        // menuCategory is not, and the collision test above stays either way.
        expect(windowsTargets(config)).not.toContain('msi');
        expect(windowsTargets(config)).not.toContain('msiWrapped');
    });

    test('there is no options block for a target that is not built', async () => {
        // Dead build config reads as a shipping channel to the next person, which
        // is how the untested MSI survived five releases of review.
        for (const key of ['msi', 'msiWrapped']) {
            if (windowsTargets(config).includes(key)) continue;
            expect(config[key]).toBeUndefined();
        }
    });

    test('at least one Windows installer is still built', async () => {
        // Guards the fix against overshooting into shipping nothing at all.
        const targets = windowsTargets(config);
        expect(targets.filter((t) => PROGRAM_FILES_TARGETS.has(t)).length).toBeGreaterThan(0);
    });

    test('the release upload list names the installer the build actually emits', async () => {
        // docs/RELEASE-CHECKLIST.md calls its `gh release create` list exhaustive,
        // so a wrong filename in it fails the release at the point where the
        // operator has least attention to spare.
        //
        // It WAS wrong. Commit 7b4ce69 -- "one filename everywhere, and no
        // blockmap" -- changed nsis.artifactName to the dashed form, and the
        // checklist went on telling the operator to upload
        // `CAIRN Trust Fabric Setup X.Y.Z.exe` with spaces: a file the build has
        // not emitted since. "Everywhere" meant "everywhere in the build config",
        // which is the narrower claim the commit message did not make. Found by
        // BUILDING and looking at dist/, not by reading either file.
        const checklist = await fs.readFile(CHECKLIST, 'utf8');
        const uploads = checklist.match(RELEASE_UPLOAD_BLOCK)?.[0] ?? '';
        expect(uploads).not.toBe('');

        const expected = config.nsis.artifactName.replace('${version}', 'X.Y.Z').replace('${ext}', 'exe');
        expect(uploads).toContain(expected);
    });

    test('the release upload list does not name an artefact no target emits', async () => {
        // The MSI half of the same rule, kept separate because it survives the MSI
        // coming back: what is built must be listed, and nothing else may be.
        const checklist = await fs.readFile(CHECKLIST, 'utf8');
        const uploads = checklist.match(RELEASE_UPLOAD_BLOCK)?.[0] ?? '';
        const built = new Set(windowsTargets(config));
        if (!built.has('msi') && !built.has('msiWrapped')) {
            expect(uploads).not.toMatch(/\.msi/i);
        }
    });
});

describe('the release-surface check tolerates renames without tolerating the MSI', () => {
    // ── WHY THIS IS DELICATE ────────────────────────────────────────────────
    // `scripts/check-release-assets.js` compares the LIVE asset list against the
    // `gh release create` block above. One artefact has had three filename
    // spellings across this project's history — `7b4ce69` moved the installer
    // from spaces to dashes, and GitHub serves names with spaces using dots — so
    // a literal comparison reports every release before 2.2.3 as carrying an
    // undocumented `.exe`. Four false alarms on the archive, and a check that
    // cries wolf is a check whose output gets skimmed. Which is how an MSI
    // survived a day on the download page.
    //
    // So it matches on a normalised key. **That normalisation is exactly the
    // thing that could quietly re-admit the MSI**: strip enough punctuation and
    // `CAIRN-Trust-Fabric-2.4.1.msi` starts to look like
    // `CAIRN-Trust-Fabric-Setup-2.4.1.exe`. A tolerance that swallows the defect
    // it was built beside is worse than no tolerance.
    //
    // Both directions are asserted, and the module is imported for it — which is
    // why `main()` is guarded to run only when invoked directly. A test that
    // reached the GitHub API to check a string function would go red whenever the
    // network did.

    let artefactKey;
    beforeAll(async () => {
        ({ artefactKey } = await import('../scripts/check-release-assets.js'));
    });

    test('all three historical spellings of the installer are one artefact', () => {
        const keys = [
            'CAIRN Trust Fabric Setup 2.1.1.exe', // what the build produced until 7b4ce69
            'CAIRN.Trust.Fabric.Setup.2.1.1.exe', // what GitHub serves that as
            'CAIRN-Trust-Fabric-Setup-2.1.1.exe', // what the build produces now
        ].map(artefactKey);
        expect(new Set(keys).size).toBe(1);
    });

    test('an .msi is NEVER the same artefact as the .exe beside it', () => {
        // The case this whole file exists for. Asserted for both filename eras.
        expect(artefactKey('CAIRN-Trust-Fabric-2.4.1.msi')).not.toBe(
            artefactKey('CAIRN-Trust-Fabric-Setup-2.4.1.exe'),
        );
        expect(artefactKey('CAIRN.Trust.Fabric.2.2.2.msi')).not.toBe(
            artefactKey('CAIRN Trust Fabric Setup 2.2.2.exe'),
        );
    });

    test('it does not collapse different versions, or different Linux formats', () => {
        // Two more ways a normalisation can be too aggressive. A key that merged
        // versions would pass a release carrying the previous build's installer.
        expect(artefactKey('CAIRN-Trust-Fabric-Setup-2.4.1.exe')).not.toBe(
            artefactKey('CAIRN-Trust-Fabric-Setup-2.4.0.exe'),
        );
        expect(artefactKey('CAIRN-Trust-Fabric-2.5.1.AppImage')).not.toBe(
            artefactKey('cairn-trust-fabric_2.5.1_amd64.deb'),
        );
    });

    test('a withdrawn release must actually stop serving the installer', async () => {
        // Driven with real asset lists, not asserted structurally. On 2026-08-24
        // the installers were withdrawn from every release before 2.5.0; a
        // "withdrawal" that leaves the binary attached is a note, not a
        // withdrawal, and this is the check that says so.
        const { checkWithdrawn } = await import('../scripts/check-release-assets.js');

        const good = [
            'WITHDRAWN.md',
            'SHA256SUMS.txt',
            'SHA256SUMS.txt.sig',
            'release-pubkey.pem',
            'verify-release.cjs',
            'RELEASE.md',
        ];
        expect(checkWithdrawn(good)).toEqual([]);

        // Every installer format, because withdrawing the .exe and leaving the
        // .deb would pass a check that only knew about Windows.
        for (const binary of [
            'CAIRN-Trust-Fabric-Setup-2.2.3.exe',
            'CAIRN-Trust-Fabric-2.2.3.msi',
            'CAIRN-Trust-Fabric-2.2.3.AppImage',
            'cairn-trust-fabric_2.2.3_amd64.deb',
        ]) {
            const problems = checkWithdrawn([...good, binary]);
            expect(problems.length).toBeGreaterThan(0);
            expect(problems.join(' ')).toContain(binary);
        }
    });

    test('a withdrawal must not strand someone who already installed it', async () => {
        // The obligation that made keeping the record worthwhile in the first
        // place. Removing the binary is the point; removing the manifest with it
        // would take away the only way a holder can check what they are running.
        const { checkWithdrawn } = await import('../scripts/check-release-assets.js');

        const full = [
            'WITHDRAWN.md',
            'SHA256SUMS.txt',
            'SHA256SUMS.txt.sig',
            'release-pubkey.pem',
            'verify-release.cjs',
        ];
        for (const dropped of [
            'SHA256SUMS.txt',
            'SHA256SUMS.txt.sig',
            'release-pubkey.pem',
            'verify-release.cjs',
        ]) {
            const problems = checkWithdrawn(full.filter((n) => n !== dropped));
            expect(problems.length).toBeGreaterThan(0);
            expect(problems.join(' ')).toContain(dropped);
        }
    });

    test('the withdrawn state is claimed by an asset, not by prose', async () => {
        // Release notes get reworded; an attached file is a fact. A release is
        // only treated as withdrawn when WITHDRAWN.md is actually there, so
        // assets cannot go missing and be excused by a sentence.
        const { isWithdrawn } = await import('../scripts/check-release-assets.js');
        expect(isWithdrawn(['WITHDRAWN.md', 'SHA256SUMS.txt'])).toBe(true);
        expect(isWithdrawn(['SHA256SUMS.txt', 'CAIRN-Trust-Fabric-Setup-2.5.1.exe'])).toBe(false);
        expect(isWithdrawn([])).toBe(false);
    });

    test('importing the checker does not perform network calls', async () => {
        // `main()` reaches the GitHub API. It must run only when the script is
        // invoked directly, or the test above becomes a network test.
        const src = await fs.readFile(new URL('../scripts/check-release-assets.js', import.meta.url), 'utf8');
        expect(src).toMatch(/invokedDirectly/);
        expect(src).toMatch(/if \(invokedDirectly\) \{/);
    });
});
