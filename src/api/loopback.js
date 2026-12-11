/**
 * src/api/loopback.js
 * -------------------
 * Is a request's SOCKET PEER the loopback interface? The one thing the auth
 * guard may trust for locality.
 *
 * ── WHY THIS IS ITS OWN MODULE ──────────────────────────────────────────────
 * It is a security primitive, so it is tested directly (`tests/control_plane_auth.test.js`)
 * rather than through a server that must bind a port and spawn daemons to load.
 *
 * ── WHAT IT REPLACED, AND WHY (2026-09-16) ──────────────────────────────────
 * The guard used to accept `req.hostname === 'localhost'` as proof of locality.
 * `req.hostname` is the `Host:` header — caller-controlled — so `Host: localhost`
 * from anywhere on the network was trusted and the session token was skipped.
 * With `POST /api/settings/mcp` spawning an arbitrary command, that was a remote
 * shell behind one header (`docs/CAPABILITY-REVIEW-2026-09-16.md`).
 *
 * A header cannot forge the TCP peer address. This reads only what the kernel
 * reports as the connection's source, matches the whole IPv4 loopback block plus
 * IPv6 loopback, and trusts nothing else — no header, no `req.hostname`, no
 * `Origin`.
 */

/**
 * @param {string} remoteAddress - `socket.remoteAddress`, e.g. "127.0.0.1",
 *   "::1", "::ffff:127.0.0.1". NOT a hostname and NOT a header value.
 * @returns {boolean}
 */
export function isLoopbackPeer(remoteAddress) {
    if (!remoteAddress || typeof remoteAddress !== 'string') return false;
    // Node reports IPv4-mapped IPv6 as `::ffff:127.0.0.1`; compare the IPv4 part.
    const ip = remoteAddress.replace(/^::ffff:/i, '').trim();
    if (ip === '::1') return true;
    // 127.0.0.0/8 — the whole loopback block, each octet 0-255, nothing more.
    const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
    if (!m) return false;
    return m.slice(1).every((o) => Number(o) <= 255);
}
