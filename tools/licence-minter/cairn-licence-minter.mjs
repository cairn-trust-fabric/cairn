#!/usr/bin/env node
/**
 * CAIRN Licence Minter — standalone
 * ==================================
 * Mints signed CAIRN licences on the machine that holds the issuer private key,
 * without needing the CAIRN repository, an npm install, or a network.
 *
 * ── WHY STANDALONE IS THE POINT, NOT A CONVENIENCE ──────────────────────────
 *
 * The issuer private key is the one secret in this product whose loss cannot be
 * repaired: anybody holding it can mint any edition, for anyone, for ever.
 * `licenseManager.js` already refuses to sign in a packaged build for that
 * reason, and `docs/CLAIMS.md` records that the key never belongs on a customer
 * machine.
 *
 * The natural consequence is that it should not have to live on a development
 * checkout either. This file is the whole application — **node built-ins only,
 * no dependencies, no install step** — so the key can sit on a machine that has
 * nothing else on it.
 *
 * ── THE DUPLICATION IS DELIBERATE AND MECHANICALLY CHECKED ──────────────────
 *
 * Being standalone means carrying its own copy of two things CAIRN also has: the
 * canonicalisation a signature is computed over, and the list of editions that
 * may be issued. **Two implementations of one rule is the defect this codebase
 * has hit in the fleet table, in `detectLanguage`, in the model advisor, in the
 * version string and in the ledger actor.**
 *
 * So the copies are not trusted to stay in step by anybody remembering.
 * `tests/licence_minter_agrees.test.js` in the main repository asserts that this
 * file's canonical output is byte-identical to `licenseManager.js`'s across a
 * spread of payloads, that its edition list matches `SELLABLE_EDITIONS`, and
 * that a licence minted here verifies with the shipped verifier. If they drift,
 * that test fails — which is the only form of "kept in step" worth having.
 *
 * ── WHAT IT REFUSES TO DO ───────────────────────────────────────────────────
 *
 *   - **Mint an edition that is not sellable.** On 2026-08-23 the live mint
 *     endpoint was probed with `edition: "banana"`. It signed it, saved it, and
 *     reported `valid: true` — because the inspector checks the SIGNATURE, not
 *     whether the edition means anything. At the customer site it would have
 *     fallen back to Community. **A typo in one field produced a
 *     cryptographically valid licence that silently granted nothing.**
 *   - **Mint a retired edition.** Honoured where held; never issued anew.
 *   - **Take the private key as an argument.** A path on a command line lands in
 *     a shell history; a key VALUE lands in the process table, where every other
 *     user on the machine can read it.
 *   - **Bind anything but loopback**, and it says so at startup rather than
 *     leaving you to check.
 *   - **Write a licence it has not verified.** Signed, then checked against the
 *     public half before it touches the disk.
 *
 * ── USAGE ───────────────────────────────────────────────────────────────────
 *
 *   node cairn-licence-minter.mjs --serve
 *       A local console at http://127.0.0.1:7801 for repeated issuing.
 *
 *   node cairn-licence-minter.mjs --licensee "Acme Ltd" --edition team --days 30
 *       One licence, no browser.
 *
 *   --key <path>     issuer private key   (default: ./ISSUER-PRIVATE-KEY.pem)
 *   --pub <path>     public key, to verify before writing
 *   --out <dir>      where to write       (default: ./minted)
 *   --node-lock <fp> bind to one machine's fingerprint
 *   --perpetual      no expiry. Refused unless you also pass --i-mean-it
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ── THE TWO THINGS THAT MUST MATCH CAIRN, AND ARE TESTED AGAINST IT ─────────

/**
 * Byte-identical to `canonical()` in `src/licensing/licenseManager.js`.
 *
 * Top-level key sort, then `JSON.stringify`. NOT recursive, and it does not
 * strip `signature` — the caller passes the payload without one, and CAIRN
 * removes it before verifying. Changing either half without the other produces
 * licences that verify here and fail at the customer, which looks like tampering.
 */
export function canonical(payload) {
    const ordered = {};
    for (const k of Object.keys(payload).sort()) ordered[k] = payload[k];
    return JSON.stringify(ordered);
}

/** Mirrors `SELLABLE_EDITIONS`. Honoured and mintable are different questions. */
export const SELLABLE_EDITIONS = ['community', 'team', 'enterprise', 'partner', 'oem'];

