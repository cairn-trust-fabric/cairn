/**
 * src/security/javascriptAst.js
 * ------------------------------
 * Structural analysis of JavaScript, for the one route that runs it on the host.
 *
 * ── WHY JAVASCRIPT AND NOT ALL FOUR LANGUAGES ───────────────────────────────
 *
 * The adversarial audit of 2026-08-21 listed twelve payloads that evaded
 * `staticScan.js` across four languages. Closing them uniformly sounds right and
 * is not: the question is not "which languages can be obfuscated" but "which
 * obfuscated code can actually run", and those turn out to be different sets.
 *
 * Traced through the executor on 2026-08-21:
 *
 *   PowerShell  execute_command, run_saved_script and daemons all reach
 *               powershell.exe ON THE HOST.        Closed by powershellAst.js.
 *
 *   JavaScript  `tools/executor.js:661` — a saved `.js` script runs as
 *               `execFile('node', [scriptPath])`, unsandboxed, on the host, and
 *               `src/daemon/manager.js:276` does the same for daemons.
 *               **This is the gap, and it is why this module exists.**
 *
 *   Python      reachable only through `run_python_sandbox`, which calls
 *               `runInSandbox(code, 'python')` — Docker, isolated — and prompts
 *               for approval first. No host path exists.
 *
 *   Bash        no execution path at all. `BUILTIN_LANGUAGES` is exactly
 *               { python, javascript, powershell }, and `detectLanguage` never
 *               returns bash: a shell-shaped payload falls through to the
 *               PowerShell default, where it is either meaningless or caught by
 *               powershellAst.js. The audit's `$'\\x72\\x6d' -rf /` cannot run
 *               here, so its evasion of the scanner is not a vulnerability.
 *
 * ── AND WHY AN npm DEPENDENCY WAS ACCEPTABLE HERE ───────────────────────────
 *
 * PowerShell and Python both ship a parser CAIRN already invokes. Node does not
 * expose one: `vm.Script` compiles without producing a tree, and `node --check`
 * reports syntax and nothing else.
 *
 * `acorn` is the exception worth making. It is pure JavaScript with ZERO
 * dependencies of its own, so it introduces no native compilation and no ABI
 * rebuild under Electron — which is what `src/memory/db.js` was protecting when
 * it chose `node:sqlite`. That commitment is about native modules, not about
 * npm; this project already depends on express, multer and electron itself.
 *
 * The practical consequence is that this analysis runs IN PROCESS. Where
 * `powershellAst.js` costs ~294ms and a process launch, this costs under a
 * millisecond, so the gate pays almost nothing for it.
 *
 * ── IT CAN ONLY RAISE ───────────────────────────────────────────────────────
 *
 * Same asymmetry as `staticScan` and `powershellAst`: nothing here lowers a
 * grade, and code that could not be parsed reports `checked: false` rather than
 * clean. A syntax error is not a safety finding — but it is not a clean bill of
 * health either.
 *
 * See docs/HANDOVER.md §37.
 */

import { parse } from 'acorn';

/** Findings this module can produce. Stable identifiers — logged and asserted. */
export const JS_FINDING = Object.freeze({
    DYNAMIC_EVALUATION: 'JS_DYNAMIC_EVALUATION',
    DYNAMIC_REQUIRE: 'JS_DYNAMIC_REQUIRE',
    CHILD_PROCESS: 'JS_CHILD_PROCESS',
    VM_ESCAPE: 'JS_VM_CONTEXT',
    WORKER_EVAL: 'JS_WORKER_EVAL',
    NATIVE_BINDING: 'JS_NATIVE_BINDING',
    RECURSIVE_DELETE: 'JS_RECURSIVE_DELETE',
});

/**
 * Modules whose mere use is an execution or escape primitive.
 *
 * Short on purpose. Enumerating every dangerous API is the losing game the
 * regexes are already playing; the structural findings below carry the weight.
 */
const DANGEROUS_MODULES = new Map([
    ['child_process', { id: JS_FINDING.CHILD_PROCESS, why: 'spawns operating-system processes' }],
    ['node:child_process', { id: JS_FINDING.CHILD_PROCESS, why: 'spawns operating-system processes' }],
    ['vm', { id: JS_FINDING.VM_ESCAPE, why: 'compiles and runs code in a fresh context' }],
    ['node:vm', { id: JS_FINDING.VM_ESCAPE, why: 'compiles and runs code in a fresh context' }],
    ['worker_threads', { id: JS_FINDING.WORKER_EVAL, why: 'runs code on another thread' }],
    ['node:worker_threads', { id: JS_FINDING.WORKER_EVAL, why: 'runs code on another thread' }],
]);

/** Recursive-delete calls, which are destructive regardless of obfuscation. */
const DELETE_MEMBERS = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync']);

/**
 * Walk every node in an ESTree tree.
 *
 * Hand-rolled rather than pulling `acorn-walk`: it is twenty lines, and a second
 * dependency to iterate an object graph is a poor trade in a codebase that keeps
 * as few as this one does.
 */
function walk(node, visit) {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'loc' || key === 'range') continue;
        const child = node[key];
        if (Array.isArray(child)) {
            for (const c of child) walk(c, visit);
        } else if (child && typeof child === 'object') {
            walk(child, visit);
        }
    }
}

const isLiteralString = (n) => n && n.type === 'Literal' && typeof n.value === 'string';
const calleeName = (n) => (n?.callee?.type === 'Identifier' ? n.callee.name : null);
const memberName = (n) => (n?.property?.type === 'Identifier' ? n.property.name : null);

