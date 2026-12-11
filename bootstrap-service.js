/**
 * bootstrap-service.js — CAIRN Headless Service Engine Entry Point
 *
 * Runs as a pure background Node.js process without GUI/Electron dependencies.
 * Designed for:
 *   - OS Native Services (Windows Service via NSSM, Linux systemd, macOS launchd)
 *   - Headless Workstations
 *   - Docker Containers & Kubernetes Enterprise Clusters
 */

import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import fsSync from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VAULT_DIR = process.env.CAIRN_VAULT_DIR || path.join(__dirname, 'vault');
const CONFIG_PATH = path.join(VAULT_DIR, 'agent_config.json');

async function ensureServiceConfig() {
    try {
        await fs.mkdir(VAULT_DIR, { recursive: true });
        if (!fsSync.existsSync(CONFIG_PATH)) {
            const defaultConfig = {
                agentName: process.env.CAIRN_AGENT_NAME || 'CAIRN Service Engine',
                ownerName: process.env.CAIRN_OWNER_NAME || 'Enterprise Headless Cluster',
                mode: 'service',
                createdAt: new Date().toISOString()
            };
            await fs.writeFile(CONFIG_PATH, JSON.stringify(defaultConfig, null, 2), 'utf8');
            console.log('[Service Engine] Generated default service configuration.');
        }
    } catch (err) {
        console.error('[Service Engine] Error setting up vault configuration:', err.message);
    }
}

async function startHeadlessEngine() {
    console.log('=====================================================');
    console.log(' CAIRN V2 -- Enterprise Headless Background Service ');
    console.log('=====================================================');

    await ensureServiceConfig();

    console.log('[Service Engine] Booting Express API & Orchestrator...');

    // Boot Express API Server
    try {
        await import('./src/api/server.js');
        console.log('[Service Engine] Express API Server initialized on port 3000.');
    } catch (err) {
        console.error('[Service Engine Fatal] Failed to launch server:', err);
        process.exit(1);
    }
}

// Graceful shutdown handling for OS service managers (NSSM / systemd / SIGTERM)
function handleShutdown(signal) {
    console.log(`[Service Engine] Received ${signal}. Shutting down gracefully...`);
    process.exit(0);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));

startHeadlessEngine().catch(err => {
    console.error('[Service Engine Fatal] Unhandled error during service startup:', err);
    process.exit(1);
});
