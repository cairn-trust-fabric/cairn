/**
 * src/server-entry.js
 * -------------------
 * Standalone Headless Server Entry Point for CAIRN Trust Fabric (Model 2 Deployment).
 * Runs purely in Node.js (no Electron shell / Chromium dependencies required).
 *
 * Allows hosting CAIRN on a dedicated GPU server or container, serving web browser
 * clients across the enterprise network.
 */

import { PORT, BIND_HOST } from '../config/index.js';
import { closeServer } from './api/server.js';
import { killAllDaemons } from './daemon/manager.js';
// Forwards are child processes CAIRN spawned. Leaving them behind on exit would
// leak an ssh per restart and hold the local port against the next start.
import { closeAllTunnels } from './fleet/sshTunnel.js';

const boundToLoopback = BIND_HOST === '127.0.0.1' || BIND_HOST === '::1';

console.log('====================================================================');
console.log(' CAIRN TRUST FABRIC — HEADLESS SERVER ENGINE');
console.log('====================================================================');
console.log(' Mode: Standalone Server (Browser Client Hub)');
console.log(' HTTP Port:  ' + PORT);
console.log(' Endpoint: http://' + BIND_HOST + ':' + PORT);
if (boundToLoopback) {
    // This entry point exists to serve clients across a network, but it will not
    // expose the port until told to — secure by default. The control plane is a
    // remote shell if it is reachable and the token leaks, so exposure is a
    // deliberate act, not the consequence of choosing the headless binary.
    console.log(' Reach:  local only. To serve other hosts, set CAIRN_BIND_HOST=0.0.0.0');
    console.log('         (the session token then gates every non-loopback request).');
}
console.log('====================================================================');

let shuttingDown = false;
async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[Server] Received ' + signal + '. Initiating clean shutdown...');
    try {
        closeAllTunnels();
        closeServer();
    } catch (err) {
        console.error('[Server] Error closing server:', err.message);
    }
    try {
        killAllDaemons();
    } catch (err) {
        console.error('[Server] Error shutting down daemons:', err.message);
    }
    console.log('[Server] Shutdown complete.');
    process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
    console.error('[Server] Uncaught Exception:', err);
});
