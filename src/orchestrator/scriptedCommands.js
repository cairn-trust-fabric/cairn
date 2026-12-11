/**
 * src/orchestrator/scriptedCommands.js
 * -------------------------------------
 * The phrases CAIRN tells the operator to say, and the handlers that answer them.
 * One definition, used for both. That is the entire point of this file.
 *
 * WHAT WENT WRONG. The opening message ended with:
 *
 *     Or just ask me for something. Say "status" any time for the full picture.
 *
 * The operator said "status". The reply was:
 *
 *     I cannot provide information or guidance on illegal or harmful activities,
 *     including storing personal data without proper authorization.
 *
 * Nothing was broken in the sense of throwing. `status` went to the routing model
 * like any other message, and a small local model handed a single bare noun with
 * no context produced a safety refusal instead of a routing decision. The product
 * had promised an answer and then asked a language model whether to give one.
 *
 * THE RULE THIS FILE ENFORCES. If CAIRN instructs the operator to say a specific
 * phrase, that phrase MUST resolve deterministically. Not "usually route
 * correctly" — resolve, with no model in the loop and therefore nothing to
 * refuse, hallucinate, or reword. An invitation the product prints is a promise
 * the product makes; inference is not an acceptable way to keep it.
 *
 * The second failure mode this guards is drift. The invitation lived in
 * firstRunGuide.js and the routing rule lived in the orchestrator prompt, so
 * editing either one silently broke the pairing. Both now read from the list
 * below, and `tests/scripted_commands.test.js` fails if an invitation exists with
 * no handler.
 *
 * WHAT DOES NOT BELONG HERE. This is not a general command parser and must not
 * grow into one. The only entries permitted are phrases CAIRN itself puts in the
 * operator's mouth. Anything the operator thought of on their own goes through
 * normal routing, where a model deciding what they meant is the correct
 * behaviour.
 *
 * WHERE THE LINE FALLS, AND WHAT IS STILL EXPOSED. A deterministic handler is
 * right when the promise is to REPORT something the machine already knows —
 * status, housekeeping, a stored assessment. It is wrong when the promise is to
 * DO something open-ended, because that genuinely needs planning. The first
 * greeting still says "Tell me to set everything up and I will work through these
 * in order", which cannot be a table entry: it is a multi-step agentic request
 * and the planner is the correct handler for it.
 *
 * That phrase is therefore covered more weakly than the ones below — by a worked
 * example in the routing prompt rather than by a guarantee. It is a smaller risk
 * than "status" was, since it is a full sentence with clear intent rather than a
 * bare noun, but it is not zero, and calling it fixed would overstate what this
 * module does.
 */

/**
 * ─── SLASH COMMANDS, ADDED 2026-08-16 ───────────────────────────────────────
 *
 * A `/command` is this module's own rule taken to its conclusion, and it is
 * SAFER than the natural phrases above rather than a relaxation of them.
 *
 * The regexes below exist to catch an invited phrase without hijacking ordinary
 * sentences — "status" is a command, "what is the status of the download" is a
 * question — which is why they are anchored and why `matchScriptedCommand`
 * refuses anything over 40 characters. A leading `/` removes that whole class of
 * ambiguity: nobody types `/status` by accident in the middle of a thought.
 *
 * It also closes the drift the module was built to prevent. The `/` menu is
 * generated FROM this table, so the list a user is shown and the list that has
 * handlers are the same list by construction — not two files that have to be
 * kept in step.
 *
 * WHAT STILL DOES NOT BELONG HERE. The rule above is unchanged: a deterministic
 * handler is right when the promise is to REPORT something the machine already
 * knows, and wrong when the promise is to DO something open-ended. "Set
 * everything up" is a multi-step agentic request and stays with the planner.
 *
 * THE FAILURE THIS MUST NOT REINTRODUCE. An unrecognised `/foo` must be REFUSED,
 * not passed to the router. Falling through would hand a small local model a
 * bare token with no context — which is precisely the input that produced the
 * safety refusal this file was written about. `isSlashAttempt` exists for that.
 */

/**
 * @typedef {object} ScriptedCommand
 * @property {string}   id          Stable identifier, referenced by firstRunGuide.
 * @property {string}   [slash]     The `/name` form. Listed in `/help` and the menu.
 * @property {string}   [say]       A natural phrase CAIRN invites, where it invites one.
 * @property {RegExp}   [match]     What counts as the operator saying that phrase.
 * @property {string}   [tool]      Tool to run. Its output is returned verbatim.
 * @property {object}   [args]      Arguments for that tool.
 * @property {string}   [client]    A UI-only action, handled in the browser (no tool, no model).
 * @property {string}   summary     One line, shown in the `/` menu and in `/help`.
 * @property {string}   describes   Human-readable purpose, used in test failure output.
 */

