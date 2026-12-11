/**
 * fileops.js
 * ----------
 * Local file I/O tools for CAIRN.
 * All paths are safety-checked: they must resolve to an absolute path
 * and fall within an approved root (project dir or user home).
 *
 * Tools exposed:
 * read_file(filePath, maxKb?)     — read a local file (capped at maxKb, default 100 KB)
 * write_file(filePath, content, overwrite?) — create or overwrite a file
 * append_file(filePath, content)  — append to an existing (or new) file
 * list_directory(dirPath, recursive?) — enumerate directory contents
 *
 * `resolveSafePath` and `ALLOWED_ROOTS` are also exported — src/forge/codeAtlas.js
 * reuses them rather than defining a second boundary, on the same rule this
 * codebase keeps re-learning: two copies of one security check are how the
 * weaker one ends up on the path someone reads.
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { ROOT_DIR } from '../config/index.js';
import { isProtectedVaultPath } from '../src/trust/selfProtection.js';

export const ALLOWED_ROOTS = [
    ROOT_DIR,
    os.homedir(),
    path.resolve(os.homedir(), 'Documents'),
    path.resolve(os.homedir(), 'Desktop'),
    path.resolve(os.homedir(), 'Downloads'),
];

const MAX_READ_BYTES_DEFAULT = 100 * 1024; // 100 KB

/**
 * Resolve and validate a user-supplied path.
 * Accepts absolute paths and paths relative to ROOT_DIR.
 * Throws if the resolved path falls outside any allowed root.
 */
export function resolveSafePath(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') {
        throw new Error("Invalid or missing 'filePath' argument.");
    }
    // Support ~ as home shorthand
    const expanded = rawPath.startsWith('~') ? path.join(os.homedir(), rawPath.slice(1)) : rawPath;

    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(ROOT_DIR, expanded);

    const allowed = ALLOWED_ROOTS.some((root) => resolved.startsWith(path.resolve(root)));
    if (!allowed) {
        throw new Error(
            `Path '${resolved}' is outside allowed directories. ` +
                `Allowed roots: ${ALLOWED_ROOTS.join(', ')}`,
        );
    }
    // The home folder is an allowed root, and on an installed copy it contains
    // CAIRN's own vault: the egress policy, identity, approvals, keys and ledger.
    // An agent must not be able to read or rewrite the files that govern it
    // (2.10.11, src/trust/selfProtection.js). The workspace folders stay open.
    if (isProtectedVaultPath(resolved)) {
        throw new Error(
            `Path '${resolved}' is inside CAIRN's own vault, which holds the policy, identity, approvals and ` +
                `records that govern this agent. File tools cannot read or change it; the operator can edit ` +
                `these files directly.`,
        );
    }
    return resolved;
}

async function fileExists(p) {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

// ── Tool Implementations ───────────────────────────────────────────────────────

/**
 * Read a local file and return its contents as a string.
 * Caps output at maxKb kilobytes to prevent flooding the context window.
 */
export async function readFile(filePath, maxKb = 100) {
    const resolved = resolveSafePath(filePath);
    const maxBytes = Math.min(maxKb * 1024, 500 * 1024); // hard cap 500 KB

    const stat = await fs.stat(resolved);
    if (stat.isDirectory()) {
        return `'${resolved}' is a directory. Use list_directory to enumerate its contents.`;
    }

    const buffer = await fs.readFile(resolved);
    const truncated = buffer.length > maxBytes;
    const slice = buffer.slice(0, maxBytes);
    const text = slice.toString('utf8');

    return truncated ? `[File truncated at ${maxKb} KB — ${buffer.length} bytes total]\n\n${text}` : text;
}

/**
 * Write content to a file. Creates parent directories as needed.
 * If overwrite is false (default) and the file exists, returns an error.
 */
export async function writeFile(filePath, content, overwrite = false) {
    const resolved = resolveSafePath(filePath);

    if (!overwrite && (await fileExists(resolved))) {
        return `File '${resolved}' already exists. Set overwrite=true to replace it.`;
    }

    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, 'utf8');
    return `File written successfully: ${resolved} (${Buffer.byteLength(content, 'utf8')} bytes)`;
}

/**
 * Append content to a file. Creates the file if it doesn't exist.
 */
export async function appendFile(filePath, content) {
    const resolved = resolveSafePath(filePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.appendFile(resolved, content, 'utf8');
    return `Appended ${Buffer.byteLength(content, 'utf8')} bytes to ${resolved}`;
}

/**
 * List directory contents. Returns a structured summary string.
 * If recursive=true, lists all files recursively (capped at 500 entries).
 */
export async function listDirectory(dirPath, recursive = false) {
    const resolved = resolveSafePath(dirPath);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
        return `'${resolved}' is a file, not a directory. Use read_file to read its contents.`;
    }

    const entries = [];
    const MAX_ENTRIES = 500;

    async function walk(dir, prefix = '') {
        if (entries.length >= MAX_ENTRIES) return;
        const items = await fs.readdir(dir, { withFileTypes: true });
        for (const item of items) {
            if (entries.length >= MAX_ENTRIES) break;
            const rel = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.isDirectory()) {
                entries.push(`[DIR]  ${rel}/`);
                if (recursive) await walk(path.join(dir, item.name), rel);
            } else {
                const fileStat = await fs.stat(path.join(dir, item.name)).catch(() => null);
                const size = fileStat ? `${(fileStat.size / 1024).toFixed(1)} KB` : '?';
                entries.push(`[FILE] ${rel} (${size})`);
            }
        }
    }

    await walk(resolved);

    const truncatedNote = entries.length >= MAX_ENTRIES ? `\n[...truncated at ${MAX_ENTRIES} entries]` : '';
    return `Contents of ${resolved} (${entries.length} entries):\n${entries.join('\n')}${truncatedNote}`;
}
