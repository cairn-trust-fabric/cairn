import fs from 'fs/promises';
import path from 'path';
import { ROOT_DIR, VAULT_DIR, OWNER_NAME, MODEL_REGISTRY } from '../config/index.js';
import { searchWeb } from '../src/tools/search.js';
import { runLocalModel, getBestModelForCapability } from '../src/fleet/index.js';

async function runTracker() {
    console.log(`[INTEREST TRACKER] Daemon started.`);
    try {
        const safeName = (OWNER_NAME || 'user').replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
        const memPath = path.join(VAULT_DIR, `${safeName}.md`);

        let memory = '';
        try {
            memory = await fs.readFile(memPath, 'utf8');
        } catch {
            console.log(`[INTEREST TRACKER] Memory file not found. Exiting.`);
            return;
        }

        if (memory.trim().length < 20) {
            console.log(`[INTEREST TRACKER] Memory too sparse to track interests. Exiting.`);
            return;
        }

        const model =
            getBestModelForCapability('reasoning') ||
            getBestModelForCapability('general') ||
            Object.keys(MODEL_REGISTRY)[0];
        if (!model) {
            console.log(`[INTEREST TRACKER] No models available.`);
            return;
        }

        console.log(`[INTEREST TRACKER] Using ${model} to analyze interests...`);

        const queryPrompt = `You are a background research assistant. Look at the user's memory and identify 1 to 2 very specific topics they are interested in (like sports teams, hobbies, specific people).
Generate a JSON array of string search queries to find the LATEST news about those topics.
Return ONLY the raw JSON array. Examples: ["F1 latest news", "Arsenal match results"].
Memory:
${memory}

JSON Array:`;

        const queryRes = await runLocalModel(model, [{ role: 'user', content: queryPrompt }]);
        let queries = [];
        try {
            const jsonStr = queryRes
                .replace(/```json/g, '')
                .replace(/```/g, '')
                .trim();
            queries = JSON.parse(jsonStr);
        } catch (e) {
            console.log(`[INTEREST TRACKER] Failed to parse queries: ${queryRes}`);
            return;
        }

        if (!Array.isArray(queries) || queries.length === 0) {
            console.log(`[INTEREST TRACKER] No active interests identified.`);
            return;
        }

        console.log(`[INTEREST TRACKER] Searching for: ${queries.join(', ')}`);

        let combinedNews = '';
        for (const query of queries.slice(0, 2)) {
            console.log(`[INTEREST TRACKER] Executing search: ${query}`);
            const result = await searchWeb(query);
            combinedNews += `\n\n--- News for ${query} ---\n${result.substring(0, 2000)}`;
        }

        const summaryPrompt = `You are a background research assistant preparing a daily briefing context for Cairn to read at startup.
Read the following raw news snippets based on the user's interests.
Summarise the most exciting, relevant, and very recent updates into a short context block (3-4 sentences). 
Write it neutrally as facts that Cairn can use. (e.g. "Kimi Antonelli won the F1 race at Silverstone yesterday.").

RAW NEWS:
${combinedNews}

Summary Context:`;

        const briefing = await runLocalModel(model, [{ role: 'user', content: summaryPrompt }]);

        await fs.writeFile(path.join(VAULT_DIR, 'daily_briefing.txt'), briefing.trim(), 'utf8');

        console.log(`[INTEREST TRACKER] Daily briefing updated successfully.`);
    } catch (err) {
        console.error(`[INTEREST TRACKER] Error:`, err);
    }
}

runTracker();

setInterval(
    () => {
        runTracker();
    },
    6 * 60 * 60 * 1000,
);
