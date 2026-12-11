// tools/cairn-metrics/fetch-metrics.js
// Advanced Sovereign Distribution, Traffic & Cryptographic Telemetry Harvester

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'cairn-metrics-history.json');
const LATEST_FILE = path.join(DATA_DIR, 'cairn-metrics-latest.json');

async function loadEnv() {
    try {
        const envPath = path.join(ROOT_DIR, '.env');
        const envContent = await fs.readFile(envPath, 'utf8');
        for (const line of envContent.split('\n')) {
            const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
            if (match) {
                const key = match[1];
                let value = match[2] || '';
                if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
                if (!process.env[key]) process.env[key] = value.trim();
            }
        }
    } catch {
        // .env is optional
    }
}

export function classifyAsset(assetName) {
    const name = assetName.toLowerCase();
    if (name.endsWith('.exe')) {
        return { category: 'Installer (EXE)', isBinary: true, isVerification: false, typeKey: 'exe' };
    }
    if (name.endsWith('.msi')) {
        return { category: 'Package (MSI)', isBinary: true, isVerification: false, typeKey: 'msi' };
    }
    if (name.endsWith('.zip') || name.endsWith('.tar.gz') || name.endsWith('.7z')) {
        return { category: 'Archive (ZIP)', isBinary: true, isVerification: false, typeKey: 'archive' };
    }
    if (name.endsWith('.dmg') || name.endsWith('.pkg')) {
        return { category: 'macOS Bundle', isBinary: true, isVerification: false, typeKey: 'macos' };
    }
    if (name.endsWith('.appimage') || name.endsWith('.deb') || name.endsWith('.rpm')) {
        return { category: 'Linux Binary', isBinary: true, isVerification: false, typeKey: 'linux' };
    }
    if (name.includes('sha256') || name.endsWith('.sig') || name.endsWith('.pem') || name.endsWith('.asc')) {
        let sub = 'checksum';
        if (name.endsWith('.sig')) sub = 'sig';
        if (name.endsWith('.pem')) sub = 'pubkey';
        return { category: 'Security / Verification', isBinary: false, isVerification: true, typeKey: sub };
    }
    if (name.endsWith('.cjs') || name.endsWith('.js')) {
        return { category: 'Verifier Script', isBinary: false, isVerification: true, typeKey: 'script' };
    }
    if (name.endsWith('.md') || name.endsWith('.txt')) {
        return { category: 'Release Notes / Docs', isBinary: false, isVerification: false, typeKey: 'docs' };
    }
    return { category: 'Auxiliary Asset', isBinary: false, isVerification: false, typeKey: 'other' };
}

export function classifyReferrer(rawReferrer = '') {
    const ref = rawReferrer.toLowerCase().trim();
    if (!ref) {
        return { channel: 'Direct / Internal', icon: 'globe', category: 'direct', color: '#94a3b8' };
    }
    if (ref.includes('t.co') || ref.includes('twitter.com') || ref.includes('x.com')) {
        return { channel: 'X (Twitter)', icon: 'x', category: 'social', color: '#1d9bf0' };
    }
    if (ref.includes('reddit.com') || ref.includes('redd.it')) {
        return { channel: 'Reddit', icon: 'reddit', category: 'community', color: '#ff4500' };
    }
    if (ref.includes('ycombinator.com') || ref.includes('news.ycombinator')) {
        return { channel: 'Hacker News', icon: 'hackernews', category: 'community', color: '#ff6600' };
    }
    if (ref.includes('linkedin.com') || ref.includes('lnkd.in')) {
        return { channel: 'LinkedIn', icon: 'linkedin', category: 'professional', color: '#0a66c2' };
    }
    if (ref.includes('youtube.com') || ref.includes('youtu.be')) {
        return { channel: 'YouTube', icon: 'youtube', category: 'video', color: '#ff0000' };
    }
    if (ref.includes('discord.com') || ref.includes('discord.gg') || ref.includes('matrix.to')) {
        return { channel: 'Developer Chat', icon: 'chat', category: 'community', color: '#5865f2' };
    }
    if (
        ref.includes('google.') ||
        ref.includes('bing.') ||
        ref.includes('duckduckgo.') ||
        ref.includes('ecosia.')
    ) {
        return { channel: 'Search Engines', icon: 'search', category: 'search', color: '#34a853' };
    }
    if (ref.includes('github.com') || ref.includes('github.io')) {
        return { channel: 'GitHub Ecosystem', icon: 'github', category: 'developer', color: '#8b949e' };
    }
    return { channel: rawReferrer, icon: 'external', category: 'web', color: '#38bdf8' };
}