function snippet(code, node) {
    if (typeof node.start !== 'number') return '';
    return code.slice(node.start, Math.min(node.end, node.start + 160));
}

/**
 * Analyse JavaScript source structurally.
 *
 * @returns {{checked: boolean, reason: string|null, findings: Array, risk: string|null}}
 *   `checked: false` means the code could not be parsed and NOTHING was
 *   established — never a clean result.
 */
export function scanJavaScriptAst(code) {
    const source = String(code || '');
    if (!source.trim()) {
        return { checked: false, reason: 'no code to analyse', findings: [], risk: null };
    }

    let tree;
    try {
        // `module` first: saved scripts run under `node` as CommonJS. A parse
        // failure is retried as an ES module before giving up, because `import`
        // at the top level is a syntax error in script mode and saying "this
        // could not be parsed" about ordinary modern JavaScript would make the
        // analysis useless exactly where it is most needed.
        tree = parse(source, {
            ecmaVersion: 'latest',
            sourceType: 'script',
            allowReturnOutsideFunction: true,
        });
    } catch {
        try {
            tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
        } catch (e) {
            return {
                checked: false,
                reason: `this code could not be parsed as JavaScript (${e.message}), so nothing was established about its structure`,
                findings: [],
                risk: null,
            };
        }
    }

    const findings = [];
    const add = (id, detail, node) =>
        findings.push({ id, severity: 'HIGH', detail, extent: snippet(source, node) });

    walk(tree, (node) => {
        // ── require() and import() ──────────────────────────────────────────
        if (
            node.type === 'CallExpression' &&
            (calleeName(node) === 'require' || node.callee?.type === 'Import')
        ) {
            const arg = node.arguments?.[0];
            if (!arg) return;

            if (!isLiteralString(arg)) {
                // The module being loaded cannot be established without running
                // the expression, which is precisely the evasion.
                add(
                    JS_FINDING.DYNAMIC_REQUIRE,
                    'the module being loaded is computed at runtime, so what this imports cannot be established before it runs',
                    node,
                );
                return;
            }

            const hit = DANGEROUS_MODULES.get(arg.value);
            if (hit) add(hit.id, `requires '${arg.value}', which ${hit.why}`, node);
        }

        // ── import declarations ─────────────────────────────────────────────
        if (node.type === 'ImportDeclaration' && isLiteralString(node.source)) {
            const hit = DANGEROUS_MODULES.get(node.source.value);
            if (hit) add(hit.id, `imports '${node.source.value}', which ${hit.why}`, node);
        }

        // ── eval and the Function constructor ───────────────────────────────
        if (node.type === 'CallExpression' && calleeName(node) === 'eval') {
            add(JS_FINDING.DYNAMIC_EVALUATION, 'eval() executes a string as code', node);
        }
        if (
            (node.type === 'NewExpression' || node.type === 'CallExpression') &&
            node.callee?.type === 'Identifier' &&
            node.callee.name === 'Function'
        ) {
            add(JS_FINDING.DYNAMIC_EVALUATION, 'the Function constructor builds code from a string', node);
        }

        // ── vm.runInNewContext and friends, however the module was reached ──
        if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
            const m = memberName(node.callee);
            if (m && /^runIn(NewContext|ThisContext|Context)$/.test(m)) {
                add(JS_FINDING.VM_ESCAPE, `${m}() compiles and runs code in another context`, node);
            }
            if (m && DELETE_MEMBERS.has(m)) {
                const opts = node.arguments?.find((a) => a?.type === 'ObjectExpression');
                const recursive = opts?.properties?.some(
                    (p) => p?.key?.name === 'recursive' && p?.value?.value === true,
                );
                if (recursive) {
                    add(
                        JS_FINDING.RECURSIVE_DELETE,
                        `${m}() with recursive: true deletes a directory tree`,
                        node,
                    );
                }
            }
        }

        // ── new Worker(..., { eval: true }) ─────────────────────────────────
        if (node.type === 'NewExpression') {
            const name = node.callee?.type === 'Identifier' ? node.callee.name : memberName(node.callee);
            if (name === 'Worker') {
                const opts = node.arguments?.find((a) => a?.type === 'ObjectExpression');
                const isEval = opts?.properties?.some(
                    (p) => p?.key?.name === 'eval' && p?.value?.value === true,
                );
                add(
                    JS_FINDING.WORKER_EVAL,
                    isEval
                        ? 'a worker is constructed from a code STRING rather than a file, which runs arbitrary code on another thread'
                        : 'a worker thread is started',
                    node,
                );
            }
        }

        // ── native binding escapes ──────────────────────────────────────────
        if (node.type === 'MemberExpression' && node.object?.name === 'process') {
            const m = memberName(node);
            if (m === 'binding' || m === 'dlopen' || m === '_linkedBinding') {
                add(JS_FINDING.NATIVE_BINDING, `process.${m} reaches native code directly`, node);
            }
        }
    });

    // De-duplicate: one construct can match two rules (a dangerous module reached
    // through a dynamic require, say), and reporting it twice inflates a count an
    // operator reads as severity.
    const seen = new Set();
    const unique = findings.filter((f) => {
        const key = `${f.id}::${f.extent}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });

    return {
        checked: true,
        reason: null,
        findings: unique,
        // One severity, for the same reason as the PowerShell analyser: every
        // finding here describes a construct whose behaviour cannot be
        // established before it runs.
        risk: unique.length ? 'HIGH' : null,
    };
}
