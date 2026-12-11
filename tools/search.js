/**
 * search.js
 * ---------
 * Web search for CAIRN using a reliable headless Puppeteer scraper on DuckDuckGo.
 *
 * Also provides:
 * extractWebPage(url) — fetch a URL and return clean plain text
 */

import puppeteer from 'puppeteer';
import { load as cheerioLoad } from 'cheerio';
import { NodeHtmlMarkdown } from 'node-html-markdown';

const RESULT_LIMIT = 5;

// ── Formatters ────────────────────────────────────────────────────────────────

function formatResults(results, source) {
    if (!results || results.length === 0) return null;
    const lines = results.map(
        (r) => `TITLE: ${r.title}\nURL: ${r.url}\nSUMMARY: ${r.snippet || r.description || '(no summary)'}`,
    );
    return {
        text: lines.join('\n\n---\n\n'),
        source,
        count: results.length,
        urls: results.map((r) => r.url),
    };
}

// ── Native Fetch Bing/DDG Scraper ──────────────────────────────────────────────

async function searchNativeDDG(query) {
    try {
        let html = '';
        let sourceName = 'Native Fetch (DuckDuckGo Lite)';

        try {
            const response = await fetch('https://lite.duckduckgo.com/lite/', {
                method: 'POST',
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                },
                body: 'q=' + encodeURIComponent(query),
                signal: AbortSignal.timeout(8000),
            });
            if (response.ok) html = await response.text();
        } catch {
            // Lite POST failed or timed out, fall through to html endpoint fallback below
        }

        if (!html || !html.includes('result-link')) {
            try {
                const response = await fetch(
                    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
                    {
                        headers: {
                            'User-Agent':
                                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                            'Accept-Language': 'en-US,en;q=0.9',
                        },
                        signal: AbortSignal.timeout(8000),
                    },
                );
                if (response.ok) {
                    html = await response.text();
                    sourceName = 'Native Fetch (DuckDuckGo HTML)';
                }
            } catch {
                // Secondary endpoint fallback failed
            }
        }

        if (!html) throw new Error('DuckDuckGo search endpoints unreachable');

        const $ = cheerioLoad(html);
        const results = [];

        // Selector set 1: DDG Lite (.result-snippet)
        $('.result-snippet').each((i, el) => {
            if (results.length >= RESULT_LIMIT) return;
            const snippet = $(el).text().trim();
            const prevRow = $(el).parent().prev();
            const titleEl = prevRow.find('.result-link').first();

            if (titleEl.length) {
                let url = titleEl.attr('href') || '';
                if (url.includes('duckduckgo.com/y.js') || url.startsWith('/y.js')) return;

                if (url.includes('uddg=')) {
                    try {
                        url = decodeURIComponent(url.split('uddg=')[1].split('&')[0]);
                    } catch {}
                }

                results.push({
                    title: titleEl.text().trim(),
                    url: url,
                    snippet: snippet,
                });
            }
        });

        // Selector set 2: DDG HTML (.result__body)
        if (results.length === 0) {
            $('.result__body').each((i, el) => {
                if (results.length >= RESULT_LIMIT) return;
                const titleEl = $(el).find('.result__title a').first();
                const snippetEl = $(el).find('.result__snippet').first();

                if (titleEl.length) {
                    let url = titleEl.attr('href') || '';
                    if (url.includes('uddg=')) {
                        try {
                            url = decodeURIComponent(url.split('uddg=')[1].split('&')[0]);
                        } catch {}
                    }
                    results.push({
                        title: titleEl.text().trim(),
                        url: url,
                        snippet: snippetEl.text().trim() || '(no summary)',
                    });
                }
            });
        }

        if (!results || results.length === 0) throw new Error('Native DDG returned no results');

        return formatResults(results, sourceName);
    } catch (err) {
        throw new Error(`DDG Scraper failed: ${err.message}`);
    }
}

