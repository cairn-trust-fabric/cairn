// src/config/personas.js
//
// Role-bound "waymarker" personas — a display layer only.
//
// Design rules, deliberately enforced by this module's shape:
//
//   1. Names bind to ROLES, not to specific models. "Chisel" always means
//      "whoever currently holds the Planner role" — when the harness
// reassigns that role after a fresh benchmark run, the persona stays
// stable and the swap is invisible to the user. Do not add a
// model-name-keyed lookup here; that would turn every model swap into
// a naming problem.
//
//   2. This is a DISPLAY layer, not an identity layer. The user still talks
// to one coherent assistant (AGENT_NAME, chosen at onboarding) in
// normal conversation. Personas surface specifically at moments of
// internal-process transparency — approval prompts, the fleet/model
// UI, skill-crystallisation logs — not as a replacement for the main
// assistant's voice in ordinary chat.
//
//   3. A persona changes how a request is PRESENTED, never how it is
// VERIFIED. Sourcing, citation, and approval discipline apply exactly
// as strictly to "Scout" as they do to the raw model string — a
// likeable name must never become an implicit trust shortcut.
//
// Names are deliberately drawn from the same waymarker/stonework register
// as "Cairn" itself, not generic human first names — the platform already
// has an identity, this extends it rather than reaching for whatever the
// rest of the industry defaults to.

export const ROLE_PERSONAS = {
    planner: { name: 'Chisel', tagline: 'shapes the plan into working code' },
    synthesiser: { name: 'Ledger', tagline: 'weighs the evidence and writes the answer' },
    chat: { name: 'Beacon', tagline: 'the fast, first point of contact' },
    researcher: { name: 'Scout', tagline: 'goes out, finds the next marker on the trail' },
    coder: { name: 'Chisel', tagline: 'shapes the plan into working code' }, // agentRunner.js's task.agent uses 'coder', not 'planner' — same persona, same person
};

const DEFAULT_PERSONA = { name: 'Cairn', tagline: 'the assistant itself' };

/**
 * Look up the display persona for an internal role string. Always returns
 * something sensible — an unrecognised role falls back to the top-level
 * assistant identity rather than showing a raw internal string to the user.
 */
export function getPersona(role) {
    if (!role) return DEFAULT_PERSONA;
    return ROLE_PERSONAS[role.toLowerCase()] || DEFAULT_PERSONA;
}

/**
 * Convenience for building the kind of "who's asking" prefix used in
 * approval prompts and transparency logs. Deliberately does NOT change
 * anything about how the request itself is verified or approved — see
 * rule 3 above.
 */
export function personaPrefix(role) {
    const p = getPersona(role);
    return `${p.name}`;
}
