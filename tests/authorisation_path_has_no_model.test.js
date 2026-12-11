/**
 * tests/authorisation_path_has_no_model.test.js
 * ----------------------------------------------
 * ADR-0024 §2: nothing learned sits in the authorisation path.
 *
 * ── WHY A DECISION NOT TO BUILD SOMETHING NEEDS A TEST ──────────────────────
 *
 * ADR-0024 records that a learned decision model does not enter CAIRN's
 * authorisation path yet, and states the conditions under which it may. A
 * sentence like that is exactly the kind a future contributor never reads: the
 * day before it was written, the build was found shipping the licence minter to
 * every customer while `licenseManager.js` said in plain English that it ran
 * "on the mint machine, not the product". Intent written down is not intent
 * held.
 *
 * So the "not yet" is a property the suite checks. If someone wires a model into
 * the gate, this fails, and the failure points them at the ADR whose conditions
 * they have to meet first.
 *
 * ── WHAT "THE AUTHORISATION PATH" MEANS HERE ────────────────────────────────
 *
 * The transitive import closure of the three modules that decide whether an
 * action proceeds:
 *
 *     src/trust/governanceGate.js   the gate every consequential action passes
 *     src/trust/policyEngine.js     the rules it applies
 *     src/trust/egressGate.js       whether data may leave the machine
 *
 * On 2026-09-28 that closure was 27 files and imported no model SDK or runtime.
 * The only mention of a model endpoint anywhere in it was `config/index.js`
 * DEFINING the Ollama URL, which is a constant and not a call.
 *
 * Deliberately NOT in scope: `tools/executor.js`, which runs tools and some of
 * whose tools call models. It executes what the gate has authorised; it is not
 * where authorisation is decided. The ADR says so too.
 *
 * ── WHAT IT CANNOT SEE ──────────────────────────────────────────────────────
 *
 * Imports built at runtime from a variable, and a model reached through a
 * module outside the closure by some other channel (an event bus, a global).
 * Neither exists in the closure today. The detector is proved to work on
 * synthetic input below, so a pass means "looked and found none", not "read
 * nothing" — the distinction the metrics harvest had to learn the hard way.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const GATE_ROOTS = ['src/trust/governanceGate.js', 'src/trust/policyEngine.js', 'src/trust/egressGate.js'];

/** Static imports and `export … from`, which begin a statement. */
const STATIC_IMPORT_RE =
    /(?:^|\n)\s*(?:import\s[^'"`]*?from\s*|export\s[^'"`]*?from\s*|import\s+)['"]([^'"]+)['"]/g;

/**
 * Literal dynamic imports, which can appear ANYWHERE in an expression.
 *
 * The first version folded these into the statement pattern above, so it only
 * saw `import(` at the start of a line. `const m = await import('x')` — the
 * usual form — went straight past it. The synthetic self-test below caught it
 * on its first run, and it meant the closure itself had been walked with the
 * same blind spot: any module the gate loads lazily was simply not read.
 */
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

/**
 * Model runtimes and model-provider SDKs. A pattern rather than a fixed list,
 * because the next one will have a name nobody has written down yet.
 */
const MODEL_PACKAGE =
    /(onnxruntime|transformers|@xenova|@anthropic-ai|@google\/(generative-ai|genai)|(^|\/)openai|ollama|llama|mlc-ai|tensorflow|@mistralai|cohere|groq|replicate)/i;

/**
 * Calls a model is reached by without an SDK — a bare fetch to a provider or a
 * local server. Matched against code with comments removed, because this
 * codebase explains its past model bugs in comments on purpose.
 */
const MODEL_CALL =
    /generateContent\s*\(|messages\.create\s*\(|chat\.completions|\/api\/generate|\/api\/chat|\/v1\/chat\/completions|\/v1\/completions/;

function codeOnly(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function importsOf(src) {
    return [...src.matchAll(STATIC_IMPORT_RE), ...src.matchAll(DYNAMIC_IMPORT_RE)].map((m) => m[1]);
}

/** Findings for one source text. Exported shape used by the self-test too. */
function inspect(relPath, src) {
    const findings = [];
    for (const spec of importsOf(src)) {
        if (!spec.startsWith('.') && MODEL_PACKAGE.test(spec)) {
            findings.push(`${relPath} imports model package '${spec}'`);
        }
    }
    const code = codeOnly(src);
    if (MODEL_CALL.test(code)) {
        findings.push(`${relPath} contains a model call: ${code.match(MODEL_CALL)[0]}`);
    }
    // The URL may be DEFINED in config; using it anywhere in the gate means the
    // gate is talking to a model server.
    if (relPath !== 'config/index.js' && /\bOLLAMA_URL\b/.test(code)) {
        findings.push(`${relPath} uses OLLAMA_URL`);
    }
    return findings;
}

function closureOf(roots) {
    const seen = new Map(); // relPath -> source
    const walk = (abs) => {
        const rel = path.relative(ROOT, abs).split(path.sep).join('/');
        if (seen.has(rel)) return;
        let src;
        try {
            src = fs.readFileSync(abs, 'latin1');
        } catch {
            return;
        }
        seen.set(rel, src);
        for (const spec of importsOf(src)) {
            if (spec.startsWith('.')) walk(path.resolve(path.dirname(abs), spec));
        }
    };
    for (const r of roots) walk(path.join(ROOT, r));
    return seen;
}

describe('ADR-0024 §2 — the authorisation path contains no learned model', () => {
    const closure = closureOf(GATE_ROOTS);

    test('the closure was actually read, and is the size of the real gate', () => {
        // A walker that silently reads nothing reports a clean result. That is
        // §56.4, and it is the failure this assertion exists to rule out.
        for (const r of GATE_ROOTS) expect(closure.has(r)).toBe(true);
        expect(closure.has('src/trust/ledgerStore.js')).toBe(true);
        expect(closure.has('src/trust/policyManager.js')).toBe(true);
        expect(closure.size).toBeGreaterThanOrEqual(20);
    });

    test('the detector recognises a model when it sees one', () => {
        // Proved on synthetic input so that a pass below means the rule held,
        // not that the patterns had rotted.
        expect(inspect('x.js', "import * as ort from 'onnxruntime-node';")).toHaveLength(1);
        expect(inspect('x.js', "import { pipeline } from '@huggingface/transformers';")).toHaveLength(1);
        expect(inspect('x.js', "const m = await import('@anthropic-ai/sdk');")).toHaveLength(1);
        expect(inspect('x.js', "import OpenAI from 'openai';")).toHaveLength(1);
        expect(inspect('x.js', "await fetch(base + '/api/chat', { method: 'POST' });")).toHaveLength(1);
        expect(inspect('x.js', 'const r = await model.generateContent(prompt);')).toHaveLength(1);
        expect(inspect('x.js', "import { OLLAMA_URL } from '../../config/index.js';")).toHaveLength(1);

        // And leaves prose, definitions and ordinary imports alone.
        expect(inspect('x.js', '// we used to call generateContent( here and it 404ed')).toEqual([]);
        expect(inspect('config/index.js', "export const OLLAMA_URL = 'http://127.0.0.1:11434';")).toEqual([]);
        expect(inspect('x.js', "import crypto from 'node:crypto';")).toEqual([]);
    });

    test('no module in the closure imports a model runtime or calls a model', () => {
        // INVARIANT: ADR-0024-2-no-learned-model-in-the-authorisation-path
        const findings = [];
        for (const [rel, src] of closure) findings.push(...inspect(rel, src));
        expect(findings).toEqual([]);
    });
});
