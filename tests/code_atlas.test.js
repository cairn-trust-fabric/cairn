/**
 * tests/code_atlas.test.js
 * --------------------------
 * src/forge/codeAtlas.js — the local SQLite code index built after comparing
 * CAIRN against Styler-ai/ProjectAtlas and finding CAIRN already had most of
 * the hard infrastructure (FTS5, a recursive-CTE graph) in production use.
 *
 * This is deliberately NOT a test of full-fidelity import resolution — the
 * module's own header is explicit that extraction is regex-over-text, not a
 * parser. What is tested is that the module keeps the promises it actually
 * makes: .gitignore and the always-skip list are honoured, a relative
 * specifier resolves only when it lands on a file this scan found, a bare
 * specifier never does, a rescan fully replaces the prior index rather than
 * leaving stale rows, purposes are never invented, and every entry point
 * goes through the same path boundary read_file/write_file already enforce.
 */

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';

const SUITE_VAULT = path.join(
    os.tmpdir(),
    'cairn-test-vaults',
    `code-atlas-${process.pid}-${randomUUID().slice(0, 8)}`,
);
process.env.CAIRN_VAULT_DIR = SUITE_VAULT;
await fs.mkdir(SUITE_VAULT, { recursive: true });

const { ROOT_DIR } = await import('../config/index.js');
const {
    scanCodeAtlas,
    formatScanForPrompt,
    searchCodeAtlas,
    formatSearchResultsForPrompt,
    getCodeAtlasOverview,
    formatOverviewForPrompt,
    getCodeDependencies,
    formatDependenciesForPrompt,
    setCodeFilePurpose,
    formatSetPurposeForPrompt,
    extractImportSpecifiers,
    resolveImportSpecifier,
} = await import('../src/forge/codeAtlas.js');
const { listCodeFiles, closeDb } = await import('../src/memory/db.js');

// Under ROOT_DIR, not os.tmpdir(): resolveSafePath()'s ALLOWED_ROOTS is
// [ROOT_DIR, homedir, ...homedir subfolders], and this repository runs CI on
// Linux as well as Windows (HANDOVER §56.16), where os.tmpdir() (/tmp) is
// NOT under $HOME. A fixture the security boundary itself would reject is
// not a fixture, it is a test that only passes on one author's machine.
const FIXTURE_ROOT = path.join(
    ROOT_DIR,
    'tests',
    `.tmp-code-atlas-${process.pid}-${randomUUID().slice(0, 8)}`,
);