/** Mirrors `RETIRED_EDITIONS`: honoured where held, never issued anew. */
export const RETIRED_EDITIONS = {
    developer: {
        equivalentTo: 'community',
        sameEntitlements: true,
        retiredOn: '2026-12-11',
        why:
            'Everything it included (the GitHub connector, skills authoring, the inbound gateway and unlimited MCP ' +
            'servers) is now in the free Community edition. Existing Developer licences keep every entitlement they had.',
    },
    sovereign: {
        equivalentTo: 'enterprise',
        sameEntitlements: true,
        retiredOn: '2026-08-23',
        why: 'Its only two differentiators were removed as false. Existing Sovereign licences keep every entitlement they had.',
    },
    professional: {
        equivalentTo: 'enterprise',
        sameEntitlements: false,
        retiredOn: '2026-10-30',
        why:
            'It was Developer with priority support only. For a smaller organisation, Team replaces it ' +
            '(policy distribution and evidence export, with standard support). Existing Professional licences ' +
            'keep every entitlement they had.',
    },
};

export function assertMintable(edition) {
    const ed = String(edition ?? '')
        .toLowerCase()
        .trim();
    if (!ed) throw new Error('An edition is required. There is no default: minting is a deliberate act.');
    if (SELLABLE_EDITIONS.includes(ed)) return ed;

    const retired = RETIRED_EDITIONS[ed];
    if (retired) {
        throw new Error(
            `The ${ed} edition was retired on ${retired.retiredOn} and cannot be issued. ${retired.why} ` +
                `Issue ${retired.equivalentTo} instead — ` +
                (retired.sameEntitlements
                    ? 'it grants exactly the same entitlements.'
                    : `it grants everything ${ed} did, and more.`),
        );
    }
    throw new Error(
        `'${ed}' is not an edition CAIRN sells. A signature over a meaningless edition is a valid ` +
            `licence that grants nothing — the customer falls back to Community and both sides see a ` +
            `licence that verifies. Choose one of: ${SELLABLE_EDITIONS.join(', ')}.`,
    );
}

// ── MINTING ────────────────────────────────────────────────────────────────

export function buildPayload({ licensee, edition, days, seats = 1, nodeLock = null, trial = true }) {
    if (!licensee || !String(licensee).trim()) throw new Error('A licensee is required.');
    const ed = assertMintable(edition);

    const now = new Date();
    const payload = {
        edition: ed,
        licensee: String(licensee).trim(),
        seats: Number(seats) > 0 ? Number(seats) : 1,
        issuedAt: now.toISOString(),
        expiresAt: days === null ? null : new Date(now.getTime() + days * 86400000).toISOString(),
        nodeLock: nodeLock || null,
    };
    if (trial) {
        payload.trial = true;
        payload.trialDurationDays = days;
    }
    return payload;
}

export function sign(payload, privateKeyPem) {
    const sig = crypto.sign(
        null,
        Buffer.from(canonical(payload), 'utf8'),
        crypto.createPrivateKey(privateKeyPem),
    );
    return { ...payload, signature: sig.toString('base64') };
}

/** Verify with the public half before anything is written or handed over. */
export function verify(licence, publicKeyPem) {
    const { signature, ...payload } = licence;
    if (!signature) return { ok: false, reason: 'no signature' };
    try {
        const ok = crypto.verify(
            null,
            Buffer.from(canonical(payload), 'utf8'),
            crypto.createPublicKey(publicKeyPem),
            Buffer.from(signature, 'base64'),
        );
        return ok ? { ok: true, reason: null } : { ok: false, reason: 'signature does not verify' };
    } catch (e) {
        return { ok: false, reason: e.message };
    }
}

function filenameFor(licence) {
    const slug = String(licence.licensee)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40);
    return `${slug || 'customer'}-licence.json`;
}

// ── CLI AND CONSOLE ────────────────────────────────────────────────────────

function parseArgs(argv) {
    const o = {
        serve: false,
        licensee: null,
        // Enterprise by default — see the README: a professional trial cannot
        // show the auditor-ready evidence bundle, which is half of what an
        // evaluator came to look at.
        edition: 'enterprise',
        days: 30,
        seats: 1,
        nodeLock: null,
        perpetual: false,
        confirmPerpetual: false,
        key: 'ISSUER-PRIVATE-KEY.pem',
        pub: null,
        out: 'minted',
        port: 7801,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--serve') o.serve = true;
        else if (a === '--licensee') o.licensee = argv[++i];
        else if (a === '--edition') o.edition = String(argv[++i] || '').toLowerCase();
        else if (a === '--days') o.days = Number(argv[++i]);
        else if (a === '--seats') o.seats = Number(argv[++i]);
        else if (a === '--node-lock') o.nodeLock = argv[++i];
        else if (a === '--perpetual') o.perpetual = true;
        else if (a === '--i-mean-it') o.confirmPerpetual = true;
        else if (a === '--key') o.key = argv[++i];
        else if (a === '--pub') o.pub = argv[++i];
        else if (a === '--out') o.out = argv[++i];
        else if (a === '--port') o.port = Number(argv[++i]);
    }
    return o;
}

