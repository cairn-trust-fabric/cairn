/**
 * working.js
 * ----------
 * CAIRN Working Memory — structured in-process state, zero persistence.
 * Scoped to the lifetime of a single conversation turn or task.
 *
 * Think of this as the agent's "CPU registers":
 * goal           — what the current task is trying to achieve
 * plan           — ordered list of sub-steps
 * filesOpen      — files currently being worked on
 * currentEntities — named entities active in this context
 * scratchpad     — free-form reasoning space
 * pendingActions — actions queued but not yet executed
 *
 * Cleared by clearWorking() at the end of each task.
 */

/** @type {{ goal: string|null, plan: string[], filesOpen: string[], currentEntities: string[], scratchpad: string, pendingActions: string[] }} */
let _state = createEmptyState();

function createEmptyState() {
    return {
        goal: null,
        plan: [],
        filesOpen: [],
        currentEntities: [],
        scratchpad: '',
        pendingActions: [],
    };
}

/**
 * Sets a field in working memory.
 *
 * @param {'goal'|'plan'|'filesOpen'|'currentEntities'|'scratchpad'|'pendingActions'} key
 * @param {*} value
 */
export function setWorking(key, value) {
    if (!(key in _state)) {
        console.warn(`[WorkingMemory] Unknown key: ${key}`);
        return;
    }
    _state[key] = value;
}

/**
 * Gets a field from working memory.
 * @param {string} key
 * @returns {*}
 */
export function getWorking(key) {
    return _state[key] ?? null;
}

/**
 * Appends a value to an array field (plan, filesOpen, currentEntities, pendingActions).
 * @param {string} key
 * @param {*} value
 */
export function appendWorking(key, value) {
    if (!Array.isArray(_state[key])) {
        console.warn(`[WorkingMemory] appendWorking() called on non-array field: ${key}`);
        return;
    }
    if (!_state[key].includes(value)) {
        _state[key].push(value);
    }
}

/**
 * Returns a copy of the full working memory state.
 * @returns {object}
 */
export function getFullWorking() {
    return { ..._state };
}

/**
 * Serialises the current working memory into a prompt-ready string.
 * Only non-empty fields are included to minimise token usage.
 * @returns {string}
 */
export function getWorkingContext() {
    const lines = [];

    if (_state.goal) lines.push(`Current Goal: ${_state.goal}`);

    if (_state.plan.length > 0)
        lines.push(`Current Plan:\n${_state.plan.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`);

    if (_state.filesOpen.length > 0) lines.push(`Files Open: ${_state.filesOpen.join(', ')}`);

    if (_state.currentEntities.length > 0)
        lines.push(`Active Entities: ${_state.currentEntities.join(', ')}`);

    if (_state.scratchpad) lines.push(`Scratchpad:\n${_state.scratchpad}`);

    if (_state.pendingActions.length > 0)
        lines.push(`Pending Actions:\n${_state.pendingActions.map((a) => `  - ${a}`).join('\n')}`);

    if (lines.length === 0) return '';
    return `<WORKING_MEMORY>\n${lines.join('\n\n')}\n</WORKING_MEMORY>`;
}

/**
 * Resets all working memory. Call at the end of each task.
 */
export function clearWorking() {
    _state = createEmptyState();
}
