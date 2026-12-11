/**
 * src/forge/codeAtlas.js
 * -------------------------
 * A rebuildable index of one repository's files, folders, full text and
 * import graph — so FORGE can find the file that matters for a task instead
 * of reading broadly to find out.
 *
 * ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
 *
 * Prompted by a direct comparison against Styler-ai/ProjectAtlas, a
 * third-party MCP server that does the same job for coding agents (a
 * persistent SQLite map of purposes, symbols and relationships, claiming a
 * large reduction in the tokens an agent spends on repository orientation).
 * Asked whether CAIRN could build this itself, given it already has SQLite.
 *
 * It mostly already did. `src/memory/db.js` already runs FTS5 full-text
 * search in production (episodes_fts, knowledge_fts) and a generic
 * entity/relationship graph with recursive-CTE traversal (get_graph). The
 * genuinely hard, ongoing-maintenance part of a tool like ProjectAtlas — a
 * multi-language, symbol-level, cross-file-reference-resolving AST parser at
 * native speed — is NOT rebuilt here, and that is a scoping decision, not an
 * oversight: it is a standalone engineering commitment that would compete
 * with CAIRN's actual mission for FORGE's attention. This is the honest 80%:
 * full-text search over paths/content/purposes, plus a LIGHTWEIGHT import
 * graph derived from source text rather than resolved symbols.
 *
 * ── WHAT "IMPORTS" MEANS HERE, PRECISELY ─────────────────────────────────────
 *
 * `extractImportSpecifiers()` is a handful of regexes over raw text, not a
 * parser. It finds the strings that LOOK like import/require targets and
 * resolves the relative ones against files this same scan found. It will
 * miss dynamic imports built from concatenated strings, and it does not
 * understand re-exports, aliasing, or type-only imports as anything other
 * than an edge. `code_edges.resolved` says whether the target landed on a
 * file in this tree; an unresolved edge is exactly as likely to be a real
 * external package as a genuine miss, and is labelled as unresolved rather
 * than silently dropped or silently claimed. This is the SIZE_BASIS distinction
 * src/fleet/recommendationFit.js draws for model sizes, applied here to edges:
 * a derived fact must not be presented in the words a verified one would use.
 *
 * ── PURPOSES ARE NEVER GUESSED ───────────────────────────────────────────────
 *
 * `code_files.purpose` starts NULL for every scanned file and stays that way
 * until `setCodeFilePurpose()` is called — there is no heuristic pass that
 * invents a one-line summary from a file's name or its first comment. CAIRN
 * does not print a claim about what code is for that nothing verified.
 *
 * ── SECURITY BOUNDARY ─────────────────────────────────────────────────────
 *
 * Every root this module touches goes through `resolveSafePath()` from
 * tools/fileops.js — the exact function `read_file`/`write_file` already use.
 * A second, looser boundary here would be a wider filesystem-read capability
 * than FORGE already has, and this codebase has the scar for what duplicated
 * security checks cost when they drift.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import ignore from 'ignore';
import { resolveSafePath } from '../../tools/fileops.js';
import {
    clearCodeAtlas,
    insertCodeFile,
    insertCodeEdge,
    setCodeFilePurpose as dbSetCodeFilePurpose,
    searchCodeFilesFTS,
    traverseCodeEdges,
    codeAtlasOverview as dbCodeAtlasOverview,
} from '../memory/db.js';

// Skipped regardless of .gitignore — these are never what a code-navigation
// task is looking for, and walking them (node_modules especially) would turn
// a scan of a small repo into one of hundreds of thousands of files.
const ALWAYS_SKIP_DIRS = new Set([
    '.git',
    'node_modules',
    '.projectatlas',
    'dist',
    'dist-installer',
    '.next',
    '.venv',
    'venv',
    '__pycache__',
    '.cache',
]);

// Content past this size is still indexed by path/language, just not
// full-text searched — a bound on how much of memory.db one scan can grow,
// not a claim that larger files do not exist.
const MAX_CONTENT_BYTES = 512 * 1024;

// A hard stop, so a root pointed at something far larger than an ordinary
// repository (an entire user profile, say) cannot turn one scan call into an
// effectively unbounded walk. `truncated` on the result says so when it
// fires, rather than silently returning a partial index as though it were
// complete.
const MAX_ENTRIES = 20_000;

const LANGUAGE_BY_EXT = {
    '.js': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.jsx': 'javascript',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.py': 'python',
    '.json': 'json',
    '.md': 'markdown',
    '.html': 'html',
    '.css': 'css',
    '.java': 'java',
    '.go': 'go',
    '.rs': 'rust',
    '.rb': 'ruby',
    '.php': 'php',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'cpp',
    '.hpp': 'cpp',
    '.sh': 'shell',
    '.ps1': 'powershell',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.sql': 'sql',
};

// Best-effort, not exhaustive — a false negative here just means a binary
// file's bytes get run through UTF-8 decoding and indexed as (useless,
// harmless) text. A false positive would silently skip a real text file, so
// this errs toward under-excluding.
const BINARY_EXTS = new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.ico',
    '.woff',
    '.woff2',
    '.ttf',
    '.eot',
    '.pdf',
    '.zip',
    '.exe',
    '.dll',
    '.node',
    '.wasm',
    '.mp3',
    '.mp4',
    '.db',
    '.sqlite',
    '.lock',
    '.bin',
]);

const RESOLVABLE_EXTS = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py'];
const INDEX_NAMES = ['index.js', 'index.ts', 'index.jsx', 'index.tsx', '__init__.py'];

/**
 * The strings that look like import/require targets in one file's text.
 * See the module header for exactly what this does and does not claim.
 */