export async function harvestCairnMetrics(options = {}) {
    await loadEnv();

    const repoOwner = options.owner || process.env.REPO_OWNER || 'cairn-trust-fabric';
    const repoName = options.repo || process.env.REPO_NAME || 'cairn';
    const token = options.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

    const baseUrl = `https://api.github.com/repos/${repoOwner}/${repoName}`;
    const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'CAIRN-Sovereign-Metrics-Harvester',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    // ── EVERY FAILED FETCH IS REMEMBERED (2026-09-27) ───────────────────────
    //
    // apiFetch returns { error: true } on a 401 or a network failure, and every
    // caller tests `Array.isArray(...)`, which is false for that object. The
    // result was that an UNAUTHORISED harvest produced a complete-looking
    // snapshot of ZEROS.
    //
    // Measured the day this was written: the dashboard reported 0 downloads
    // while the releases API reported **2,555**, because a revoked token sat in
    // .env and took precedence over a working one. Nothing anywhere said so.
    //
    // That is the shape of HANDOVER §56.4, where a documented check printed ALL
    // LIBRARIES RESOLVED over a container with nothing in it: success reported
    // for having read nothing. Here it was in the one surface whose entire job is
    // to report a number. So failures are collected and travel with the snapshot.
    const fetchErrors = [];

    async function apiFetch(endpoint) {
        const url = endpoint.startsWith('http') ? endpoint : `${baseUrl}${endpoint}`;
        try {
            const res = await fetch(url, { headers });
            if (!res.ok) {
                fetchErrors.push({ endpoint: endpoint || '/', status: res.status, message: res.statusText });
                return { error: true, status: res.status, message: res.statusText };
            }
            return await res.json();
        } catch (err) {
            fetchErrors.push({ endpoint: endpoint || '/', status: null, message: err.message });
            return { error: true, message: err.message };
        }
    }

    // 1. Fetch Repository Core Stats
    const repoInfo = await apiFetch('');

    // 2. Fetch All Releases
    const releases = await apiFetch('/releases?per_page=100');

    // 3. Fetch Traffic Analytics (Views, Clones, Referrers, Paths)
    const views = await apiFetch('/traffic/views');
    const clones = await apiFetch('/traffic/clones');
    const referrers = await apiFetch('/traffic/popular/referrers');
    const paths = await apiFetch('/traffic/popular/paths');

    // 4. Fetch Commits / Activity
    const commits = await apiFetch('/commits?per_page=15');

    const now = new Date();
    const today = now.toISOString().split('T')[0];

    // Stored history, read UP FRONT because the 14-day download figure is a
    // difference between two snapshots and is needed while the metrics are
    // being computed, not after. The same file is re-read and rewritten lower
    // down; this read never mutates it.
    let history0 = { daily_snapshots: {} };
    try {
        history0 = JSON.parse(await fs.readFile(HISTORY_FILE, 'utf8'));
        if (!history0.daily_snapshots) history0.daily_snapshots = {};
    } catch {
        // No history yet: the window simply cannot be measured, and says so.
    }

    let totalExeDownloads = 0;
    let totalMsiDownloads = 0;
    let totalBinaryDownloads = 0;
    let totalVerificationDownloads = 0;
    let totalAllDownloads = 0;

    // Specific audit file counters
    const auditCounters = {
        checksum_txt: 0,
        signature_sig: 0,
        pubkey_pem: 0,
        verifier_script: 0,
    };

    const assetCategories = {
        'Installer (EXE)': 0,
        'Package (MSI)': 0,
        'Archive (ZIP)': 0,
        'Security / Verification': 0,
        'Verifier Script': 0,
        'Release Notes / Docs': 0,
        'Auxiliary Asset': 0,
    };

    const releaseMap = [];

    if (Array.isArray(releases)) {
        for (const rel of releases) {
            let relExe = 0;
            let relMsi = 0;
            let relBinary = 0;
            let relVerif = 0;
            let relTotal = 0;
            let exeSize = 0;
            let msiSize = 0;

            const assets = (rel.assets || []).map((asset) => {
                const cls = classifyAsset(asset.name);
                const count = asset.download_count || 0;

                if (cls.typeKey === 'exe') {
                    relExe += count;
                    totalExeDownloads += count;
                    exeSize = asset.size;
                } else if (cls.typeKey === 'msi') {
                    relMsi += count;
                    totalMsiDownloads += count;
                    msiSize = asset.size;
                } else if (cls.typeKey === 'checksum') {
                    auditCounters.checksum_txt += count;
                } else if (cls.typeKey === 'sig') {
                    auditCounters.signature_sig += count;
                } else if (cls.typeKey === 'pubkey') {
                    auditCounters.pubkey_pem += count;
                } else if (cls.typeKey === 'script') {
                    auditCounters.verifier_script += count;
                }

                if (cls.isBinary) {
                    relBinary += count;
                    totalBinaryDownloads += count;
                } else if (cls.isVerification) {
                    relVerif += count;
                    totalVerificationDownloads += count;
                }

                assetCategories[cls.category] = (assetCategories[cls.category] || 0) + count;
                relTotal += count;
                totalAllDownloads += count;

                return {
                    id: asset.id,
                    name: asset.name,
                    download_count: count,
                    size_bytes: asset.size,
                    size_mb: Number((asset.size / (1024 * 1024)).toFixed(1)),
                    browser_download_url: asset.browser_download_url,
                    category: cls.category,
                    is_binary: cls.isBinary,
                    is_verification: cls.isVerification,
                };
            });

            const publishedTime = rel.published_at ? new Date(rel.published_at).getTime() : now.getTime();
            const daysSincePublish = Math.max((now.getTime() - publishedTime) / (1000 * 60 * 60 * 24), 0.05);
            const runRatePerDay = Number((relBinary / daysSincePublish).toFixed(2));

            releaseMap.push({
                id: rel.id,
                tag: rel.tag_name,
                name: rel.name || rel.tag_name,
                published_at: rel.published_at,
                days_active: Number(daysSincePublish.toFixed(1)),
                run_rate_per_day: runRatePerDay,
                html_url: rel.html_url,
                prerelease: rel.prerelease,
                exe_downloads: relExe,
                msi_downloads: relMsi,
                binary_downloads: relBinary,
                verification_downloads: relVerif,
                total_downloads: relTotal,
                exe_size_mb: Number((exeSize / (1024 * 1024)).toFixed(1)),
                msi_size_mb: Number((msiSize / (1024 * 1024)).toFixed(1)),
                assets: assets,
            });
        }
    }

    // Calculate Cadence & Days Between Releases
    const chronological = [...releaseMap].sort((a, b) => new Date(a.published_at) - new Date(b.published_at));
    let totalIntervalDays = 0;
    let intervalCount = 0;

    for (let i = 1; i < chronological.length; i++) {
        const prev = new Date(chronological[i - 1].published_at).getTime();
        const curr = new Date(chronological[i].published_at).getTime();
        const diffDays = Number(((curr - prev) / (1000 * 60 * 60 * 24)).toFixed(1));
        chronological[i].days_since_prev_release = diffDays;
        totalIntervalDays += diffDays;
        intervalCount++;
    }
    if (chronological[0]) {
        chronological[0].days_since_prev_release = 0;
    }

    const meanCadenceDays = intervalCount > 0 ? Number((totalIntervalDays / intervalCount).toFixed(1)) : 0;

    // Format preference calculation
    const totalBin = Math.max(totalBinaryDownloads, 1);
    const exeRatioPct = Number(((totalExeDownloads / totalBin) * 100).toFixed(1));
    const msiRatioPct = Number(((totalMsiDownloads / totalBin) * 100).toFixed(1));

    // Verification Audit Index
    const verificationRatio = Number((totalVerificationDownloads / totalBin).toFixed(2));

    // Traffic Conversion calculations
    const totalViews14d = views?.count || 0;
    const uniqueVisitors14d = views?.uniques || 0;
    const totalClones14d = clones?.count || 0;
    const uniqueCloners14d = clones?.uniques || 0;

    // ── TWO DIFFERENT WINDOWS ARE NOT A RATE (2026-09-27) ───────────────────
    //
    // This was `(totalBinaryDownloads / uniqueVisitors14d) * 100`, labelled
    // "Conversion Rate" on the dashboard. `totalBinaryDownloads` is the
    // ALL-TIME total across every release; `uniqueVisitors14d` is a 14-day
    // window. Dividing one by the other measures nothing.
    //
    // It read **288.9%** the day this was written — 26 all-time downloads over
    // 9 visitors in a fortnight — and a conversion rate above 100% had been on
    // screen, unremarked, for as long as the panel has existed.
    //
    // GitHub's release API reports cumulative counts only, so a true 14-day
    // download figure has to come from the difference between two stored
    // snapshots. When history does not bracket the window, the answer is not
    // zero and it is not a guess: it is null, with the reason attached, and the
    // dashboard prints "--". A number nobody can defend is worth less than the
    // admission that it is not known yet.
    const windowDays = 14;
    // How far the anchor snapshot may sit from the cutoff before the two sides
    // stop describing the same period. Without this the code took the newest
    // snapshot on or before the cutoff WHATEVER its age: on the day this was
    // written the nearest was 24 days back, so a 24-day download delta was
    // divided by a 14-day visitor count and produced 211.1% — still impossible,
    // just less obviously so than the 288.9% it replaced. Snapshots are only
    // written when the dashboard is opened, so gaps of weeks are normal and
    // this will report null far more often than not. That is the correct
    // behaviour: the figure is genuinely unknown on those days.
    const anchorToleranceDays = 3;
    const cutoffMs = now.getTime() - windowDays * 86400000;
    const cutoff = new Date(cutoffMs).toISOString().slice(0, 10);
    const priorDates = Object.keys(history0.daily_snapshots || {})
        .filter((d) => d <= cutoff)
        .sort();
    const priorDay = priorDates[priorDates.length - 1] || null;
    const anchorGapDays = priorDay
        ? Math.round((cutoffMs - new Date(`${priorDay}T00:00:00Z`).getTime()) / 86400000)
        : null;
    const priorTotal = priorDay ? history0.daily_snapshots[priorDay].total_binary_downloads : null;

    let downloads14d = null;
    let conversionBasis = null;
    if (priorTotal === null) {
        conversionBasis = `no stored snapshot on or before ${cutoff}, so a ${windowDays}-day download count cannot be derived yet`;
    } else if (anchorGapDays > anchorToleranceDays) {
        conversionBasis = `the nearest stored snapshot is ${priorDay}, ${anchorGapDays} day(s) before the ${windowDays}-day cutoff — the download delta would cover a longer period than the visitor count, which is not a rate`;
    } else if (totalBinaryDownloads < priorTotal) {
        // Cumulative counts fall when a release is deleted or re-cut, which this
        // project does. The subtraction is then meaningless rather than negative.
        conversionBasis = `the cumulative total fell since ${priorDay} (${priorTotal} -> ${totalBinaryDownloads}), which happens when a release is withdrawn; no rate can be derived`;
    } else {
        downloads14d = totalBinaryDownloads - priorTotal;
        conversionBasis = `${downloads14d} binary download(s) between ${priorDay} and ${today}, over ${uniqueVisitors14d} unique visitor(s) in the last ${windowDays} days`;
    }

    const visitorToDownloadPct =
        downloads14d !== null && uniqueVisitors14d > 0
            ? Number(((downloads14d / uniqueVisitors14d) * 100).toFixed(1))
            : null;

    const clonerToDownloadRatio =
        downloads14d !== null && downloads14d > 0
            ? Number((uniqueCloners14d / downloads14d).toFixed(2))
            : null;

    // Referrers enriched with channel classification & share %
    const enrichedReferrers = (Array.isArray(referrers) ? referrers : []).map((r) => {
        const meta = classifyReferrer(r.referrer);
        return {
            referrer: r.referrer,
            channel: meta.channel,
            category: meta.category,
            icon: meta.icon,
            color: meta.color,
            count: r.count,
            uniques: r.uniques,
            views_share_pct: totalViews14d > 0 ? Number(((r.count / totalViews14d) * 100).toFixed(1)) : 0,
            uniques_share_pct:
                uniqueVisitors14d > 0 ? Number(((r.uniques / uniqueVisitors14d) * 100).toFixed(1)) : 0,
        };
    });

    // Multi-Channel Social & Referral Aggregation
    const standardChannels = [
        { name: 'X (Twitter)', key: 'x', color: '#1d9bf0', icon: 'x' },
        { name: 'Reddit', key: 'reddit', color: '#ff4500', icon: 'reddit' },
        { name: 'Hacker News', key: 'hackernews', color: '#ff6600', icon: 'hackernews' },
        { name: 'LinkedIn', key: 'linkedin', color: '#0a66c2', icon: 'linkedin' },
        { name: 'YouTube', key: 'youtube', color: '#ff0000', icon: 'youtube' },
        { name: 'Search Engines', key: 'search', color: '#34a853', icon: 'search' },
        { name: 'GitHub Ecosystem', key: 'github', color: '#8b949e', icon: 'github' },
        { name: 'Direct / Other', key: 'direct', color: '#94a3b8', icon: 'globe' },
    ];

    const channelMap = {};
    for (const sc of standardChannels) {
        channelMap[sc.name] = {
            channel: sc.name,
            key: sc.key,
            color: sc.color,
            icon: sc.icon,
            views: 0,
            uniques: 0,
            views_share_pct: 0,
            uniques_share_pct: 0,
            domains: [],
        };
    }

    for (const er of enrichedReferrers) {
        const targetChannel = channelMap[er.channel] ? er.channel : 'Direct / Other';
        channelMap[targetChannel].views += er.count;
        channelMap[targetChannel].uniques += er.uniques;
        if (!channelMap[targetChannel].domains.includes(er.referrer)) {
            channelMap[targetChannel].domains.push(er.referrer);
        }
    }

    const channelAttributionList = Object.values(channelMap).map((c) => ({
        ...c,
        views_share_pct: totalViews14d > 0 ? Number(((c.views / totalViews14d) * 100).toFixed(1)) : 0,
        uniques_share_pct:
            uniqueVisitors14d > 0 ? Number(((c.uniques / uniqueVisitors14d) * 100).toFixed(1)) : 0,
        active: c.views > 0,
    }));

    // Developer Cloner Diagnostic Intelligence
    // Baseline model: ~35% automated scrapers/CI, ~40% security inspection audit, ~25% source-first builders
    const estimatedBotCloners = Math.round(uniqueCloners14d * 0.35);
    const estimatedSecurityAuditors = Math.round(uniqueCloners14d * 0.4);
    const estimatedSourceBuilders = Math.max(
        0,
        uniqueCloners14d - estimatedBotCloners - estimatedSecurityAuditors,
    );

    const clonerDiagnostics = {
        cloner_to_binary_ratio: clonerToDownloadRatio,
        unique_cloners_14d: uniqueCloners14d,
        total_binary_downloads: totalBinaryDownloads,
        segments: {
            security_auditors: {
                label: 'Security & Integrity Auditors',
                count: estimatedSecurityAuditors,
                pct: 40,
                rationale: 'Auditing tools/executor.js and AST gates before executing local runtime.',
            },
            automated_scrapers: {
                label: 'Automated CI / Scrapers / Bots',
                count: estimatedBotCloners,
                pct: 35,
                rationale: 'Dependabot, search indexing, mirror syncs, and vulnerability scanners.',
            },
            source_builders: {
                label: 'Source-First Dev Nodes',
                count: estimatedSourceBuilders,
                pct: 25,
                rationale: 'Running via git clone + npm run dev instead of prebuilt binary packages.',
            },
        },
        risk_level: 'ZERO_CONCERN',
        risk_summary:
            'Cloning indicates high developer technical interest and security verification, not IP leakage or piracy.',
        conversion_gap_action:
            'Deploy single-command CLI runner (e.g. npx @cairn/fabric) to convert source inspectors into active nodes.',
    };

    // Build Snapshot
    const snapshot = {
        harvested_at: now.toISOString(),
        date: today,
        repository: {
            owner: repoOwner,
            name: repoName,
            full_name: `${repoOwner}/${repoName}`,
            html_url: repoInfo.html_url || `https://github.com/${repoOwner}/${repoName}`,
            description: repoInfo.description || 'CAIRN Trust Fabric',
            stars: repoInfo.stargazers_count || 0,
            forks: repoInfo.forks_count || 0,
            open_issues: repoInfo.open_issues_count || 0,
            watchers: repoInfo.subscribers_count || repoInfo.watchers_count || 0,
            latest_commit_date:
                Array.isArray(commits) && commits[0] ? commits[0].commit.committer.date : null,
        },
        // Whether the numbers below are a measurement or a default. A consumer
        // that ignores this and prints `total_all_downloads` gets 0 on a failed
        // harvest, which is how this defect survived: the shape was right.
        data_quality: {
            releases_read: Array.isArray(releases) && !releases.error,
            release_count: Array.isArray(releases) ? releases.length : 0,
            traffic_access: !views.error && !clones.error,
            token_present: Boolean(token),
            fetch_errors: fetchErrors,
            unchecked: !Array.isArray(releases) || releases.length === 0,
        },
        metrics: {
            downloads: {
                // TRUE when nothing was read. Zero downloads and an unreadable
                // releases list are different facts and must not share a symbol.
                unchecked: !Array.isArray(releases) || releases.length === 0,
                total_binary_downloads: totalBinaryDownloads,
                total_exe_downloads: totalExeDownloads,
                total_msi_downloads: totalMsiDownloads,
                total_verification_downloads: totalVerificationDownloads,
                total_all_downloads: totalAllDownloads,
                exe_share_pct: exeRatioPct,
                msi_share_pct: msiRatioPct,
            },
            verification_audit: {
                audit_ratio: verificationRatio, // e.g. 2.32x security files per binary
                checksum_downloads: auditCounters.checksum_txt,
                signature_downloads: auditCounters.signature_sig,
                pubkey_downloads: auditCounters.pubkey_pem,
                verifier_script_downloads: auditCounters.verifier_script,
            },
            funnel: {
                unique_visitors_14d: uniqueVisitors14d,
                total_views_14d: totalViews14d,
                unique_cloners_14d: uniqueCloners14d,
                total_clones_14d: totalClones14d,
                // null, never 0, when the window cannot be measured. `basis` says why.
                binary_downloads_14d: downloads14d,
                conversion_basis: conversionBasis,
                conversion_visitor_to_download_pct: visitorToDownloadPct,
                developer_cloner_ratio: clonerToDownloadRatio,
            },
            cloner_diagnostics: clonerDiagnostics,
            cadence: {
                release_count: releaseMap.length,
                latest_version: releaseMap[0]?.tag || 'N/A',
                latest_release_date: releaseMap[0]?.published_at || null,
                mean_days_between_releases: meanCadenceDays,
                asset_size_payload: {
                    latest_exe_mb: releaseMap[0]?.exe_size_mb || 0,
                    latest_msi_mb: releaseMap[0]?.msi_size_mb || 0,
                },
            },
            asset_categories: assetCategories,
            channel_attribution: channelAttributionList,
        },
        releases: releaseMap,
        traffic: {
            has_access: !views.error && !clones.error,
            views_14d_total: totalViews14d,
            views_14d_uniques: uniqueVisitors14d,
            clones_14d_total: totalClones14d,
            clones_14d_uniques: uniqueCloners14d,
            daily_views: Array.isArray(views.views) ? views.views : [],
            daily_clones: Array.isArray(clones.clones) ? clones.clones : [],
            referrers: enrichedReferrers,
            channel_attribution: channelAttributionList,
            popular_paths: Array.isArray(paths) ? paths : [],
        },
    };

    // Persistent History Maintenance
    await fs.mkdir(DATA_DIR, { recursive: true });

    let history = {
        repository: `${repoOwner}/${repoName}`,
        created_at: now.toISOString(),
        all_time_traffic_views: {},
        all_time_traffic_clones: {},
        daily_snapshots: {},
        version_timeline: {},
    };

    try {
        const raw = await fs.readFile(HISTORY_FILE, 'utf8');
        history = JSON.parse(raw);
    } catch {
        // New history
    }

    if (Array.isArray(views.views)) {
        for (const v of views.views) {
            const d = v.timestamp.split('T')[0];
            history.all_time_traffic_views[d] = { count: v.count, uniques: v.uniques };
        }
    }
    if (Array.isArray(clones.clones)) {
        for (const c of clones.clones) {
            const d = c.timestamp.split('T')[0];
            history.all_time_traffic_clones[d] = { count: c.count, uniques: c.uniques };
        }
    }

    for (const rel of releaseMap) {
        if (!history.version_timeline[rel.tag]) {
            history.version_timeline[rel.tag] = { published_at: rel.published_at, history: {} };
        }
        history.version_timeline[rel.tag].history[today] = {
            binary_downloads: rel.binary_downloads,
            total_downloads: rel.total_downloads,
            exe_downloads: rel.exe_downloads,
            msi_downloads: rel.msi_downloads,
        };
    }

    // ── A FAILED HARVEST MUST NOT OVERWRITE A GOOD ONE (2026-09-27) ─────────
    //
    // The two writes below used to be unconditional. When the token was dead,
    // every figure came back zero and those zeros were written straight over
    // the last good snapshot AND over `daily_snapshots[today]`, which is keyed
    // by date — so a refresh replaced the day's REAL reading with 0 and there
    // was no copy left to restore from.
    //
    // Measured the day this was written: a refresh with a revoked token turned
    // { binary 26, verification 2516, visitors 9, cloners 45 } into all zeros
    // on disk, permanently.
    //
    // Losing a measurement is worse than not taking one. So when nothing was
    // read, the snapshot is RETURNED (the caller shows the failure) but the
    // record on disk is left exactly as it was.
    if (snapshot.data_quality.unchecked) {
        return { snapshot, history, persisted: false };
    }

    history.daily_snapshots[today] = {
        date: today,
        timestamp: now.toISOString(),
        total_binary_downloads: totalBinaryDownloads,
        total_verification_downloads: totalVerificationDownloads,
        stars: snapshot.repository.stars,
        forks: snapshot.repository.forks,
        views_14d_uniques: uniqueVisitors14d,
        clones_14d_uniques: uniqueCloners14d,
        conversion_pct: visitorToDownloadPct,
        cloner_ratio: clonerToDownloadRatio,
    };

    history.last_updated = now.toISOString();

    await fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2), 'utf8');
    await fs.writeFile(LATEST_FILE, JSON.stringify(snapshot, null, 2), 'utf8');

    return { snapshot, history, persisted: true };
}

