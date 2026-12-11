/**
 * tests/composer_sees_operator_words.test.js
 * -------------------------------------------
 * The model that writes the answer is shown what the operator actually wrote.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Both reply routes did this:
 *
 *     [...historyMessages, { role: 'user', content: routingPlan.instruction }]
 *
 * `routingPlan.instruction` is the ROUTER'S PARAPHRASE. `chatHistory` is
 * `conv.messages.slice(0, -1)` — the history WITHOUT the current message. So on
 * every conversational turn the answering model never saw a single word the
 * operator wrote: it answered a summary of the question.
 *
 * Anything the paraphrase dropped was gone before any model could answer — "in two
 * sentences", "answer with one word", an exact name, a required format. That is the
 * mechanism by which CAIRN returns a worse answer than the same model gives when
 * asked directly, which is the thing that decides whether anyone keeps using it.
 *
 * ── THE PRINCIPLE WAS ALREADY WRITTEN DOWN ──────────────────────────────────
 * requestIntent.js: "The instruction is a model's paraphrase and can drop the part
 * that matters — that is why #ensureRequestedArtifact regenerates from the
 * operator's own words." And §72.2 is the same lesson: a contract repair produced a
 * schema-valid call that had lost "Bramblewick". The rule was established, honoured
 * in two places, and broken on the most travelled path in the product.
 */

import { buildComposerTurns } from '../src/orchestrator/index.js';

describe('The operator’s words are the user turn', () => {
    test('the final turn is what the operator typed, not the paraphrase', () => {
        const { messages } = buildComposerTurns({
            userMessage: 'In exactly two sentences, what is photosynthesis?',
            instruction: 'Explain photosynthesis to the user.',
        });
        const final = messages[messages.length - 1];
        expect(final.role).toBe('user');
        expect(final.content).toBe('In exactly two sentences, what is photosynthesis?');
    });

    test('a constraint the paraphrase dropped survives — this IS the defect', () => {
        // The router's instruction here is a perfectly reasonable summary that has
        // silently thrown away the only part the operator will judge the answer on.
        const { messages } = buildComposerTurns({
            userMessage: 'Answer with one word only: what is the capital of France?',
            instruction: 'Tell the user the capital of France.',
        });
        expect(messages[messages.length - 1].content).toMatch(/one word only/i);
    });

    test('history is preserved and the operator’s turn comes last', () => {
        const history = [
            { role: 'user', content: 'my codename is Bramblewick' },
            { role: 'assistant', content: 'Noted.' },
        ];
        const { messages } = buildComposerTurns({
            userMessage: 'what is my codename?',
            instruction: 'Recall the codename.',
            historyMessages: history,
        });
        expect(messages).toHaveLength(3);
        expect(messages[0]).toEqual(history[0]);
        expect(messages[2].content).toBe('what is my codename?');
    });
});

describe('The instruction is kept, but as CAIRN’s note rather than the user’s words', () => {
    test('it goes to the system prompt, labelled, and says the operator wins', () => {
        // Not discarded: it carries the router's reading of what kind of answer is
        // wanted. But it is CAIRN's note to itself, and conflating that with what
        // the operator said is exactly what caused the defect.
        const { systemPrompt } = buildComposerTurns({
            userMessage: 'what is 17 x 23?',
            instruction: 'Do the arithmetic and give the number.',
            systemPrompt: 'BASE PROMPT.',
        });
        expect(systemPrompt).toContain('BASE PROMPT.');
        expect(systemPrompt).toContain('Do the arithmetic and give the number.');
        expect(systemPrompt).toMatch(/not the user's words/i);
        expect(systemPrompt).toMatch(/THEIR MESSAGE WINS/);
    });

    test('the instruction never appears as a user turn', () => {
        const { messages } = buildComposerTurns({
            userMessage: 'hello',
            instruction: 'Greet the user warmly.',
        });
        expect(messages.some((m) => m.content === 'Greet the user warmly.')).toBe(false);
    });

    test('no instruction means no guidance block appended', () => {
        const { systemPrompt } = buildComposerTurns({
            userMessage: 'hello',
            instruction: '',
            systemPrompt: 'BASE.',
        });
        expect(systemPrompt).toBe('BASE.');
    });
});

describe('Turns with no operator words', () => {
    test('a turn with no user message falls back to the instruction', () => {
        // Real case, not defensive padding: a scheduled task or a daemon follow-up
        // has no operator message behind it, and the instruction is genuinely all
        // there is. An empty user turn would be worse than the paraphrase.
        const { messages, systemPrompt } = buildComposerTurns({
            userMessage: '',
            instruction: 'Report the results of the overnight scan.',
            systemPrompt: 'BASE.',
        });
        expect(messages[messages.length - 1].content).toBe('Report the results of the overnight scan.');
        // And no "their message wins" guidance, because there is no message to win.
        expect(systemPrompt).toBe('BASE.');
    });

    test('whitespace-only is treated as absent, not as a question', () => {
        const { messages } = buildComposerTurns({
            userMessage: '   \n  ',
            instruction: 'Do the thing.',
        });
        expect(messages[messages.length - 1].content).toBe('Do the thing.');
    });
});