// ── Primary Export: searchWeb ─────────────────────────────────────────────────

/**
 * Search the web using a native fetch DDG scraper.
 * Returns a formatted string suitable for injection into an LLM context,
 * enriched with the full text of the top result.
 */
export async function searchWeb(query) {
    console.log(`[SEARCH] Executing DuckDuckGo search for query: "${query}"`);
    let result = null;

    try {
        result = await searchNativeDDG(query);
    } catch (e) {
        console.warn(`[SEARCH] Native DDG failed: ${e.message}. Falling back to Headless Google Search...`);
        try {
            const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
            const page = await browser.newPage();
            // Inject consent cookie to bypass Google popups
            await page.setCookie({
                name: 'CONSENT',
                value: 'YES+cb.20210418-17-p0.en+FX+381',
                domain: '.google.com',
            });

            await page.goto(`https://www.google.com/search?q=${encodeURIComponent(query)}`, {
                waitUntil: 'networkidle2',
            });
            const text = await page.evaluate(() => document.body.innerText);
            await browser.close();

            // Clean up the text to a readable length
            const cleanText = text
                .replace(/[\r\n]+/g, '\n')
                .replace(/\s{2,}/g, ' ')
                .substring(0, 4000);
            return `Web Search Results for "${query}" (via Headless Google Search Fallback):\n\nURL Source: Web Search (Headless Fallback)\nPublished Time: Unknown\n\n${cleanText}\n\n--- HINT FOR AI ---\nIf the text above does not contain the answer, DO NOT give up. Extract specific URLs or try a shorter, keyword-focused query.`;
        } catch (puppeteerErr) {
            console.warn(`[SEARCH] Puppeteer fallback failed: ${puppeteerErr.message}`);
        }
    }

    if (result && result.count > 0) {
        console.log(`[SEARCH] Got ${result.count} results via ${result.source}`);

        let enrichedContent = '';
        if (result.urls && result.urls.length > 0) {
            const topUrl = result.urls[0];
            console.log(`[SEARCH] Enriching results by extracting: ${topUrl}`);
            try {
                const pageText = await extractWebPage(topUrl);
                enrichedContent = `\n\n--- ENRICHED CONTENT FROM TOP RESULT (${topUrl}) ---\n\n${pageText}`;
            } catch (err) {
                console.warn(`[SEARCH] Failed to enrich with ${topUrl}: ${err.message}`);
            }
        }

        const hint = `--- HINT FOR AI ---\nIf the extracted text or snippets below do not contain the answer, DO NOT give up. Use the 'web_extract' tool on one of the other URLs provided, or use 'search_web' again with a different, more specific query.\n\n`;
        return `${hint}Web Search Results for "${query}" (via ${result.source}):\n\n${result.text}${enrichedContent}`;
    }

    return 'All web search providers failed. Try a shorter, keyword-only search query (e.g. "NVIDIA stock price").';
}

// ── Web Page Extraction ───────────────────────────────────────────────────────

/**
 * Fetch a URL and return a clean, markdown representation of the main content.
 * Fallback to naive text stripping if standard selectors fail.
 */
export async function extractWebPage(url) {
    console.log(`   [EXTRACT] Fetching URL via Jina Reader: ${url}`);
    try {
        const jinaUrl = `https://r.jina.ai/${url}`;
        const res = await fetch(jinaUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CAIRN/1.0)' },
            signal: AbortSignal.timeout(15000),
        });

        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        let markdown = await res.text();

        // Hard cap at ~32k chars (rough context limit protection)
        if (markdown.length > 32000) {
            markdown = markdown.substring(0, 32000) + '\n\n... [TRUNCATED]';
        }

        return markdown || 'No readable text could be extracted from this page.';
    } catch (e) {
        console.warn(`   [EXTRACT] Failed fetching ${url}: ${e.message}`);
        return `Failed to read page content: ${e.message}`;
    }
}