export function extractImportSpecifiers(content, language) {
    const specs = new Set();
    if (language === 'javascript' || language === 'typescript') {
        const patterns = [
            /\bimport\s+[^;'"]*?\s+from\s+['"]([^'"]+)['"]/g,
            /\bimport\s+['"]([^'"]+)['"]/g,
            /\bexport\s+[^;'"]*?\s+from\s+['"]([^'"]+)['"]/g,
            /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
            /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
        ];
        for (const re of patterns) {
            let m;
            while ((m = re.exec(content))) specs.add(m[1]);
        }
    } else if (language === 'python') {
        const patterns = [/^\s*import\s+([\w.]+)/gm, /^\s*from\s+([\w.]+)\s+import\s+/gm];
        for (const re of patterns) {
            let m;
            while ((m = re.exec(content))) specs.add(m[1]);
        }
    }
    return [...specs];
}

/**
 * A relative specifier resolved against the files this scan actually found,
 * or null — for a bare specifier ("react", "os") null always, because that
 * is an external package or a builtin, not a path this repository owns.
 */
export function resolveImportSpecifier(specifier, fromRelPath, filesByPath) {
    if (!specifier.startsWith('.')) return null;
    const fromDir = path.posix.dirname(fromRelPath.split(path.sep).join('/'));
    const base = path.posix.normalize(path.posix.join(fromDir, specifier));
    for (const ext of RESOLVABLE_EXTS) {
        const candidate = `${base}${ext}`;
        if (filesByPath.has(candidate)) return candidate;
    }
    for (const indexName of INDEX_NAMES) {
        const candidate = path.posix.join(base, indexName);
        if (filesByPath.has(candidate)) return candidate;
    }
    return null;
}

async function loadIgnoreRules(resolvedRoot) {
    const ig = ignore();
    try {
        const raw = await fs.readFile(path.join(resolvedRoot, '.gitignore'), 'utf8');
        ig.add(raw);
    } catch {
        /* no .gitignore — ALWAYS_SKIP_DIRS still applies */
    }
    return ig;
}

/**
 * Walk `rootDir`, replace its prior index entirely, and return what was
 * found. See clearCodeAtlas() in db.js for why this is a full replace
 * rather than an incremental diff.
 */
