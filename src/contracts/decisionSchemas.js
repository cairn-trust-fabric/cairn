/**
 * src/contracts/decisionSchemas.js
 * ---------------------------------
 * Schema definitions and a strict validator for the orchestrator's control plane.
 * Part of the fix for assessment finding C-5.
 *
 * WHAT WAS WRONG
 * Routing and planning decisions — the control plane of the entire agent — were
 * extracted from free-form model output with:
 *
 * const jsonMatch = text.match(/\{[\s\S]*\}/);
 * routingPlan = JSON.parse(jsonMatch ? jsonMatch[0] : text);
 *
 * wrapped in a try/catch that, on ANY failure, silently substituted:
 *
 * routingPlan = { action: 'reply_to_user', ... }
 *
 * Three separate defects in four lines:
 *   1. A greedy regex takes everything from the first `{` to the last `}`, so any
 * prose containing braces corrupts the parse.
 *   2. A successful JSON.parse proves only that the text was JSON — not that it
 * had an `action`, or that the action exists, or that its arguments are sane.
 *   3. The silent downgrade makes a routing FAILURE indistinguishable from a
 * correct decision to just reply. The user sees a fluent answer and no error.
 *
 * That third one is the real problem, and it is the same disease as findings C-1
 * to C-4: the system reports success it has not verified.
 *
 * WHAT THIS DOES
 * Declares what a valid decision actually IS, validates against it, and returns
 * structured errors specific enough to feed back to the model for a retry. There
 * is no silent fallback — callers get either a valid decision or an explicit
 * failure they must handle.
 *
 * No new dependency: a small validator covering the subset of JSON Schema these
 * contracts need (type, required, enum, pattern, nested objects, arrays, bounds).
 */

// ── Schemas ──────────────────────────────────────────────────────────────────

export const CAPABILITIES = ['coding', 'reasoning', 'os', 'general'];

/**
 * A routing decision from the cloud "Librarian".
 * `action` is validated against the LIVE tool registry at call time rather than a
 * frozen enum here — a hardcoded list would drift the moment a tool is added,
 * which is the failure the dynamic registry was built to avoid.
 */
export const ROUTING_DECISION_SCHEMA = {
    type: 'object',
    required: ['capability', 'instruction', 'action'],
    additionalProperties: true,
    properties: {
        reasoning: { type: 'string', maxLength: 4000 },
        capability: { type: 'string', enum: CAPABILITIES },
        instruction: { type: 'string', minLength: 1, maxLength: 8000 },
        action: { type: 'string', minLength: 1, pattern: '^[a-zA-Z0-9_\\-:.]+$' },
        actionArgs: { type: 'object' },
    },
};

export const TASK_PLAN_SCHEMA = {
    type: 'object',
    required: ['tasks'],
    additionalProperties: true,
    properties: {
        reasoning: { type: 'string', maxLength: 4000 },
        isMultiAgent: { type: 'boolean' },
        goal: { type: 'string', maxLength: 4000 },
        tasks: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            items: {
                type: 'object',
                required: ['id', 'agent', 'instruction'],
                properties: {
                    id: { type: 'string', minLength: 1, pattern: '^[a-zA-Z0-9_\\-]+$' },
                    agent: { type: 'string', minLength: 1 },
                    instruction: { type: 'string', minLength: 1, maxLength: 8000 },
                    tools: { type: 'array', items: { type: 'string' } },
                    dependsOn: { type: 'array', items: { type: 'string' } },
                },
            },
        },
    },
};

// ── Validator ────────────────────────────────────────────────────────────────

function typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
}

/**
 * Validate `value` against `schema`. Returns { valid, errors[] } where each error
 * is a sentence a model can act on — "field X must be one of A, B, C; received Y"
 * rather than "validation failed". The retry loop feeds these back verbatim, so
 * their specificity directly determines whether the retry succeeds.
 */
export function validate(value, schema, pathPrefix = '') {
    const errors = [];
    const at = (p) => (p ? `'${p}'` : 'the decision object');

    const actual = typeOf(value);
    if (schema.type && actual !== schema.type) {
        errors.push(`${at(pathPrefix)} must be of type ${schema.type} but was ${actual}.`);
        return { valid: false, errors };
    }

    if (schema.type === 'object') {
        for (const key of schema.required || []) {
            if (value[key] === undefined || value[key] === null) {
                errors.push(`${at(pathPrefix)} is missing required field '${key}'.`);
            }
        }
        for (const [key, sub] of Object.entries(schema.properties || {})) {
            if (value[key] === undefined || value[key] === null) continue;
            errors.push(...validate(value[key], sub, pathPrefix ? `${pathPrefix}.${key}` : key).errors);
        }
    }

    if (schema.type === 'array') {
        if (schema.minItems !== undefined && value.length < schema.minItems) {
            errors.push(
                `${at(pathPrefix)} must contain at least ${schema.minItems} item(s); received ${value.length}.`,
            );
        }
        if (schema.maxItems !== undefined && value.length > schema.maxItems) {
            errors.push(
                `${at(pathPrefix)} must contain at most ${schema.maxItems} item(s); received ${value.length}.`,
            );
        }
        if (schema.items) {
            value.forEach((item, i) => {
                errors.push(...validate(item, schema.items, `${pathPrefix}[${i}]`).errors);
            });
        }
    }

    if (schema.type === 'string') {
        if (schema.enum && !schema.enum.includes(value)) {
            errors.push(`${at(pathPrefix)} must be one of: ${schema.enum.join(', ')}. Received '${value}'.`);
        }
        if (schema.minLength !== undefined && value.length < schema.minLength) {
            errors.push(`${at(pathPrefix)} must be at least ${schema.minLength} character(s).`);
        }
        if (schema.maxLength !== undefined && value.length > schema.maxLength) {
            errors.push(`${at(pathPrefix)} exceeds the maximum length of ${schema.maxLength}.`);
        }
        if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
            errors.push(
                `${at(pathPrefix)} contains characters that are not permitted (must match ${schema.pattern}).`,
            );
        }
    }

    return { valid: errors.length === 0, errors };
}