async function readKeys(opts) {
    let privateKeyPem;
    try {
        privateKeyPem = await fs.readFile(opts.key, 'utf8');
    } catch {
        throw new Error(
            `No issuer private key at ${path.resolve(opts.key)}. Pass --key, or put the key beside this ` +
                `file. It is the publisher's and must never be on a customer machine.`,
        );
    }

    // Derived rather than read where possible: a public key file that has drifted
    // from the private one produces licences that verify here and nowhere else,
    // and the failure reads as tampering at the customer site.
    let publicKeyPem;
    if (opts.pub) {
        publicKeyPem = await fs.readFile(opts.pub, 'utf8');
    } else {
        publicKeyPem = crypto
            .createPublicKey(privateKeyPem)
            .export({ type: 'spki', format: 'pem' })
            .toString();
    }
    return { privateKeyPem, publicKeyPem };
}

async function mintToDisk(spec, keys, outDir) {
    const payload = buildPayload(spec);
    const licence = sign(payload, keys.privateKeyPem);

    const check = verify(licence, keys.publicKeyPem);
    if (!check.ok) {
        throw new Error(
            `The licence was signed and does not verify (${check.reason}). The keypair disagrees with ` +
                `itself — nothing has been written.`,
        );
    }

    await fs.mkdir(outDir, { recursive: true });
    const target = path.join(outDir, filenameFor(licence));
    await fs.writeFile(target, JSON.stringify(licence, null, 2), 'utf8');
    return { licence, target };
}

const CONSOLE_HTML = `<!doctype html><meta charset="utf-8"><title>CAIRN Licence Minter</title>
<style>
 :root{color-scheme:dark}
 body{font:15px/1.55 system-ui,sans-serif;background:#0e1116;color:#e6edf3;margin:0;padding:2.5rem}
 main{max-width:640px;margin:0 auto}
 h1{font-size:1.25rem;margin:0 0 .25rem} p.sub{color:#8b949e;margin:0 0 1.75rem}
 label{display:block;margin:1rem 0 .3rem;font-size:.82rem;color:#8b949e;letter-spacing:.02em}
 input,select{width:100%;padding:.6rem .7rem;background:#161b22;border:1px solid #30363d;border-radius:6px;color:#e6edf3;font:inherit}
 button{margin-top:1.5rem;width:100%;padding:.7rem;background:#1f6feb;border:0;border-radius:6px;color:#fff;font:inherit;font-weight:600;cursor:pointer}
 button:hover{background:#388bfd}
 pre{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:1rem;overflow:auto;font-size:.8rem;white-space:pre-wrap}
 .warn{border-left:3px solid #d29922;background:rgba(210,153,34,.08);padding:.7rem .9rem;border-radius:0 6px 6px 0;font-size:.85rem;margin-top:1.75rem}
 .ok{color:#3fb950} .bad{color:#f85149}
</style>
<main>
<h1>CAIRN Licence Minter</h1>
<p class="sub">Loopback only. The private key stays in this process and is never sent to the page.</p>
<label>Licensee</label><input id="licensee" placeholder="Acme Ltd">
<label>Edition</label><select id="edition">
  <option>enterprise</option><option>team</option><option>partner</option><option>developer</option>
  <option>community</option><option>oem</option></select>
<label>Days (blank = perpetual, which is not a trial)</label><input id="days" value="30">
<label>Seats</label><input id="seats" value="1">
<label>Node lock fingerprint (optional)</label><input id="nodeLock" placeholder="leave empty to run anywhere">
<button id="go">Mint</button>
<div class="warn"><strong>A licence is a commercial commitment.</strong> Perpetual licences carry no expiry
and cannot be recalled — CAIRN has no revocation for licences, only for agent manifests. Issue a dated
trial unless you mean to grant something permanent.</div>
<pre id="out">Ready.</pre>
</main>
<script>
document.getElementById('go').onclick = async () => {
  const out = document.getElementById('out');
  out.textContent = 'Minting...';
  const daysRaw = document.getElementById('days').value.trim();
  const body = {
    licensee: document.getElementById('licensee').value,
    edition: document.getElementById('edition').value,
    days: daysRaw === '' ? null : Number(daysRaw),
    seats: Number(document.getElementById('seats').value || 1),
    nodeLock: document.getElementById('nodeLock').value.trim() || null,
  };
  try {
    const r = await fetch('/mint', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const j = await r.json();
    out.innerHTML = j.ok
      ? '<span class="ok">Written and verified:</span>\\n' + j.target + '\\n\\n' + JSON.stringify(j.licence, null, 2)
      : '<span class="bad">Refused:</span> ' + j.error;
  } catch (e) { out.textContent = 'Failed: ' + e.message; }
};
</script>`;