export async function scanCodeAtlas(rootDir) {
    const resolvedRoot = resolveSafePath(rootDir);
    const rootStat = await fs.stat(resolvedRoot).catch(() => null);
    if (!rootStat || !rootStat.isDirectory()) {
        return { ok: false, reason: `"${rootDir}" does not resolve to a readable directory.` };
    }

    const ig = await loadIgnoreRules(resolvedRoot);
    const scannedAt = new Date().toISOString();
    const entries = [];
    let truncated = false;

    async function walk(absDir, relDir) {
        if (entries.length >= MAX_ENTRIES) {
            truncated = true;
            return;
        }
        let dirEntries;
        try {
            dirEntries = await fs.readdir(absDir, { withFileTypes: true });
        } catch {
            return; // unreadable directory (permissions) — not a scan failure
        }
        for (const dirent of dirEntries) {
            if (entries.length >= MAX_ENTRIES) {
                truncated = true;
                return;
            }
            const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name;
            if (dirent.isDirectory()) {
                if (ALWAYS_SKIP_DIRS.has(dirent.name) || ig.ignores(`${relPath}/`)) continue;
                entries.push({
                    relPath,
                    kind: 'folder',
                    language: null,
                    sizeBytes: null,
                    contentHash: null,
                    content: null,
                });
                await walk(path.join(absDir, dirent.name), relPath);
                continue;
            }
            if (!dirent.isFile()) continue; // symlinks and other special files are not followed
            if (ig.ignores(relPath)) continue;

            const absPath = path.join(absDir, dirent.name);
            const stat = await fs.stat(absPath).catch(() => null);
            if (!stat) continue;

            const ext = path.extname(dirent.name).toLowerCase();
            const language = LANGUAGE_BY_EXT[ext] || null;
            let content = null;
            let contentHash = null;
            if (!BINARY_EXTS.has(ext) && stat.size <= MAX_CONTENT_BYTES) {
                try {
                    const buf = await fs.readFile(absPath);
                    contentHash = crypto.createHash('sha1').update(buf).digest('hex');
                    content = buf.toString('utf8');
                } catch {
                    /* unreadable — path/size still indexed below */
                }
            }
            entries.push({ relPath, kind: 'file', language, sizeBytes: stat.size, contentHash, content });
        }
    }

    await walk(resolvedRoot, '');

    clearCodeAtlas(resolvedRoot);
    for (const e of entries) {
        insertCodeFile({
            projectRoot: resolvedRoot,
            filePath: e.relPath,
            kind: e.kind,
            language: e.language,
            sizeBytes: e.sizeBytes,
            contentHash: e.contentHash,
            content: e.content,
            scannedAt,
        });
    }

    const filesByPath = new Map(entries.filter((e) => e.kind === 'file').map((e) => [e.relPath, e]));
    let edgeCount = 0;
    for (const e of entries) {
        if (e.kind !== 'file' || !e.content) continue;
        for (const specifier of extractImportSpecifiers(e.content, e.language)) {
            const resolved = resolveImportSpecifier(specifier, e.relPath, filesByPath);
            insertCodeEdge({
                projectRoot: resolvedRoot,
                fromPath: e.relPath,
                toPath: resolved || specifier,
                relation: 'imports',
                resolved: Boolean(resolved),
                scannedAt,
            });
            edgeCount++;
        }
    }

    return {
        ok: true,
        projectRoot: resolvedRoot,
        files: entries.filter((e) => e.kind === 'file').length,
        folders: entries.filter((e) => e.kind === 'folder').length,
        edges: edgeCount,
        truncated,
        scannedAt,
    };
}