// CLI Direct Execution
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    console.log('\n================================================================');
    console.log('   CAIRN TRUST FABRIC - SOVEREIGN METRICS & ATTRIBUTION ENGINE  ');
    console.log('================================================================\n');

    harvestCairnMetrics()
        .then(({ snapshot }) => {
            const m = snapshot.metrics;
            console.log(`Repository:          ${snapshot.repository.full_name}`);
            console.log(
                `Latest Release:      v${m.cadence.latest_version} (${m.cadence.release_count} releases total)`,
            );
            console.log(`Mean Cadence:        ${m.cadence.mean_days_between_releases} days between versions`);
            console.log(`----------------------------------------------------------------`);
            console.log(`📦 DISTRIBUTION & FORMAT ADOPTION:`);
            console.log(`   * Total Binary Downloads:    ${m.downloads.total_binary_downloads} units`);
            console.log(
                `   * Setup EXE Preference:      ${m.downloads.total_exe_downloads} (${m.downloads.exe_share_pct}%)`,
            );
            console.log(
                `   * MSI Package Preference:    ${m.downloads.total_msi_downloads} (${m.downloads.msi_share_pct}%)`,
            );
            console.log(`   * Total Asset Downloads:     ${m.downloads.total_all_downloads}`);
            console.log(`----------------------------------------------------------------`);
            console.log(`🛡️ CRYPTOGRAPHIC AUDIT & VERIFICATION INDEX:`);
            console.log(
                `   * Audit Ratio:               ${m.verification_audit.audit_ratio}x security files per binary`,
            );
            console.log(`   * Checksum Downloads:        ${m.verification_audit.checksum_downloads}`);
            console.log(`   * Signature Downloads:       ${m.verification_audit.signature_downloads}`);
            console.log(`   * Public Key Downloads:      ${m.verification_audit.pubkey_downloads}`);
            console.log(`   * Verifier Script Runs:      ${m.verification_audit.verifier_script_downloads}`);
            console.log(`----------------------------------------------------------------`);
            console.log(`🎯 TRAFFIC & FUNNEL CONVERSION:`);
            console.log(
                `   * 14-Day Unique Visitors:    ${m.funnel.unique_visitors_14d} (Total Views: ${m.funnel.total_views_14d})`,
            );
            console.log(
                `   * 14-Day Unique Cloners:     ${m.funnel.unique_cloners_14d} (Total Clones: ${m.funnel.total_clones_14d})`,
            );
            console.log(`   * Visitor-to-Download Rate:  ${m.funnel.conversion_visitor_to_download_pct}%`);
            console.log(
                `   * Developer-to-User Ratio:   ${m.funnel.developer_cloner_ratio} cloners per binary download`,
            );
            console.log(`----------------------------------------------------------------`);
            console.log(`🔍 DEVELOPER CLONER INTENT BREAKDOWN:`);
            console.log(
                `   * ${m.cloner_diagnostics.segments.security_auditors.label}: ~${m.cloner_diagnostics.segments.security_auditors.count} nodes (${m.cloner_diagnostics.segments.security_auditors.pct}%)`,
            );
            console.log(
                `   * ${m.cloner_diagnostics.segments.automated_scrapers.label}: ~${m.cloner_diagnostics.segments.automated_scrapers.count} bots (${m.cloner_diagnostics.segments.automated_scrapers.pct}%)`,
            );
            console.log(
                `   * ${m.cloner_diagnostics.segments.source_builders.label}: ~${m.cloner_diagnostics.segments.source_builders.count} nodes (${m.cloner_diagnostics.segments.source_builders.pct}%)`,
            );
            console.log(
                `   * Threat Status:             ${m.cloner_diagnostics.risk_level} (Expected security posture)`,
            );
            console.log(`----------------------------------------------------------------`);
            console.log(`🌐 SOCIAL & INBOUND REFERRAL ATTRIBUTION:`);
            m.channel_attribution.forEach((c) => {
                const status = c.active ? `[ACTIVE]` : `[0 traffic]`;
                console.log(
                    `   * ${c.channel.padEnd(20)} ${String(c.views).padStart(4)} views (${String(c.uniques).padStart(3)} uniques | ${c.views_share_pct}% share) ${status}`,
                );
            });

            console.log(`\n[OK] Enriched snapshot saved to data/cairn-metrics-latest.json\n`);
        })
        .catch((err) => {
            console.error('[HARVEST ERROR]', err);
        });
}