/** @type {ScriptedCommand[]} */
export const SCRIPTED_COMMANDS = [
    {
        id: 'status',
        slash: '/status',
        say: 'status',
        // Anchored and whole-message on purpose. "status" alone is a command; "what
        // is the status of the download" is a question and belongs to the router.
        // Matching loosely here would hijack ordinary sentences, which is a worse
        // failure than the one being fixed.
        match: /^\s*(status|full status|cairn status|show (me )?(my |the )?status|what.?s my status)\s*[.!?]*$/i,
        tool: 'cairn_status',
        args: { section: 'all' },
        summary: 'The full configuration picture',
        describes: 'the full configuration picture',
    },
    {
        id: 'capabilities',
        slash: '/whatcanyoudo',
        say: 'what can you do',
        // ── THE INVITATION THAT WAS ANSWERED BY A MODEL ─────────────────────
        // "What can you do?" has been the FIRST starter suggestion in the first
        // greeting since it was written, and became a one-click chip in 2.2.1.
        // It had no handler, so it went to the router, and on 2026-08-17 it came
        // back: "I am CAIRN Trust Fabric, and I am a large language model ... I
        // am currently under development ... I have been granted an OEM license."
        //
        // A wrong description of what the product IS, produced by the product's
        // own suggested opening question. (The OEM licence line was actually
        // correct — this machine holds one — which makes it worse rather than
        // better: nothing constrained which parts were grounded, so a reply that
        // is partly true reads as wholly authoritative.) This module exists for
        // exactly that: `status` once returned a safety refusal, and
        // the rule written then was that a phrase CAIRN tells the operator to
        // say MUST resolve deterministically.
        //
        // The regex is anchored and whole-message. "what can you do about the
        // failing test" is a question for the router and must stay one.
        match: /^\s*(what can you do|what can i do with you|what are you|who are you|what do you do)\s*[.!?]*$/i,
        tool: 'cairn_status',
        args: { section: 'capabilities' },
        summary: 'What CAIRN is, and what it can do on this machine',
        describes: 'what CAIRN is and can do',
    },
    {
        id: 'assessment',
        slash: '/assess',
        say: 'run the assessment',
        match: /^\s*(run|start|kick off)( the| a)? (sota )?(fleet )?assessment\s*[.!?]*$/i,
        tool: 'run_fleet_assessment',
        args: {},
        summary: 'Check the model fleet against what is available now',
        describes: 'the SOTA fleet assessment',
    },
    {
        id: 'housekeeping',
        slash: '/health',
        say: 'does anything need attention',
        match: /^\s*(does anything need attention|anything need attention|is anything wrong|housekeeping)\s*[.!?]*$/i,
        tool: 'cairn_status',
        args: { section: 'housekeeping' },
        summary: 'Anything that needs attention',
        describes: 'measured housekeeping findings',
    },

    // ── Measured state ──────────────────────────────────────────────────────
    // Every one of these REPORTS something already known. None of them asks a
    // model anything, so none of them can refuse, hedge or invent.
    {
        id: 'privacy',
        slash: '/privacy',
        tool: 'cairn_status',
        args: { section: 'privacy' },
        summary: 'What actually leaves this machine',
        describes: 'the measured privacy posture',
    },
    {
        id: 'spend',
        slash: '/spend',
        tool: 'cairn_status',
        args: { section: 'spend' },
        summary: 'Cloud spend today and this month, against your caps',
        describes: 'metered cloud spend',
    },
    {
        id: 'models',
        slash: '/models',
        tool: 'cairn_status',
        args: { section: 'pillars' },
        summary: 'Which model backs each pillar',
        describes: 'the pillar model assignments',
    },
    {
        id: 'verification',
        slash: '/verify',
        tool: 'cairn_status',
        args: { section: 'verification' },
        summary: 'What CAIRN can execute and what it can check',
        describes: 'measured verification capability',
    },
    {
        id: 'routing',
        slash: '/routing',
        tool: 'cairn_status',
        args: { section: 'routing' },
        summary: 'What CAIRN has measured about its own models',
        describes: 'Tier 2 routing evidence',
    },
    {
        id: 'skills',
        slash: '/skills',
        tool: 'cairn_status',
        args: { section: 'skills' },
        summary: 'Work CAIRN has proven and can reuse',
        describes: 'the induced skill library',
    },
    {
        id: 'version',
        slash: '/version',
        tool: 'cairn_status',
        args: { section: 'version' },
        summary: 'Which build this is',
        describes: 'the build identity',
    },

    // ── Client-side actions ─────────────────────────────────────────────────
    // Handled in the browser. No tool, no model, no round trip — which is the
    // point: these are the ones that must work even when nothing else does.
    {
        id: 'audit',
        slash: '/audit',
        client: 'open-audit',
        summary: 'Open the audit trace',
        describes: 'the audit trace panel',
    },
    {
        id: 'trust',
        slash: '/trust',
        client: 'open-trust',
        summary: 'Open Trust & Audit',
        describes: 'the Trust & Audit view',
    },
    {
        id: 'new',
        slash: '/new',
        client: 'new-chat',
        summary: 'Start a new conversation',
        describes: 'a new conversation',
    },
    {
        id: 'clear',
        slash: '/clear',
        client: 'clear-chat',
        summary: 'Clear this conversation',
        describes: 'clearing the conversation',
    },
    {
        id: 'help',
        slash: '/help',
        client: 'help',
        summary: 'List every command',
        describes: 'the command list',
    },
];