async function writeFixture(relPath, content) {
    const abs = path.join(FIXTURE_ROOT, ...relPath.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
}

beforeAll(async () => {
    await writeFixture(
        'src/index.js',
        "import { helper } from './lib/helper.js';\nimport './style.css';\nconst dyn = () => import('./lib/dynamic.js');\nexport function main() { return helper(); }\n",
    );
    await writeFixture('src/style.css', 'body { color: black; }\n');
    await writeFixture(
        'src/lib/helper.js',
        "export function helper() { return 'searchable-marker-token'; }\n",
    );
    await writeFixture('src/lib/dynamic.js', 'export const lazy = true;\n');
    await writeFixture(
        'src/lib/unused.py',
        'import os\nfrom collections import OrderedDict\n\ndef unused():\n    return os.getcwd()\n',
    );
    await writeFixture('src/external.js', "import React from 'react';\nexport const uses = React;\n");
    await writeFixture(
        'README.md',
        '# Fixture repo\n\nA tiny fixture used only by tests/code_atlas.test.js.\n',
    );
    await writeFixture('.gitignore', 'ignored/\n*.secret\n');
    await writeFixture('ignored/should-not-appear.js', 'export const nope = true;\n');
    await writeFixture('keep.secret', 'should not be indexed');
    // Always-skip, even though nothing here gitignores it — proves
    // ALWAYS_SKIP_DIRS fires independently of the .gitignore file.
    await writeFixture('node_modules/some-package/index.js', 'module.exports = {};\n');
});

afterAll(async () => {
    await fs.rm(FIXTURE_ROOT, { recursive: true, force: true }).catch(() => {});
    closeDb();
    await fs.rm(SUITE_VAULT, { recursive: true, force: true }).catch(() => {});
});

describe('extractImportSpecifiers() reads what a file text looks like it imports', () => {
    test.each([
        ["import { a } from './a.js';", 'javascript', ['./a.js']],
        ["import a from './a.js';", 'javascript', ['./a.js']],
        ["import './style.css';", 'javascript', ['./style.css']],
        ["const x = require('./x');", 'javascript', ['./x']],
        ["const y = await import('./y.js');", 'javascript', ['./y.js']],
        ["export { z } from './z.js';", 'javascript', ['./z.js']],
        ["import React from 'react';", 'javascript', ['react']],
    ])('%s -> %j', (source, language, expected) => {
        expect(extractImportSpecifiers(source, language)).toEqual(expected);
    });

    test('python import and from-import', () => {
        expect(extractImportSpecifiers('import os\nimport sys', 'python')).toEqual(['os', 'sys']);
        expect(extractImportSpecifiers('from foo.bar import baz', 'python')).toEqual(['foo.bar']);
    });

    test('a language with no extractor returns nothing, not a guess', () => {
        expect(extractImportSpecifiers('#include <stdio.h>', 'c')).toEqual([]);
    });

    test('no specifiers at all in ordinary prose', () => {
        expect(extractImportSpecifiers('just some text with no code in it', 'javascript')).toEqual([]);
    });
});

describe('resolveImportSpecifier() only resolves onto files the same scan found', () => {
    const filesByPath = new Map([
        ['src/index.js', {}],
        ['src/lib/helper.js', {}],
        ['src/lib/index.js', {}],
    ]);

    test('a relative specifier with an explicit extension', () => {
        expect(resolveImportSpecifier('./lib/helper.js', 'src/index.js', filesByPath)).toBe(
            'src/lib/helper.js',
        );
    });

    test('a relative specifier missing its extension', () => {
        expect(resolveImportSpecifier('./lib/helper', 'src/index.js', filesByPath)).toBe('src/lib/helper.js');
    });

    test('a folder import resolves to its index file', () => {
        expect(resolveImportSpecifier('./lib', 'src/index.js', filesByPath)).toBe('src/lib/index.js');
    });

    test('a bare specifier (an external package) is never resolved, by construction', () => {
        expect(resolveImportSpecifier('react', 'src/index.js', filesByPath)).toBeNull();
    });

    test('a relative specifier pointing nowhere in the scanned set resolves to null', () => {
        expect(resolveImportSpecifier('./does-not-exist', 'src/index.js', filesByPath)).toBeNull();
    });
});

describe('scanCodeAtlas() refuses a root outside the same boundary read_file already enforces', () => {
    test('the filesystem root is not an allowed scan target', async () => {
        const outsideRoot = path.parse(ROOT_DIR).root; // 'C:\\' or '/' — never inside ALLOWED_ROOTS
        await expect(scanCodeAtlas(outsideRoot)).rejects.toThrow(/outside allowed directories/);
    });
});

describe('scanCodeAtlas() against a real fixture directory', () => {
    let scanResult;

    beforeAll(async () => {
        scanResult = await scanCodeAtlas(FIXTURE_ROOT);
    });

    test('the scan succeeds and names the resolved root', () => {
        expect(scanResult.ok).toBe(true);
        expect(scanResult.projectRoot).toBe(path.resolve(FIXTURE_ROOT));
    });

    test('formatScanForPrompt() reads as a short human sentence, not a claim of symbol resolution', () => {
        const text = formatScanForPrompt(scanResult);
        expect(text).toMatch(/file\(s\)/);
        expect(text).toMatch(/not resolved symbols/);
    });

    test('.gitignore is honoured — the ignored folder and secret file are absent', () => {
        const paths = listCodeFiles(scanResult.projectRoot).map((f) => f.path);
        expect(paths).not.toContain('ignored/should-not-appear.js');
        expect(paths).not.toContain('keep.secret');
    });

    test('ALWAYS_SKIP_DIRS fires independently of .gitignore — node_modules is absent', () => {
        const paths = listCodeFiles(scanResult.projectRoot).map((f) => f.path);
        expect(paths.some((p) => p.startsWith('node_modules/'))).toBe(false);
    });

    test('ordinary tracked files ARE present', () => {
        const paths = listCodeFiles(scanResult.projectRoot).map((f) => f.path);
        expect(paths).toEqual(
            expect.arrayContaining(['src/index.js', 'src/lib/helper.js', 'README.md', '.gitignore']),
        );
    });

    test('folders are indexed too, distinct from files', () => {
        const rows = listCodeFiles(scanResult.projectRoot);
        const srcLib = rows.find((f) => f.path === 'src/lib');
        expect(srcLib).toBeTruthy();
        expect(srcLib.kind).toBe('folder');
    });

    test('language is inferred per extension', () => {
        const rows = listCodeFiles(scanResult.projectRoot);
        expect(rows.find((f) => f.path === 'src/index.js').language).toBe('javascript');
        expect(rows.find((f) => f.path === 'src/lib/unused.py').language).toBe('python');
        expect(rows.find((f) => f.path === 'README.md').language).toBe('markdown');
    });

    test('purpose is null for every freshly scanned file — never guessed', () => {
        const rows = listCodeFiles(scanResult.projectRoot).filter((f) => f.kind === 'file');
        expect(rows.every((f) => f.purpose === null)).toBe(true);
    });

    describe('searchCodeAtlas() — full text search over the indexed content', () => {
        test('finds a file by a marker string only present in its body', () => {
            const rows = searchCodeAtlas(FIXTURE_ROOT, 'searchable-marker-token');
            expect(rows.map((r) => r.path)).toContain('src/lib/helper.js');
        });

        test('words need not be adjacent: each is matched on its own', () => {
            // Both occur in unused.py, lines apart. The old whole-query phrase
            // match required them side by side and returned nothing.
            const rows = searchCodeAtlas(FIXTURE_ROOT, 'getcwd OrderedDict');
            expect(rows.map((r) => r.path)).toContain('src/lib/unused.py');
        });

        test('a file matching more of the words ranks above one matching fewer', () => {
            // index.js and helper.js both mention "helper"; only helper.js
            // also holds the marker. BM25 must put it first.
            const rows = searchCodeAtlas(FIXTURE_ROOT, 'helper searchable-marker-token');
            expect(rows.map((r) => r.path)).toEqual(expect.arrayContaining(['src/index.js']));
            expect(rows[0].path).toBe('src/lib/helper.js');
        });

        test('does not find content from the gitignored file', () => {
            const rows = searchCodeAtlas(FIXTURE_ROOT, 'should-not-appear');
            expect(rows).toEqual([]);
        });

        test('formatSearchResultsForPrompt() names the scan step when nothing matches', () => {
            const text = formatSearchResultsForPrompt([], 'no-such-token-anywhere');
            expect(text).toMatch(/code_atlas_scan/);
        });
    });

    describe('getCodeAtlasOverview() — a cheap summary, no rescan', () => {
        test('counts match what was actually written', () => {
            const overview = getCodeAtlasOverview(FIXTURE_ROOT);
            const rows = listCodeFiles(overview.projectRoot);
            expect(overview.files).toBe(rows.filter((f) => f.kind === 'file').length);
            expect(overview.folders).toBe(rows.filter((f) => f.kind === 'folder').length);
            expect(overview.purposed).toBe(0);
        });

        test('a project root that was never scanned reports so, not zeros', () => {
            const neverScanned = path.join(FIXTURE_ROOT, 'src'); // a real dir, never itself scanned as a root
            const overview = getCodeAtlasOverview(neverScanned);
            const text = formatOverviewForPrompt(overview);
            expect(text).toMatch(/has not been scanned yet/);
        });
    });

    describe('getCodeDependencies() — the import graph, both directions', () => {
        test('outgoing: what src/index.js imports', () => {
            const rows = getCodeDependencies(FIXTURE_ROOT, 'src/index.js', { direction: 'outgoing' });
            const paths = rows.map((r) => r.path);
            expect(paths).toContain('src/lib/helper.js');
            expect(paths).toContain('src/style.css');
            expect(paths).toContain('src/lib/dynamic.js');
        });

        test('incoming: what imports src/lib/helper.js', () => {
            const rows = getCodeDependencies(FIXTURE_ROOT, 'src/lib/helper.js', { direction: 'incoming' });
            expect(rows.map((r) => r.path)).toContain('src/index.js');
        });

        test('a bare/external specifier is recorded but marked unresolved, not silently dropped', () => {
            const rows = getCodeDependencies(FIXTURE_ROOT, 'src/external.js', { direction: 'outgoing' });
            const reactRow = rows.find((r) => r.path === 'react');
            expect(reactRow).toBeTruthy();
            expect(reactRow.resolved).toBe(0);
        });

        test('formatDependenciesForPrompt() labels an unresolved edge as likely external, not as a miss', () => {
            const rows = getCodeDependencies(FIXTURE_ROOT, 'src/external.js', { direction: 'outgoing' });
            const text = formatDependenciesForPrompt(rows, 'src/external.js', 'outgoing');
            expect(text).toMatch(/react.*unresolved.*external package/);
        });

        test('a file with no imports reports so in words, not an empty silence', () => {
            const rows = getCodeDependencies(FIXTURE_ROOT, 'README.md', { direction: 'outgoing' });
            const text = formatDependenciesForPrompt(rows, 'README.md', 'outgoing');
            expect(text).toMatch(/no imports resolved/);
        });
    });

    describe('setCodeFilePurpose() — recorded only when explicitly asked', () => {
        test('sets a purpose on an indexed file, and it is then searchable', () => {
            const result = setCodeFilePurpose(
                FIXTURE_ROOT,
                'src/lib/helper.js',
                'Shared helper for the fixture entry point.',
            );
            expect(result.ok).toBe(true);
            const rows = searchCodeAtlas(FIXTURE_ROOT, 'shared helper for the fixture');
            expect(rows.map((r) => r.path)).toContain('src/lib/helper.js');
            const overview = getCodeAtlasOverview(FIXTURE_ROOT);
            expect(overview.purposed).toBe(1);
        });

        test('refuses a path that was never scanned, rather than creating a floating purpose', () => {
            const result = setCodeFilePurpose(FIXTURE_ROOT, 'src/does/not/exist.js', 'made up');
            expect(result.ok).toBe(false);
            expect(formatSetPurposeForPrompt(result, 'src/does/not/exist.js')).toMatch(/not in the index/);
        });
    });
});

describe('a rescan fully replaces the prior index — no stale rows survive', () => {
    test('a file removed between scans is gone from the index after the second scan', async () => {
        await writeFixture('src/temp-file.js', 'export const temp = 1;\n');
        const first = await scanCodeAtlas(FIXTURE_ROOT);
        expect(listCodeFiles(first.projectRoot).map((f) => f.path)).toContain('src/temp-file.js');

        await fs.rm(path.join(FIXTURE_ROOT, 'src', 'temp-file.js'));
        const second = await scanCodeAtlas(FIXTURE_ROOT);
        expect(listCodeFiles(second.projectRoot).map((f) => f.path)).not.toContain('src/temp-file.js');
    });

    test('a purpose set before a rescan does not survive it — the cache is rebuilt, not merged', async () => {
        setCodeFilePurpose(FIXTURE_ROOT, 'src/lib/helper.js', 'will not survive a rescan');
        await scanCodeAtlas(FIXTURE_ROOT);
        const overview = getCodeAtlasOverview(FIXTURE_ROOT);
        expect(overview.purposed).toBe(0);
    });
});
