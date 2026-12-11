// tools/cairn-metrics/server.js
// Standalone zero-dependency local server for CAIRN Sovereign Metrics Monitor

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { harvestCairnMetrics } from './fetch-metrics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const LATEST_FILE = path.join(DATA_DIR, 'cairn-metrics-latest.json');
const HISTORY_FILE = path.join(DATA_DIR, 'cairn-metrics-history.json');

const PORT = process.env.PORT || 4242;

async function handleApiMetrics(req, res, url) {
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const customToken = req.headers['x-github-token'];

    let snapshot = null;
    let history = null;

    if (!forceRefresh) {
        try {
            const rawLatest = await fs.readFile(LATEST_FILE, 'utf8');
            const rawHistory = await fs.readFile(HISTORY_FILE, 'utf8');
            snapshot = JSON.parse(rawLatest);
            history = JSON.parse(rawHistory);
        } catch {
            // Fall through to live harvest
        }
    }

    if (!snapshot || forceRefresh) {
        try {
            const result = await harvestCairnMetrics({ token: customToken });
            snapshot = result.snapshot;
            history = result.history;
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
            return;
        }
    }

    res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ snapshot, history }));
}

async function handleApiHistory(req, res) {
    try {
        const rawHistory = await fs.readFile(HISTORY_FILE, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(rawHistory);
    } catch (err) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No history database found. Run a harvest first.' }));
    }
}

const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, x-github-token',
        });
        res.end();
        return;
    }

    if (pathname === '/api/metrics') {
        return handleApiMetrics(req, res, parsedUrl);
    }

    if (pathname === '/api/history') {
        return handleApiHistory(req, res);
    }

    // Serve static files
    let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);

    try {
        const stat = await fs.stat(filePath);
        if (stat.isDirectory()) {
            filePath = path.join(filePath, 'index.html');
        }
        const content = await fs.readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css',
            '.js': 'application/javascript',
            '.json': 'application/json',
            '.png': 'image/png',
            '.svg': 'image/svg+xml',
        };

        res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
        res.end(content);
    } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
    }
});

server.listen(PORT, () => {
    console.log('\n=============================================================');
    console.log(`  CAIRN Sovereign Distribution Monitor is active!`);
    console.log(`  URL: http://localhost:${PORT}`);
    console.log('=============================================================\n');
});
