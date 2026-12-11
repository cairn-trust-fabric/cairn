/**
 * Extracts and formats citations deterministically from tool output containing Jina Reader frontmatter.
 */
export function extractCitations(text) {
    if (!text || typeof text !== 'string') return '';

    const urlMatch = text.match(/URL Source:\s*([^\n]+)/i);
    const dateMatch = text.match(/Published Time:\s*([^\n]+)/i);

    if (urlMatch) {
        const url = urlMatch[1].trim();
        const date = dateMatch ? dateMatch[1].trim() : 'Unknown';
        return `> Source: ${url}\n> Published: ${date}\n\n`;
    }

    return '';
}

/**
 * Scans an agent's conversational history for any tool outputs that contain citations,
 * and aggregates them into a single citation block.
 */
export function aggregateHistoryCitations(history) {
    const citations = new Set();
    for (const msg of history) {
        if (
            msg.role === 'tool' ||
            (msg.role === 'user' &&
                typeof msg.content === 'string' &&
                msg.content.startsWith('Tool observation:'))
        ) {
            const chunk = extractCitations(msg.content);
            if (chunk) {
                citations.add(chunk);
            }
        }
    }

    if (citations.size > 0) {
        return Array.from(citations).join('') + '\n';
    }
    return '';
}