async function serve(opts, keys) {
    const server = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(CONSOLE_HTML);
        }
        if (req.method === 'POST' && req.url === '/mint') {
            let body = '';
            for await (const chunk of req) body += chunk;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            try {
                const spec = JSON.parse(body || '{}');
                const perpetual = spec.days === null || spec.days === undefined;
                const { licence, target } = await mintToDisk(
                    { ...spec, days: perpetual ? null : spec.days, trial: !perpetual },
                    keys,
                    opts.out,
                );
                return res.end(JSON.stringify({ ok: true, licence, target }));
            } catch (e) {
                return res.end(JSON.stringify({ ok: false, error: e.message }));
            }
        }
        res.writeHead(404).end();
    });

    // Loopback, explicitly. A minter reachable from the network is a signing key
    // reachable from the network.
    server.listen(opts.port, '127.0.0.1', () => {
        console.log(
            `\nCAIRN Licence Minter\n  http://127.0.0.1:${opts.port}\n\n` +
                `  Bound to loopback only — not reachable from the network.\n` +
                `  Key    ${path.resolve(opts.key)}\n` +
                `  Output ${path.resolve(opts.out)}\n\n` +
                `Ctrl+C to stop.\n`,
        );
    });
}

// ── ENTRY ──────────────────────────────────────────────────────────────────

/**
 * Only when RUN, never when imported.
 *
 * Without this guard the file cannot be imported at all: reading it pulls in the
 * argument parser, which calls `process.exit(2)` when there is no `--licensee`.
 * The agreement test found that immediately — a module whose import has side
 * effects is a module nothing can check, and this one exists to be checked
 * against `licenseManager.js`.
 */
const RUN_DIRECTLY = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (RUN_DIRECTLY) {
    await main();
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));

    if (!opts.serve && !opts.licensee) {
        console.error(
            `CAIRN Licence Minter\n\n` +
                `  node cairn-licence-minter.mjs --serve\n` +
                `  node cairn-licence-minter.mjs --licensee "Acme Ltd" [--edition team] [--days 30]\n\n` +
                `  --key <path>  issuer private key (default ISSUER-PRIVATE-KEY.pem)\n` +
                `  --out <dir>   output directory   (default ./minted)\n` +
                `  --node-lock, --seats, --pub, --port\n` +
                `  --perpetual   no expiry; also requires --i-mean-it\n`,
        );
        process.exit(2);
    }

    let keys;
    try {
        keys = await readKeys(opts);
    } catch (e) {
        console.error(e.message);
        process.exit(1);
    }

    if (opts.serve) {
        await serve(opts, keys);
    } else {
        if (opts.perpetual && !opts.confirmPerpetual) {
            console.error(
                'A perpetual licence has no expiry and cannot be recalled — CAIRN has no revocation for\n' +
                    'licences, only for agent manifests. Pass --i-mean-it as well if that is what you intend.',
            );
            process.exit(2);
        }
        try {
            const days = opts.perpetual ? null : opts.days;
            const { licence, target } = await mintToDisk(
                {
                    licensee: opts.licensee,
                    edition: opts.edition,
                    days,
                    seats: opts.seats,
                    nodeLock: opts.nodeLock,
                    trial: !opts.perpetual,
                },
                keys,
                opts.out,
            );
            console.log(
                `\nWritten and verified:\n  ${target}\n\n` +
                    `  Licensee  ${licence.licensee}\n` +
                    `  Edition   ${licence.edition}\n` +
                    `  Expires   ${licence.expiresAt ?? 'never (perpetual)'}\n` +
                    `  Seats     ${licence.seats}\n` +
                    `  Node lock ${licence.nodeLock ?? 'none'}\n` +
                    `  Trial     ${licence.trial ? 'yes' : 'no'}\n\n` +
                    `Send them the FILE. They install it as licence.json in their vault, or with\n` +
                    `the activate_licence tool.\n`,
            );
        } catch (e) {
            console.error(`Refused: ${e.message}`);
            process.exit(1);
        }
    }
}