export function formatScanForPrompt(result) {
    if (!result.ok) return `Scan failed: ${result.reason}`;
    const cap = result.truncated
        ? ` Stopped at ${MAX_ENTRIES} entries — this tree is larger than one scan indexes fully, so this index is partial.`
        : '';
    return `Scanned ${result.projectRoot}: ${result.files} file(s), ${result.folders} folder(s), ${result.edges} import edge(s) extracted (from source text, not resolved symbols).${cap}`;
}

/** Full-text search over indexed paths, purposes and content for one project. */
export function searchCodeAtlas(rootDir, query, { limit = 15 } = {}) {
    const resolvedRoot = resolveSafePath(rootDir);
    return searchCodeFilesFTS(resolvedRoot, query, { limit });
}

export function formatSearchResultsForPrompt(rows, query) {
    if (!rows.length)
        return `No matches for "${query}". Run code_atlas_scan on this root first if it has not been indexed yet.`;
    return rows
        .map((r) => `${r.path}${r.language ? ` [${r.language}]` : ''}${r.purpose ? ` — ${r.purpose}` : ''}`)
        .join('\n');
}

/** Cheap summary of an existing index — no rescan. */
export function getCodeAtlasOverview(rootDir) {
    const resolvedRoot = resolveSafePath(rootDir);
    return { projectRoot: resolvedRoot, ...dbCodeAtlasOverview(resolvedRoot) };
}

export function formatOverviewForPrompt(overview) {
    if (!overview.last_scanned_at)
        return `${overview.projectRoot} has not been scanned yet. Run code_atlas_scan first.`;
    const langLine = overview.byLanguage
        .slice(0, 8)
        .map((l) => `${l.language}: ${l.n}`)
        .join(', ');
    return (
        `${overview.projectRoot} — ${overview.files} file(s), ${overview.folders} folder(s), ` +
        `${overview.edgeCount} import edge(s), ${overview.purposed}/${overview.files} file(s) have a recorded purpose. ` +
        `Last scanned ${overview.last_scanned_at}.` +
        (langLine ? ` Languages: ${langLine}.` : '')
    );
}

/** What one file imports (outgoing), or what imports it (incoming), up to `depth` hops. */
export function getCodeDependencies(rootDir, filePath, { direction = 'outgoing', depth = 2 } = {}) {
    const resolvedRoot = resolveSafePath(rootDir);
    const dir = direction === 'incoming' ? 'incoming' : 'outgoing';
    return traverseCodeEdges(resolvedRoot, filePath, { direction: dir, depth });
}

export function formatDependenciesForPrompt(rows, filePath, direction = 'outgoing') {
    const dir = direction === 'incoming' ? 'incoming' : 'outgoing';
    if (!rows.length) {
        return dir === 'incoming'
            ? `Nothing in the indexed tree imports ${filePath}.`
            : `${filePath} has no imports resolved within the indexed tree — it may import only external packages, or have none.`;
    }
    const heading =
        dir === 'incoming'
            ? `Files that (transitively) import ${filePath}:`
            : `Files ${filePath} (transitively) imports:`;
    const lines = rows.map(
        (r) =>
            `  ${r.path}${r.resolved ? '' : ' (unresolved — likely an external package)'} — ${r.hop} hop(s)`,
    );
    return [heading, ...lines].join('\n');
}

/**
 * Record a REVIEWED one-line purpose for an already-indexed file. Refuses a
 * path that was never scanned rather than silently creating a floating
 * purpose with no file behind it.
 */
export function setCodeFilePurpose(rootDir, filePath, purpose) {
    const resolvedRoot = resolveSafePath(rootDir);
    const ok = dbSetCodeFilePurpose(resolvedRoot, filePath, purpose, 'agent-reviewed');
    if (!ok) {
        return {
            ok: false,
            reason: `"${filePath}" is not in the index for ${resolvedRoot}. Run code_atlas_scan first, or check the path is repo-relative with forward slashes.`,
        };
    }
    return { ok: true };
}

export function formatSetPurposeForPrompt(result, filePath) {
    return result.ok ? `Purpose recorded for ${filePath}.` : result.reason;
}