const BY_ID = new Map(SCRIPTED_COMMANDS.map((c) => [c.id, c]));

/**
 * The phrase to print when inviting the operator to use a scripted command.
 *
 * Callers MUST use this rather than writing the phrase inline. Throwing on an
 * unknown id is deliberate: a typo should break the greeting at startup, loudly,
 * rather than print an invitation that nothing answers.
 */
export function invitation(id) {
    const cmd = BY_ID.get(id);
    if (!cmd) {
        throw new Error(
            `scriptedCommands: no command with id '${id}'. An invitation must not be printed ` +
                `for a phrase that has no handler — that is the defect this module exists to prevent.`,
        );
    }
    return cmd.say;
}

/**
 * Does this message match a phrase CAIRN told the operator to say?
 *
 * @returns {ScriptedCommand|null} null means "not scripted, route it normally".
 */
export function matchScriptedCommand(text) {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed) return null;

    // A slash command is unambiguous, so it is matched first and is not subject
    // to the length guard below — that guard exists to stop a natural phrase
    // hijacking a long sentence, and `/status` cannot appear mid-thought.
    const slash = matchSlashCommand(trimmed);
    if (slash) return slash;

    // Guard against a long message that merely happens to start with a keyword.
    // Scripted commands are short by construction.
    if (trimmed.length > 40) return null;

    for (const cmd of SCRIPTED_COMMANDS) {
        if (cmd.match && cmd.match.test(trimmed)) return cmd;
    }
    return null;
}

/** All commands that have a `/name`, in the order they should be listed. */
export const SLASH_COMMANDS = SCRIPTED_COMMANDS.filter((c) => c.slash);

const BY_SLASH = new Map(SLASH_COMMANDS.map((c) => [c.slash.toLowerCase(), c]));

/**
 * Is this message an attempt at a slash command?
 *
 * True for `/anything`, including commands that do not exist. That is the whole
 * point: the caller must be able to tell "`/statuss` is a typo" from "this is
 * ordinary prose", so a mistyped command can be REFUSED rather than handed to
 * the router. Falling through would give a small local model a bare token with
 * no context — the exact input that produced the safety refusal this file was
 * written about.
 */
export function isSlashAttempt(text) {
    return typeof text === 'string' && /^\s*\/[a-z0-9]/i.test(text);
}

/** `/status` -> its command, or null when no such command exists. */
export function matchSlashCommand(text) {
    if (typeof text !== 'string') return null;
    // First token only. Arguments are not supported yet, and silently ignoring
    // them would be worse than not offering them — a user typing `/models qwen`
    // would get an unfiltered list and no indication their filter was dropped.
    const m = /^\s*(\/[a-z0-9-]+)\s*$/i.exec(text.trim());
    if (!m) return null;
    return BY_SLASH.get(m[1].toLowerCase()) || null;
}

/**
 * The refusal for an unrecognised slash command.
 *
 * Names the nearest match where there is an obvious one, because the most likely
 * cause is a typo and "no such command" alone makes the user hunt.
 */
export function unknownSlashResponse(text) {
    const typed = String(text || '')
        .trim()
        .split(/\s+/)[0];
    const bare = typed.replace(/^\//, '').toLowerCase();
    const near = SLASH_COMMANDS.map((c) => c.slash).find(
        (s) => s.slice(1).startsWith(bare.slice(0, 3)) || bare.startsWith(s.slice(1, 4)),
    );
    return (
        `\`${typed}\` is not a command.` +
        (near ? ` Did you mean \`${near}\`?` : '') +
        `\n\nType \`/help\` to see every command, or ask me in plain English — anything that is not a command goes to the usual routing.`
    );
}

/** The `/help` output, generated from the table so it cannot list a dead command. */
export function helpText() {
    const width = Math.max(...SLASH_COMMANDS.map((c) => c.slash.length));
    const lines = SLASH_COMMANDS.map((c) => `  ${c.slash.padEnd(width)}  ${c.summary}`);
    return (
        `Commands\n\n${lines.join('\n')}\n\n` +
        `Everything else you type is read as a request and routed normally. ` +
        `Commands are answered directly — no model is asked, so they cannot be misread.`
    );
}