// ── Parsing ──────────────────────────────────────────────────────────────────

/**
 * Extract the first COMPLETE, brace-balanced JSON object from model output.
 *
 * The previous greedy `/\{[\s\S]*\}/` took from the first `{` to the LAST `}` in
 * the whole response, so any trailing prose containing a brace silently corrupted
 * the parse. This scans for a balanced object instead, and is string- and
 * escape-aware so that a `}` inside a JSON string value does not close it early.
 */
export function extractJsonObject(text) {
    const src = String(text ?? '');

    // Reasoning models emit <think> blocks before their answer; the payload is
    // whatever follows the final closing tag.
    const thinkEnd = src.lastIndexOf('</think>');
    const scannable = thinkEnd !== -1 ? src.slice(thinkEnd + 8) : src;

    const start = scannable.indexOf('{');
    if (start === -1) return null;

    let depth = 0,
        inString = false,
        escaped = false;
    for (let i = start; i < scannable.length; i++) {
        const ch = scannable[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === '"') {
            inString = !inString;
            continue;
        }
        if (inString) continue;
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return scannable.slice(start, i + 1);
        }
    }
    return null; // unbalanced — an explicit failure, not a partial guess
}

/**
 * Parse AND validate model output in one step.
 *
 * Deliberately returns a result object rather than throwing or falling back:
 * every caller is forced to decide what to do about a failure, which is precisely
 * what the old silent `reply_to_user` substitution prevented.
 *
 * @returns {{ok: boolean, value: object|null, errors: string[], raw: string}}
 */
export function parseDecision(text, schema, { allowedActions = null } = {}) {
    const raw = String(text ?? '');
    const jsonStr = extractJsonObject(raw);

    if (!jsonStr) {
        return {
            ok: false,
            value: null,
            raw,
            errors: [
                'No complete JSON object was found in the response. Reply with a single JSON object and nothing else.',
            ],
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(jsonStr);
    } catch (e) {
        return {
            ok: false,
            value: null,
            raw,
            errors: [`The JSON object could not be parsed: ${e.message}. Reply with strictly valid JSON.`],
        };
    }

    const { valid, errors } = validate(parsed, schema);
    if (!valid) return { ok: false, value: parsed, errors, raw };

    // Action must exist in the live registry. A hallucinated tool name is the most
    // common routing failure and is invisible to pure schema validation.
    if (allowedActions && parsed.action && !allowedActions.includes(parsed.action)) {
        return {
            ok: false,
            value: parsed,
            raw,
            errors: [
                `Action '${parsed.action}' is not an available tool. Choose one of the actions listed in the prompt.`,
            ],
        };
    }

    return { ok: true, value: parsed, errors: [], raw };
}

/** Cross-field checks a plan must satisfy beyond per-field shape. */
export function validatePlanIntegrity(plan) {
    const errors = [];
    const ids = new Set();

    for (const task of plan.tasks || []) {
        if (ids.has(task.id)) errors.push(`Duplicate task id '${task.id}'.`);
        ids.add(task.id);
    }
    for (const task of plan.tasks || []) {
        for (const dep of task.dependsOn || []) {
            if (!ids.has(dep))
                errors.push(`Task '${task.id}' depends on '${dep}', which is not a task in this plan.`);
            if (dep === task.id) errors.push(`Task '${task.id}' depends on itself.`);
        }
    }

    // Cycle detection (Kahn). The supervisor already throws on cycles at execution
    // time; catching it here means the plan is rejected before any agent starts.
    const indeg = {};
    const tasks = plan.tasks || [];
    tasks.forEach((t) => {
        indeg[t.id] = 0;
    });
    tasks.forEach((t) =>
        (t.dependsOn || []).forEach((d) => {
            if (indeg[t.id] !== undefined && ids.has(d)) indeg[t.id]++;
        }),
    );
    const queue = Object.keys(indeg).filter((id) => indeg[id] === 0);
    let seen = 0;
    while (queue.length) {
        const cur = queue.shift();
        seen++;
        tasks.forEach((t) => {
            if ((t.dependsOn || []).includes(cur)) {
                indeg[t.id]--;
                if (indeg[t.id] === 0) queue.push(t.id);
            }
        });
    }
    if (seen !== tasks.length) errors.push('The plan contains a circular dependency and cannot be executed.');

    return { valid: errors.length === 0, errors };
}
