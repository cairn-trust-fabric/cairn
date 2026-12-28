function initCairnApp() {
    // ── GLOBAL FETCH INTERCEPTOR (AUTHENTICATION TOKEN INJECTION) ──
    const urlParams = new URLSearchParams(window.location.search);
    const authToken = urlParams.get('auth') || window._cairnAuthToken;
    if (authToken) window._cairnAuthToken = authToken;

    if (!window._fetchInterceptorInstalled) {
        window._fetchInterceptorInstalled = true;
        const originalFetch = window.fetch;
        window.fetch = function (url, options = {}) {
            options = options || {};
            options.headers = options.headers || {};
            if (window._cairnAuthToken) {
                if (options.headers instanceof Headers) {
                    if (!options.headers.has('Authorization'))
                        options.headers.set('Authorization', 'Bearer ' + window._cairnAuthToken);
                } else if (Array.isArray(options.headers)) {
                    options.headers.push(['Authorization', 'Bearer ' + window._cairnAuthToken]);
                } else {
                    if (!options.headers['Authorization'] && !options.headers['authorization']) {
                        options.headers['Authorization'] = 'Bearer ' + window._cairnAuthToken;
                    }
                }
            }
            return originalFetch.call(this, url, options);
        };
    }

    // ── STYLED CAIRN TOAST NOTIFICATION HELPER ──
    window.showCairnToast = function (title, message, duration = 4000) {
        let container = document.getElementById('cairn-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'cairn-toast-container';
            container.style.cssText =
                'position: fixed; bottom: 24px; right: 24px; z-index: 999999; display: flex; flex-direction: column; gap: 10px; pointer-events: none;';
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        toast.style.cssText =
            'pointer-events: auto; background: rgba(15, 23, 42, 0.95); border: 1px solid rgba(56, 189, 248, 0.5); backdrop-filter: blur(12px); padding: 12px 18px; border-radius: 8px; color: #fff; font-family: var(--font-sans, system-ui); font-size: var(--text-md); box-shadow: 0 10px 25px rgba(0,0,0,0.5), 0 0 15px rgba(56, 189, 248, 0.2); display: flex; align-items: center; gap: 12px; transition: all 0.3s ease; transform: translateY(20px); opacity: 0;';

        toast.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 32 32" fill="#38bdf8"><path d="M16 2a14 14 0 1 0 14 14A14 14 0 0 0 16 2zm1 21h-2v-8h2zm0-10h-2V9h2z"/></svg>
            <div>
                <div style="font-weight: var(--weight-bold); color: #38bdf8; letter-spacing: var(--tracking-wide); font-size: var(--text-md);">${title}</div>
                <div style="color: #94a3b8; font-size: var(--text-sm); margin-top: 2px; font-weight: var(--weight-normal);">${message}</div>
            </div>
        `;

        container.appendChild(toast);
        requestAnimationFrame(() => {
            toast.style.transform = 'translateY(0)';
            toast.style.opacity = '1';
        });

        setTimeout(() => {
            toast.style.transform = 'translateY(20px)';
            toast.style.opacity = '0';
            setTimeout(() => toast.remove(), 300);
        }, duration);
    };

    // ── UI ELEMENTS ──
    const pulsePath = document.getElementById('pulse-path');
    const statusLabel = document.getElementById('status-label');
    const chatInput = document.getElementById('chat-input');
    const sendBtn = document.getElementById('send-btn');
    const chatHistory = document.getElementById('chat-history');
    const navBtns = document.querySelectorAll('.nav-btn');
    const views = document.querySelectorAll('.view-section');

    // ── WARMUP SPLASH CONTROLLER ──────────────────────────────────────────────
    const warmupOverlay = document.getElementById('warmup-overlay');
    const warmupModelList = document.getElementById('warmup-model-list');
    const warmupStatus = document.getElementById('warmup-status');
    const warmupPct = document.getElementById('warmup-pct');
    const warmupRing = document.getElementById('warmup-ring');
    const warmupAgentName = document.getElementById('warmup-agent-name');
    let warmupDismissed = false;
    let warmupModelMap = {}; // modelName → { row, badge, bar }

    // Spawn floating ambient particles
    const particleContainer = document.getElementById('warmup-particles');
    if (particleContainer) {
        for (let i = 0; i < 30; i++) {
            const p = document.createElement('div');
            p.className = 'warmup-particle';
            p.style.left = Math.random() * 100 + 'vw';
            p.style.animationDuration = 8 + Math.random() * 14 + 's';
            p.style.animationDelay = Math.random() * 12 + 's';
            p.style.width = (Math.random() > 0.7 ? 3 : 2) + 'px';
            p.style.height = p.style.width;
            p.style.opacity = (0.1 + Math.random() * 0.4).toString();
            particleContainer.appendChild(p);
        }
    }

    // Ring animation helper
    // r=45, circumference = 2πr ≈ 283
    const RING_CIRC = 283;
    function setRingProgress(pct) {
        const offset = RING_CIRC - (RING_CIRC * pct) / 100;
        if (warmupRing) warmupRing.style.strokeDashoffset = offset.toString();
        if (warmupPct) warmupPct.textContent = Math.round(pct) + '%';
    }

    function setModelRowStatus(modelName, status, subText) {
        const entry = warmupModelMap[modelName];
        if (!entry) return;
        const { row, badge, bar, sub } = entry;
        row.className = `warmup-model-row ${status}`;
        badge.className = `warmup-model-badge ${status}`;
        const labels = { pending: 'QUEUED', loading: 'LOADING...', ready: 'READY OK', failed: 'FAILED' };
        badge.textContent = labels[status] || status.toUpperCase();
        if (subText && sub) sub.textContent = subText;
    }

    function dismissWarmup() {
        if (warmupDismissed) return;
        warmupDismissed = true;
        setRingProgress(100);
        warmupStatus.textContent = 'Fleet ready — loading interface...';
        // Brief moment to show 100% before fading out
        setTimeout(() => {
            warmupOverlay.classList.add('hidden');
            // Re-enable chat input once overlay is fully gone
            setTimeout(() => {
                chatInput.disabled = false;
                sendBtn.disabled = false;
                // "Initiate Orchestrator protocol..." told a first-time user
                // nothing they could act on, and sat directly under a greeting
                // written in plain English. A placeholder is the one piece of
                // instruction every user reads.
                chatInput.placeholder =
                    'Ask for something, or type / for commands. Ctrl+V to paste an image.';
                chatInput.focus();
            }, 650);
        }, 800);
    }

    // Disable chat while models are loading
    chatInput.disabled = true;
    sendBtn.disabled = true;
    chatInput.placeholder = 'Waiting for models to load...';

    // ── PROGRESS IS ATTEMPTS, NOT SUCCESSES ─────────────────────────────────
    // These three used `data.warmed`, which was fine while the server counted a
    // FAILED model as warmed. It no longer does — that was the defect: a failure
    // could not be distinguished from a load. The consequence landed here: with
    // two of three models failing, `warmed` stays 0 and the ring sits at 0% while
    // two rows visibly read "Failed to load", and the `failed` branch's own
    // recomputation became a guaranteed no-op.
    //
    // The server broadcasts `attempted` for exactly this. `warmed` is the
    // fallback so a newer page against an older server still advances rather than
    // freezing — the old semantics, which is the right thing to degrade to.
    const progressCount = (d) => d.attempted ?? d.warmed ?? 0;

    /*
     * ── THE SPLASH REPORTS WHERE INFERENCE WILL RUN, NOT WHAT IS IN VRAM ────
     *
     * Boot no longer loads models — see the block in `src/api/server.js` that
     * this replaced. So the two things this screen used to say are both retired:
     * "Initialising local fleet", which was false the moment an operator
     * declared an accelerator, and a VRAM ring filling as models paged in,
     * which now measures nothing because nothing is being paged in.
     *
     * What boot actually establishes is PLACEMENT: which declared hosts
     * answered, what they hold, and where the next turn will therefore go. That
     * is what an operator needs at this moment, and it is the one thing the old
     * screen never said — the operator in the 2026-08-24 report had no way to
     * discover, from anywhere in the product, that their turns were running on
     * the desktop rather than on the Spark they had declared.
     */
    function renderFleetResolution(data) {
        const tagline = document.querySelector('.warmup-tagline');
        const place = data.placement || {};
        if (tagline) {
            tagline.textContent = place.offMachine
                ? `Inference on ${place.active?.label || 'a declared host'}`
                : 'Inference on this machine';
        }

        if (!warmupModelList || !warmupModelList.parentNode) return;
        let el = document.getElementById('warmup-placement');
        if (!el) {
            el = document.createElement('div');
            el.id = 'warmup-placement';
            el.className = 'warmup-placement';
            warmupModelList.parentNode.insertBefore(el, warmupModelList);
        }

        const rows = (data.endpoints || [])
            .map((e) => {
                // Three states, not two. "Did not answer" and "answered with
                // nothing" need different actions from the operator, and
                // collapsing them is how a fleet reports an absent model as ready.
                const state =
                    e.reachable === null
                        ? { cls: 'pending', text: 'not probed' }
                        : e.reachable
                          ? {
                                cls: 'ready',
                                text: `${e.models} model${e.models === 1 ? '' : 's'} · ${e.latencyMs}ms`,
                            }
                          : { cls: 'failed', text: e.error || 'no answer' };
                const isDefault = e.id === data.defaultId;
                return `<div class="warmup-placement-row ${state.cls}">
                    <span class="warmup-placement-dot"></span>
                    <span class="warmup-placement-name">${escapeHtml(e.label || e.id)}</span>
                    <span class="warmup-placement-boundary">${escapeHtml(e.boundary)}</span>
                    ${isDefault ? '<span class="warmup-placement-default">DEFAULT</span>' : ''}
                    <span class="warmup-placement-state">${escapeHtml(state.text)}</span>
                </div>`;
            })
            .join('');

        const pinned = Object.entries(data.pillars || {});
        el.innerHTML =
            rows +
            (pinned.length
                ? `<div class="warmup-placement-note">Pinned: ${pinned
                      .map(([role, id]) => `${escapeHtml(role)} → ${escapeHtml(id)}`)
                      .join(', ')}</div>`
                : '') +
            `<div class="warmup-placement-note">Models load on first use, on the host resolved for that turn.</div>`;
    }

    // Expose warmup handler for WebSocket message routing
    window._handleWarmupMsg = function (data) {
        if (data.type === 'fleet_resolution') {
            renderFleetResolution(data);
            return true;
        }

        if (data.type === 'warmup_progress') {
            if (data.phase === 'start') {
                // Build per-model rows
                warmupModelList.innerHTML = '';
                warmupModelMap = {};
                data.models.forEach((m) => {
                    const row = document.createElement('div');
                    row.className = 'warmup-model-row pending';
                    const sizeStr = m.sizeGB > 0 ? `${m.sizeGB.toFixed(1)} GB` : 'size unknown';
                    const modelIcon =
                        m.sizeGB >= 30
                            ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="13" height="13" fill="#f97316"><path d="M16 2a14 14 0 1 0 14 14A14 14 0 0 0 16 2zm-1 20.41V22a1 1 0 0 1 2 0v.41A6 6 0 0 0 22 16a1 1 0 0 1 2 0 8 8 0 0 1-9 7.94zM19 10a3 3 0 1 1-3-3 3 3 0 0 1 3 3z"/></svg>'
                            : m.sizeGB >= 10
                              ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="13" height="13" fill="#38bdf8"><path d="M11.5 28a.5.5 0 0 1-.4-.8l9.2-12.2H14a.5.5 0 0 1-.4-.8l7-12a.5.5 0 0 1 .9.3v9.5H27a.5.5 0 0 1 .4.8l-9.2 12.2H25a.5.5 0 0 1 .4.8l-7 2a.5.5 0 0 1-.5-.1z"/></svg>'
                              : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="13" height="13" fill="#a78bfa"><path d="M16 4a6 6 0 1 1-6 6 6 6 0 0 1 6-6zm0 14c5.33 0 10 2.67 10 6v2H6v-2c0-3.33 4.67-6 10-6z"/></svg>';
                    row.innerHTML = `
                        <span class="warmup-model-icon">${modelIcon}</span>
                        <div class="warmup-model-info">
                            <div class="warmup-model-name">${m.name}</div>
                            <div class="warmup-model-sub" data-sub>${sizeStr} · Loading into VRAM</div>
                            <div class="warmup-model-bar-wrap"><div class="warmup-model-bar"></div></div>
                        </div>
                        <span class="warmup-model-badge pending">QUEUED</span>`;
                    warmupModelList.appendChild(row);
                    warmupModelMap[m.name] = {
                        row,
                        badge: row.querySelector('.warmup-model-badge'),
                        bar: row.querySelector('.warmup-model-bar'),
                        sub: row.querySelector('[data-sub]'),
                    };
                });
                warmupStatus.textContent = `Warming up ${data.total} model${data.total !== 1 ? 's' : ''}...`;
                setRingProgress(0);
            } else if (data.phase === 'loading') {
                setModelRowStatus(data.model, 'loading', `${data.sizeGB.toFixed(1)} GB · GPU loading...`);
                warmupStatus.textContent = `Loading ${data.model} into GPU memory...`;
                const pct = data.total > 0 ? (progressCount(data) / data.total) * 90 : 0; // 90% max until complete
                setRingProgress(pct);
            } else if (data.phase === 'loaded') {
                setModelRowStatus(data.model, 'ready', `${data.sizeGB.toFixed(1)} GB · Ready OK`);
                const pct = data.total > 0 ? (progressCount(data) / data.total) * 100 : 100;
                setRingProgress(pct);
                warmupStatus.textContent = `${data.model} ready.`;
            } else if (data.phase === 'failed') {
                // Remembered, so warmup_complete cannot paint over it.
                if (warmupModelMap[data.model]) warmupModelMap[data.model].failed = true;
                setModelRowStatus(data.model, 'failed', 'Failed to load');
                const pct = data.total > 0 ? (progressCount(data) / data.total) * 100 : 100;
                setRingProgress(pct);
                warmupStatus.textContent = `${data.model} failed — will retry on first use.`;
            }
            return true;
        }

        if (data.type === 'warmup_complete') {
            // ── A ROW THAT FAILED STAYS FAILED ──────────────────────────────
            // This used to relabel EVERY row 'ready / VRAM Loaded OK', including
            // the ones it had marked 'failed' a second earlier, and then announce
            // "All N local models ready in VRAM OK".
            //
            // Found 2026-08-22 by running the container against an Ollama with no
            // models (ROADMAP-V3 R5a). The server half is fixed too — it was
            // counting failures as successes — but this half would have gone on
            // painting a green screen over an accurate red one regardless.
            setRingProgress(100);
            Object.keys(warmupModelMap).forEach((mName) => {
                if (warmupModelMap[mName]?.failed) return;
                setModelRowStatus(mName, 'ready', 'VRAM Loaded OK');
            });

            const total = data.total ?? Object.keys(warmupModelMap).length;
            const warmed = data.warmed ?? total;
            const failed = data.failed ?? total - warmed;

            warmupStatus.textContent =
                failed > 0
                    ? `${warmed} of ${total} model${total !== 1 ? 's' : ''} ready — ${failed} failed to load`
                    : `All ${warmed} local model${warmed !== 1 ? 's' : ''} ready in VRAM OK`;

            // A failure is the one thing worth leaving on screen. Dismissing it on
            // the same timer as a clean run is how it goes unread.
            setTimeout(dismissWarmup, failed > 0 ? 8000 : 2000);
            return true;
        }

        return false;
    };

    /*
     * ── THE SPLASH MUST ALWAYS HAVE AN EXIT ──────────────────────────────────
     *
     * There used to be two things here: a 5s timer for "the server sent no
     * warmup events at all", and a Skip button. The FIRST warmup event cleared
     * the timer permanently, so from that moment the button was the only way
     * out — and a warmup that starts and then stalls (a model that never
     * finishes loading, a backend that dies mid-pull) left an operator on a
     * splash screen with a spinning ring for as long as they were willing to
     * wait for it.
     *
     * The button is gone, so this is no longer a convenience. Two bounds, and
     * the distinction between them is the point:
     *
     *   SILENCE  — nothing was ever reported. Almost always means the models
     *              were already warm, so it is short and says so.
     *   STALL    — warmup began and then stopped reporting. This is NOT the
     *              same fact and must not borrow the first one's wording: it
     *              is longer, because a large model genuinely can take a
     *              minute to page in, and it names what was left unfinished.
     *
     * Every event RESETS the stall clock, so the bound is on silence rather
     * than on total duration — a fleet that takes five minutes but reports
     * throughout is working, and is never interrupted.
     */
    const WARMUP_SILENCE_MS = 5000;
    const WARMUP_STALL_MS = 45000;
    let warmupSawEvent = false;
    let warmupWatchdog = null;

    function armWarmupWatchdog() {
        clearTimeout(warmupWatchdog);
        if (warmupDismissed) return;
        warmupWatchdog = setTimeout(
            () => {
                if (warmupDismissed) return;
                if (!warmupSawEvent) {
                    warmupStatus.textContent = 'Models already warm — ready.';
                } else {
                    // Name what is unfinished rather than declaring readiness.
                    // Reporting "ready" here would be a status string standing
                    // in for a measurement nobody took.
                    const pending = Object.entries(warmupModelMap)
                        .filter(([, e]) => !e.row.classList.contains('ready'))
                        .map(([name]) => name);
                    // Derived from the constant, not retyped beside it. A
                    // duration written into a sentence next to the timer it
                    // describes is a claim that stops being true the first time
                    // someone tunes the timer.
                    const secs = Math.round(WARMUP_STALL_MS / 1000);
                    warmupStatus.textContent = pending.length
                        ? `No progress reported for ${secs}s — continuing. Still loading: ${pending.join(', ')}.`
                        : `No progress reported for ${secs}s — continuing.`;
                }
                dismissWarmup();
            },
            warmupSawEvent ? WARMUP_STALL_MS : WARMUP_SILENCE_MS,
        );
    }

    armWarmupWatchdog();

    const _origHandleWarmup = window._handleWarmupMsg;
    window._handleWarmupMsg = function (data) {
        if (data.type === 'warmup_progress' || data.type === 'warmup_complete') {
            warmupSawEvent = true;
            armWarmupWatchdog();
        }
        return _origHandleWarmup(data);
    };

    // ── AGENT NAME (fetched from /api/config) ──
    let agentName = 'CAIRN Enterprise Trust Platform';
    async function loadAgentName() {
        try {
            const res = await fetch('/api/config');
            const data = await res.json();
            agentName = data.agentName || 'CAIRN Enterprise Trust Platform';
            // Update all dynamic name placeholders in the HTML
            const logoEl = document.getElementById('logo-name');
            const titleEl = document.getElementById('page-title');
            if (logoEl) logoEl.textContent = 'CAIRN';
            if (titleEl) titleEl.textContent = 'CAIRN Trust Fabric';
            // The splash now carries the CAIRN lockup, so this line is the
            // operator's own name for their instance — shown only when it
            // differs. Printing "CAIRN TRUST FABRIC" underneath a logo that
            // already says it is noise, and printing it in place of the logo
            // meant renaming the agent rebranded the product.
            if (warmupAgentName) {
                const isDefault = /^cairn( trust fabric)?$/i.test(String(agentName || '').trim());
                if (isDefault) {
                    warmupAgentName.textContent = '';
                    warmupAgentName.style.opacity = 0;
                } else {
                    warmupAgentName.textContent = agentName.toUpperCase();
                    warmupAgentName.style.opacity = 1;
                }
            }

            const ttsTestInput = document.getElementById('tts-test-input');
            if (ttsTestInput) {
                ttsTestInput.value = `Hello, I am ${agentName}. All systems are operating normally.`;
            }

            // Update all paragraph spans mentioning the agent
            document.querySelectorAll('.dynamic-agent-name').forEach((el) => {
                el.textContent = agentName;
            });
        } catch (e) {
            console.warn('Could not load agent config:', e);
        }
    }
    loadAgentName();

    navBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            navBtns.forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            const targetId = btn.getAttribute('data-target');
            views.forEach((v) => {
                v.classList.remove('active');
                if (v.id === targetId) {
                    v.classList.add('active');
                    // Capacity first, then the grid: the fit line on each card
                    // reads from the capacity payload, and rendering the grid
                    // first would draw every card with no fit stated and then
                    // silently correct itself a moment later.
                    if (targetId === 'models-view') loadHostCapacity().then(fetchModels, fetchModels);
                    if (targetId === 'vault-view') fetchScripts();
                    if (targetId === 'console-view') chatInput.focus();
                    if (targetId === 'settings-view') {
                        refreshSettingsView();
                        // Probed on open rather than cached from boot: Docker can
                        // be started or stopped between the two, and a badge
                        // reading "ready" for a runtime that stopped being ready
                        // is the failure this panel exists to prevent.
                        renderLanguagePanel();
                        renderPriceProposals();
                    }
                    if (targetId === 'connectors-view') fetchConnectors();
                }
            });
        });
    });

    document.getElementById('btn-refresh-connectors')?.addEventListener('click', (e) => {
        e.preventDefault();
        fetchConnectors();
    });

    document.getElementById('btn-add-connector')?.addEventListener('click', (e) => {
        e.preventDefault();
        window._openConnectorModal(null);
    });

    document.getElementById('btn-discover-connectors')?.addEventListener('click', (e) => {
        e.preventDefault();
        window._triggerAutoDiscovery();
    });

    // ── GLASSMORPHISM ENTERPRISE DIALOG SYSTEM ──
    window.cairnAlert = function (message, title = 'CAIRN Trust Fabric') {
        return new Promise((resolve) => {
            const modal = document.getElementById('cairn-dialog-modal');
            const titleEl = document.getElementById('cairn-dialog-title');
            const msgEl = document.getElementById('cairn-dialog-message');
            const okBtn = document.getElementById('cairn-dialog-ok-btn');
            const cancelBtn = document.getElementById('cairn-dialog-cancel-btn');

            if (!modal || !titleEl || !msgEl || !okBtn) {
                console.warn('[cairnAlert Fallback]', title, message);
                return resolve();
            }

            titleEl.textContent = title;
            msgEl.textContent = message;
            if (cancelBtn) cancelBtn.style.display = 'none';
            modal.style.display = 'flex';

            const handleOk = () => {
                modal.style.display = 'none';
                okBtn.removeEventListener('click', handleOk);
                resolve();
            };

            okBtn.addEventListener('click', handleOk);
        });
    };

    window.cairnConfirm = function (message, title = 'CAIRN Confirmation') {
        return new Promise((resolve) => {
            const modal = document.getElementById('cairn-dialog-modal');
            const titleEl = document.getElementById('cairn-dialog-title');
            const msgEl = document.getElementById('cairn-dialog-message');
            const okBtn = document.getElementById('cairn-dialog-ok-btn');
            const cancelBtn = document.getElementById('cairn-dialog-cancel-btn');

            if (!modal || !titleEl || !msgEl || !okBtn) {
                return resolve(true);
            }

            titleEl.textContent = title;
            msgEl.textContent = message;
            if (cancelBtn) cancelBtn.style.display = 'inline-flex';
            modal.style.display = 'flex';

            const handleOk = () => {
                modal.style.display = 'none';
                cleanup();
                resolve(true);
            };

            const handleCancel = () => {
                modal.style.display = 'none';
                cleanup();
                resolve(false);
            };

            const cleanup = () => {
                okBtn.removeEventListener('click', handleOk);
                cancelBtn.removeEventListener('click', handleCancel);
            };

            okBtn.addEventListener('click', handleOk);
            cancelBtn.addEventListener('click', handleCancel);
        });
    };

    // Override native browser alert & confirm popups
    window.alert = function (msg) {
        return window.cairnAlert(msg);
    };
    window.confirm = function (msg) {
        return window.cairnConfirm(msg);
    };

    let cachedConnectors = [];

    async function fetchConnectors() {
        const grid = document.getElementById('connectors-grid');
        if (!grid) return;
        grid.innerHTML =
            '<div class="model-fleet-card loading"><div>Loading enterprise connectors...</div></div>';

        try {
            const res = await fetch('/api/v2/connectors');
            const data = await res.json();
            const connectors = data.connectors || [];
            cachedConnectors = connectors;

            if (connectors.length === 0) {
                grid.innerHTML =
                    '<div class="model-fleet-card"><div>No enterprise connectors registered.</div></div>';
                return;
            }

            grid.innerHTML = connectors
                .map((c) => {
                    const statusColor =
                        c.status === 'ONLINE'
                            ? '#10b981'
                            : c.status === 'UNCONFIGURED'
                              ? '#f59e0b'
                              : '#ef4444';
                    return `
                    <div class="model-fleet-card" style="border: 1px solid rgba(255,255,255,0.08); background: rgba(15,23,42,0.6); border-radius: 12px; padding: 1.25rem; display: flex; flex-direction: column; justify-content: space-between;">
                        <div>
                            <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 0.75rem;">
                                <h3 style="margin: 0; font-size: var(--text-lg); font-weight: var(--weight-medium); font-family: var(--font-sans); color: #f8fafc; letter-spacing: var(--tracking-tight);">${c.name}</h3>
                                <span style="background: ${statusColor}18; color: ${statusColor}; border: 1px solid ${statusColor}33; padding: 2px 8px; border-radius: 12px; font-size: var(--text-xs); font-family: var(--font-mono); font-weight: var(--weight-medium);">${c.status}</span>
                            </div>
                            <div style="font-family: var(--font-mono); font-size: var(--text-xs); color: #94a3b8; margin-bottom: 0.4rem; word-break: break-all;">
 Endpoint: <span style="color: #38bdf8;">${c.endpoint || 'Not configured'}</span>
                            </div>
                            <div style="font-family: var(--font-mono); font-size: var(--text-xs); color: #94a3b8; margin-bottom: 1.2rem;">
 Auth Method: <span style="color: #a8f5c5;">${c.authType || 'NONE'}</span>
                            </div>
                        </div>
                        <div style="display: flex; gap: 0.4rem; flex-wrap: wrap;">
                            <button onclick="window._openConnectorModal('${c.id}')" style="background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.3); color: #38bdf8; border-radius: 6px; padding: 0.4rem 0.65rem; font-size: var(--text-xs); cursor: pointer; flex: 1; display: flex; align-items: center; justify-content: center; gap: 0.3rem;"><i class="fas fa-cog"></i> Configure</button>
                            <button onclick="window._testConnector('${c.id}')" style="background: rgba(59, 130, 246, 0.15); border: 1px solid rgba(59, 130, 246, 0.3); color: #63b3ff; border-radius: 6px; padding: 0.4rem 0.65rem; font-size: var(--text-xs); cursor: pointer; flex: 1; display: flex; align-items: center; justify-content: center; gap: 0.3rem;"><i class="fas fa-plug"></i> Test</button>
                            <button onclick="window._syncConnector('${c.id}')" style="background: rgba(16, 185, 129, 0.15); border: 1px solid rgba(16, 185, 129, 0.3); color: #10b981; border-radius: 6px; padding: 0.4rem 0.65rem; font-size: var(--text-xs); cursor: pointer; flex: 1; display: flex; align-items: center; justify-content: center; gap: 0.3rem;"><i class="fas fa-sync"></i> Sync</button>
                            <button onclick="window._deleteConnector('${c.id}')" style="background: rgba(239, 68, 68, 0.15); border: 1px solid rgba(239, 68, 68, 0.35); color: #ef4444; border-radius: 6px; padding: 0.4rem 0.65rem; font-size: var(--text-xs); cursor: pointer; flex: 1; display: flex; align-items: center; justify-content: center; gap: 0.3rem;"><i class="fas fa-trash-alt"></i> Delete</button>
                        </div>
                    </div>
                `;
                })
                .join('');
        } catch (err) {
            grid.innerHTML = `<div class="model-fleet-card" style="color: #ef4444;">Failed to load connectors: ${err.message}</div>`;
        }
    }

    window._updateConnectorTypeHint = function (type) {
        const hintEl = document.getElementById('conn-type-help-hint');
        if (!hintEl) return;
        const hints = {
            CUSTOM_REST:
                ' <strong>Custom REST API:</strong> Enter your base API URL (e.g., <code>https://api.company.com/v1</code>) and secret token. CAIRN will validate connection and index endpoints into Trust Memory.',
            CUSTOM_MCP:
                ' <strong>Custom MCP Server:</strong> Enter stdio command string (e.g., <code>npx -y @modelcontextprotocol/server-jira</code>) or SSE URL. CAIRN auto-discovers tools & schemas.',
            CUSTOM_GRAPHQL:
                ' <strong>Custom GraphQL:</strong> Enter GraphQL endpoint URL and authorization token. CAIRN executes introspection queries to discover schema types.',
            WEB_SCRAPER:
                ' <strong>Web / Intranet Scraper:</strong> Enter intranet base URL (e.g., <code>https://wiki.company.internal</code>). CAIRN periodically indexes docs into ATLAS RAG memory.',
            CUSTOM_WEBHOOK:
                ' <strong>Custom Webhook Listener:</strong> Enter ingestion endpoint URL. CAIRN listens for incoming payload events and signs audit traces.',
            GITHUB: ' <strong>GitHub Enterprise:</strong> Enter GitHub API URL and Personal Access Token (PAT) with repo scope.',
            JIRA: ' <strong>Atlassian Jira:</strong> Enter Jira Cloud/Server domain and API token with read/write access.',
            SHAREPOINT:
                ' <strong>Microsoft SharePoint / Azure AD:</strong> Enter Graph API endpoint and Azure AD Client Secret for SharePoint document access.',
            CONFLUENCE: ' <strong>Atlassian Confluence:</strong> Enter Confluence base URL and API token.',
            SERVICENOW:
                ' <strong>ServiceNow Enterprise:</strong> Enter ServiceNow instance URL and OAuth token.',
            GITLAB: ' <strong>GitLab Enterprise:</strong> Enter GitLab host URL and Personal Access Token.',
            LOCAL_WORKSPACE:
                ' <strong>Local Workspace:</strong> Enter absolute folder path to index local source code into vector memory.',
        };
        hintEl.innerHTML = hints[type] || hints.CUSTOM_REST;
    };

    window._openConnectorModal = function (id) {
        const modal = document.getElementById('cairn-connector-modal');
        const titleEl = document.getElementById('connector-modal-title');
        if (!modal) return;

        const idInput = document.getElementById('conn-edit-id');
        const nameInput = document.getElementById('conn-edit-name');
        const typeSelect = document.getElementById('conn-edit-type');
        const authtypeSelect = document.getElementById('conn-edit-authtype');
        const endpointInput = document.getElementById('conn-edit-endpoint');
        const tokenInput = document.getElementById('conn-edit-token');
        const orgInput = document.getElementById('conn-edit-org');
        const clientidInput = document.getElementById('conn-edit-clientid');

        if (id) {
            const conn = cachedConnectors.find((c) => c.id === id);
            if (conn) {
                titleEl.textContent = `Configure ${conn.name}`;
                idInput.value = conn.id;
                nameInput.value = conn.name || '';
                typeSelect.value = conn.type || 'GITHUB';
                authtypeSelect.value = conn.authType || 'PAT_OR_OAUTH2';
                endpointInput.value = conn.endpoint || '';
                tokenInput.value =
                    conn.config?.token || conn.config?.apiToken || conn.config?.clientSecret || '';
                orgInput.value = conn.config?.org || conn.config?.domain || conn.config?.tenantId || '';
                clientidInput.value = conn.config?.repo || conn.config?.clientId || '';
            } else {
                titleEl.textContent = 'Add Enterprise Connector';
                idInput.value = '';
                nameInput.value = '';
                typeSelect.value = 'CUSTOM_REST';
                authtypeSelect.value = 'PAT_OR_OAUTH2';
                endpointInput.value = '';
                tokenInput.value = '';
                orgInput.value = '';
                clientidInput.value = '';
            }
        } else {
            titleEl.textContent = 'Add Enterprise Connector (REST, MCP, API, Web)';
            idInput.value = '';
            nameInput.value = '';
            typeSelect.value = 'CUSTOM_REST';
            authtypeSelect.value = 'PAT_OR_OAUTH2';
            endpointInput.value = '';
            tokenInput.value = '';
            orgInput.value = '';
            clientidInput.value = '';
        }

        window._updateConnectorTypeHint(typeSelect.value);
        modal.style.display = 'flex';
    };

    window._closeConnectorModal = function () {
        const modal = document.getElementById('cairn-connector-modal');
        if (modal) modal.style.display = 'none';
    };

    document.getElementById('btn-save-connector')?.addEventListener('click', async () => {
        const id = document.getElementById('conn-edit-id').value;
        const name = document.getElementById('conn-edit-name').value.trim();
        const type = document.getElementById('conn-edit-type').value;
        const authType = document.getElementById('conn-edit-authtype').value;
        const endpoint = document.getElementById('conn-edit-endpoint').value.trim();
        const token = document.getElementById('conn-edit-token').value.trim();
        const org = document.getElementById('conn-edit-org').value.trim();
        const clientId = document.getElementById('conn-edit-clientid').value.trim();

        if (!name || !endpoint) {
            window.cairnAlert('Connector Name and Endpoint URL are required.', 'Validation Error');
            return;
        }

        const payload = {
            id: id || undefined,
            name,
            type,
            authType,
            endpoint,
            config: {
                token,
                apiToken: token,
                clientSecret: token,
                org,
                domain: org,
                tenantId: org,
                repo: clientId,
                clientId,
            },
        };

        try {
            const res = await fetch('/api/v2/connectors', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const saved = await res.json();
            window._closeConnectorModal();

            // Run instant connection test
            const testRes = await fetch(`/api/v2/connectors/${saved.id}/test`, { method: 'POST' });
            const testData = await testRes.json();

            await window.cairnAlert(
                `Connector "${saved.name}" saved successfully!\n\nStatus: ${testData.status}\nMessage: ${testData.message}`,
                'Connector Configuration Saved',
            );
            fetchConnectors();
        } catch (err) {
            window.cairnAlert(`Failed to save connector: ${err.message}`, 'Error');
        }
    });

    document.getElementById('btn-toggle-token-vis')?.addEventListener('click', () => {
        const input = document.getElementById('conn-edit-token');
        if (input) {
            input.type = input.type === 'password' ? 'text' : 'password';
        }
    });

    window._testConnector = async function (id) {
        try {
            const res = await fetch(`/api/v2/connectors/${id}/test`, { method: 'POST' });
            const data = await res.json();
            await window.cairnAlert(
                `[Connection Test Result]\n\nStatus: ${data.status}\nLatency: ${data.latencyMs}ms\nMessage: ${data.message}`,
                'Connection Test',
            );
            fetchConnectors();
        } catch (err) {
            window.cairnAlert(`Connection test failed: ${err.message}`, 'Test Failed');
        }
    };

    window._syncConnector = async function (id) {
        try {
            const res = await fetch(`/api/v2/connectors/${id}/sync`, { method: 'POST' });
            const data = await res.json();
            await window.cairnAlert(
                `[ATLAS Evidence Ingestion Complete]\n\nIngested Items: ${data.ingestedCount}\nEvidence IDs: ${(data.evidenceIds || []).join(', ')}`,
                'ATLAS Sync Result',
            );
        } catch (err) {
            window.cairnAlert(`Sync failed: ${err.message}`, 'Sync Error');
        }
    };

    window._deleteConnector = async function (id) {
        const conn = cachedConnectors.find((c) => c.id === id);
        const connName = conn ? conn.name : id;
        const confirmed = await window.cairnConfirm(
            `SECURITY & GOVERNANCE APPROVAL REQUIRED\n\nDeleting connector "${connName}" [${id}] will un-index its endpoints from ATLAS Trust Memory and erase stored credentials.\n\nDo you explicitly approve this deletion?`,
            'Confirm Connector Deletion (TRUST Plane Approval)',
        );
        if (!confirmed) return;

        try {
            await fetch(`/api/v2/connectors/${id}`, { method: 'DELETE' });
            await fetch('/api/audit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'DELETE_CONNECTOR',
                    connectorId: id,
                    connectorName: connName,
                    userApproved: true,
                    timestamp: new Date().toISOString(),
                }),
            });
            await window.cairnAlert(
                `Connector "${connName}" successfully deleted. Evidence log recorded.`,
                'Deletion Approved',
            );
            fetchConnectors();
        } catch (err) {
            window.cairnAlert(`Failed to delete connector: ${err.message}`, 'Error');
        }
    };

    let discoveredList = [];

    window._triggerAutoDiscovery = async function () {
        const modal = document.getElementById('cairn-discovery-modal');
        const listContainer = document.getElementById('discovery-results-list');
        if (!modal || !listContainer) return;

        listContainer.innerHTML =
            '<div style="color: #38bdf8; text-align: center; padding: 1rem;"><i class="fas fa-spinner fa-spin"></i> Scanning local workspace & environment for endpoints...</div>';
        modal.style.display = 'flex';

        try {
            const res = await fetch('/api/v2/connectors/discover', { method: 'POST' });
            const data = await res.json();
            discoveredList = data.discovered || [];

            if (discoveredList.length === 0) {
                listContainer.innerHTML =
                    '<div style="color: #94a3b8; text-align: center; padding: 1rem;">No new enterprise endpoints discovered.</div>';
                return;
            }

            listContainer.innerHTML = discoveredList
                .map(
                    (d, index) => `
                <div style="display: flex; align-items: center; justify-content: space-between; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 0.75rem 1rem;">
                    <div style="display: flex; align-items: center; gap: 0.75rem;">
                        <input type="checkbox" id="disc-item-${index}" checked style="width: 16px; height: 16px; accent-color: #38bdf8;">
                        <div>
                            <div style="font-weight: var(--weight-medium); color: #f8fafc; font-size: var(--text-md);">${d.name}</div>
                            <div style="font-family: var(--font-mono); font-size: var(--text-xs); color: #38bdf8;">${d.endpoint}</div>
                            <div style="font-size: var(--text-xs); color: #94a3b8;">Source: ${d.detectedSource}</div>
                        </div>
                    </div>
                    <span style="background: rgba(168, 85, 247, 0.2); color: #c084fc; border: 1px solid rgba(168, 85, 247, 0.3); padding: 2px 8px; border-radius: 6px; font-size: var(--text-xs); font-family: var(--font-mono);">${d.type}</span>
                </div>
            `,
                )
                .join('');
        } catch (err) {
            listContainer.innerHTML = `<div style="color: #ef4444; padding: 1rem;">Discovery error: ${err.message}</div>`;
        }
    };

    window._closeDiscoveryModal = function () {
        const modal = document.getElementById('cairn-discovery-modal');
        if (modal) modal.style.display = 'none';
    };

    document.getElementById('btn-import-discovered')?.addEventListener('click', async () => {
        let importedCount = 0;
        for (let i = 0; i < discoveredList.length; i++) {
            const cb = document.getElementById(`disc-item-${i}`);
            if (cb && cb.checked) {
                const item = discoveredList[i];
                await fetch('/api/v2/connectors', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        name: item.name,
                        type: item.type,
                        endpoint: item.endpoint,
                        authType: item.recommendedAuthType,
                    }),
                });
                importedCount++;
            }
        }
        window._closeDiscoveryModal();
        await window.cairnAlert(
            `Successfully imported ${importedCount} endpoint(s) into ATLAS!`,
            'Auto-Discovery Ingestion',
        );
        fetchConnectors();
    });

    // ── PROACTIVE FIRST-RUN ONBOARDING WIZARD ──
    let prereqCheckData = null; // cached results from prerequisites API

    // Renders a single checklist row with icon, label, status badge, and optional action
    function renderPrereqRow(icon, label, status, detail, installLink, command) {
        const isOk = status === 'PASSED';
        const isMissing = status === 'MISSING';
        const color = isOk ? '#10b981' : isMissing ? '#ef4444' : '#f59e0b';
        const badgeText = isOk ? 'OK' : isMissing ? 'Missing' : status === 'OPTIONAL' ? 'Optional' : 'Check';
        let actionHtml = '';
        if (!isOk && installLink) {
            actionHtml += `<a href="#" onclick="window._openExternalLink('${installLink}')" style="font-size: var(--text-xs); color:#38bdf8; display:block; margin-top:0.2rem;"><i class="fas fa-external-link-alt"></i> Download / Install</a>`;
        }
        if (!isOk && command) {
            actionHtml += `<code style="font-size: var(--text-xs); color:#a5f3fc; display:block; background:rgba(0,0,0,0.35); border-radius:4px; padding:0.2rem 0.4rem; margin-top:0.3rem; word-break:break-all;">${command}</code>`;
        }
        if (!isOk && detail) {
            actionHtml += `<div style="font-size: var(--text-xs); color:#94a3b8; margin-top:0.2rem;">${detail}</div>`;
        }
        return `<div style="display:flex; align-items:flex-start; gap:0.75rem; padding:0.6rem 0.75rem; background:rgba(255,255,255,0.03); border-radius:8px; border-left:3px solid ${color};">
            <i class="${icon}" style="color:${color}; font-size: var(--text-lg); margin-top:0.1rem; width:20px; flex-shrink:0;"></i>
            <div style="flex:1; min-width:0;">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem;">
                    <span style="font-weight: var(--weight-medium); color:#e2e8f0; font-size: var(--text-md);">${label}</span>
                    <span style="font-size: var(--text-2xs); font-weight: var(--weight-semibold); color:${color}; background:rgba(255,255,255,0.06); padding:0.15rem 0.5rem; border-radius:12px; white-space:nowrap;">${badgeText}</span>
                </div>
                ${isOk && detail ? `<div style="font-size: var(--text-xs); color:#64748b; margin-top:0.1rem;">${detail}</div>` : ''}
                ${actionHtml}
            </div>
        </div>`;
    }

    async function runPrereqCheck() {
        const listEl = document.getElementById('prereq-checklist');
        if (!listEl) return;
        listEl.innerHTML =
            '<div style="text-align:center; padding:1.5rem; color:#64748b;"><i class="fas fa-spinner fa-spin"></i> Running system checks...</div>';

        let prereqs = {};
        let configStatus = { hasApiKey: false, ollamaReady: false, installedModels: [] };

        try {
            const [prereqRes, cfgRes] = await Promise.all([
                fetch('/api/system/prerequisites'),
                fetch('/api/onboarding/status'),
            ]);
            if (prereqRes.ok) prereqs = await prereqRes.json();
            if (cfgRes.ok) {
                const cfg = await cfgRes.json();
                configStatus.hasApiKey = cfg.hasApiKey || false;
                configStatus.ollamaReady = cfg.ollamaReady || false;
                configStatus.installedModels = cfg.installedModels || [];
            }
        } catch (e) {
            listEl.innerHTML =
                '<div style="color:#ef4444; padding:0.5rem;">Could not reach backend. Please wait and retry.</div>';
            return;
        }

        prereqCheckData = { prereqs, configStatus };

        // Build checklist rows
        let html = '';
        if (prereqs.os)
            html += renderPrereqRow(
                'fas fa-desktop',
                prereqs.os.name,
                prereqs.os.status,
                prereqs.os.details,
                null,
                null,
            );
        if (prereqs.node)
            html += renderPrereqRow(
                'fab fa-node-js',
                prereqs.node.name,
                prereqs.node.status,
                prereqs.node.details,
                prereqs.node.installLink,
                null,
            );
        if (prereqs.git)
            html += renderPrereqRow(
                'fab fa-git-alt',
                prereqs.git.name,
                prereqs.git.status,
                prereqs.git.details,
                prereqs.git.installLink,
                prereqs.git.command,
            );

        // Ollama row — synthesise from prereqs + config-status
        const ollamaStatus = prereqs.ollama || {};
        const ollamaRowStatus = configStatus.ollamaReady ? 'PASSED' : ollamaStatus.status || 'UNKNOWN';
        const ollamaDetail = configStatus.ollamaReady
            ? `Running — ${configStatus.installedModels.length} model(s) installed`
            : ollamaStatus.details || 'Not detected';
        html += renderPrereqRow(
            'fas fa-brain',
            'Ollama LLM Engine',
            ollamaRowStatus,
            ollamaDetail,
            'https://ollama.com',
            'winget install Ollama.Ollama',
        );

        // API Key row
        const keyStatus = configStatus.hasApiKey ? 'PASSED' : 'OPTIONAL';
        const keyDetail = configStatus.hasApiKey
            ? 'Gemini API key configured'
            : 'Not set. CAIRN works with local models without it.';
        html += renderPrereqRow('fas fa-key', 'Cloud API Key (Gemini)', keyStatus, keyDetail, null, null);

        listEl.innerHTML = html;

        // Show API key entry banner if missing
        const apikeyBanner = document.getElementById('prereq-apikey-banner');
        if (apikeyBanner) apikeyBanner.style.display = configStatus.hasApiKey ? 'none' : 'block';

        // Show no-models banner if Ollama up but 0 models
        const noModelsBanner = document.getElementById('prereq-no-models-banner');
        if (noModelsBanner)
            noModelsBanner.style.display =
                configStatus.ollamaReady && configStatus.installedModels.length === 0 ? 'block' : 'none';
    }

    async function checkOnboardingStatus() {
        try {
            const res = await fetch('/api/onboarding/status');
            const data = await res.json();
            if (!data.completed) {
                window._showOnboardingWizard();
            }
        } catch {
            // Ignore if backend offline
        }
    }

    let currentOnboardingStep = 0;

    window._showOnboardingWizard = function () {
        const wizard = document.getElementById('cairn-onboarding-wizard');
        if (!wizard) return;
        currentOnboardingStep = 0;
        const sub = document.getElementById('onboarding-wizard-subtitle');
        if (sub) sub.textContent = 'System Prerequisites Check';
        const s0 = document.getElementById('onboarding-step-0');
        const s1 = document.getElementById('onboarding-step-1');
        const s2 = document.getElementById('onboarding-step-2');
        if (s0) s0.style.display = 'block';
        if (s1) s1.style.display = 'none';
        if (s2) s2.style.display = 'none';
        const nextBtn = document.getElementById('btn-onboarding-next');
        if (nextBtn) nextBtn.innerHTML = '<i class="fas fa-arrow-right"></i> Next: System OK →';
        wizard.style.display = 'flex';
        // Kick off prereq check in background
        runPrereqCheck();
    };

    window._nextOnboardingStep = function () {
        if (currentOnboardingStep === 0) {
            currentOnboardingStep = 1;
            const sub = document.getElementById('onboarding-wizard-subtitle');
            if (sub) sub.textContent = 'Interactive Onboarding & Initialisation Assistant';
            document.getElementById('onboarding-step-0').style.display = 'none';
            document.getElementById('onboarding-step-1').style.display = 'block';
            document.getElementById('onboarding-step-2').style.display = 'none';
            document.getElementById('btn-onboarding-next').innerHTML =
                '<i class="fas fa-arrow-right"></i> Next: ATLAS Connectors';
        } else if (currentOnboardingStep === 1) {
            currentOnboardingStep = 2;
            document.getElementById('onboarding-step-1').style.display = 'none';
            document.getElementById('onboarding-step-2').style.display = 'block';
            document.getElementById('btn-onboarding-next').innerHTML =
                '<i class="fas fa-check"></i> Complete Setup';
        } else {
            window._dismissOnboarding();
        }
    };

    // Save API key from prereq wizard step
    window._saveApiKey = async function () {
        const input = document.getElementById('prereq-apikey-input');
        const statusEl = document.getElementById('prereq-apikey-status');
        const btn = document.getElementById('prereq-apikey-save-btn');
        if (!input || !input.value.trim()) return;
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
        try {
            const res = await fetch('/api/system/set-api-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ geminiApiKey: input.value.trim() }),
            });
            if (res.ok) {
                if (statusEl) {
                    statusEl.style.display = 'block';
                    statusEl.style.color = '#10b981';
                    statusEl.textContent = 'OK API key saved successfully! Re-checking prerequisites...';
                }
                document.getElementById('prereq-apikey-banner').style.display = 'none';
                // Re-run checks to update the checklist
                setTimeout(runPrereqCheck, 400);
            } else {
                if (statusEl) {
                    statusEl.style.display = 'block';
                    statusEl.style.color = '#ef4444';
                    statusEl.textContent = 'FAIL Failed to save key. Check the value and try again.';
                }
            }
        } catch {
            if (statusEl) {
                statusEl.style.display = 'block';
                statusEl.style.color = '#ef4444';
                statusEl.textContent = 'FAIL Network error saving key.';
            }
        }
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-save"></i> Save Key';
    };

    // Open external URL (safe in Electron — handled by shell.openExternal via webContents policy, or fallback window.open)
    window._openExternalLink = function (url) {
        try {
            window.open(url, '_blank', 'noopener');
        } catch {
            /* ignore */
        }
    };

    let pendingWelcomeData = null;

    function processWelcomeMessage(data) {
        if (!data || !data.text) return;

        // Clean launch screen: reset chat container so welcome greeting renders in a fresh clean session
        const histEl = document.getElementById('chat-history');
        if (histEl) {
            histEl.innerHTML = '';
        }
        chatMessages = [];
        activeConvId = null;

        addMessage('agent', data.text);
        chatMessages.push({ role: 'assistant', content: data.text });
        playVoice(data.text);
        pendingWelcomeData = null;

        // Register clean new conversation session on backend
        fetch('/api/conversations/new', { method: 'POST' })
            .then((res) => res.json())
            .then((conv) => {
                activeConvId = conv.id;
                renderConvList();
            })
            .catch(() => {});
    }

    window._dismissOnboarding = async function () {
        const wizard = document.getElementById('cairn-onboarding-wizard');
        if (wizard) wizard.style.display = 'none';
        try {
            await fetch('/api/onboarding/complete', { method: 'POST' });
        } catch {
            // Ignore
        }

        if (pendingWelcomeData) {
            console.log('[ONBOARDING] Onboarding setup completed/dismissed. Triggering welcome greeting...');
            setTimeout(() => {
                processWelcomeMessage(pendingWelcomeData);
            }, 300);
        }
    };

    // Initialize Onboarding check on page load
    setTimeout(checkOnboardingStatus, 800);

    // Immediately pre-fetch connectors & capabilities post-boot so tabs load instantly with 0ms delay
    setTimeout(() => {
        fetchConnectors();
        if (typeof window._loadCapabilities === 'function') window._loadCapabilities();
        if (typeof refreshSettingsView === 'function') refreshSettingsView();
    }, 100);

    document.getElementById('btn-rerun-setup')?.addEventListener('click', async (e) => {
        e.preventDefault();
        const confirmed = await window.cairnConfirm(
            'RUN INTERACTIVE SETUP ASSISTANT\n\nThis will launch the guided CAIRN Trust Fabric initialization wizard.\n\nStrict Governance Guarantee:\n- Existing connectors, keys, or model configurations are NEVER replaced or deleted without your explicit approval.\n- All actions create an evidence-backed COMPASS audit log.\n\nDo you approve launching the setup assistant now?',
            'Run Setup Assistant',
        );
        if (!confirmed) return;

        try {
            await fetch('/api/audit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'RERUN_SETUP_ASSISTANT_LAUNCHED',
                    userApproved: true,
                    timestamp: new Date().toISOString(),
                }),
            });
        } catch {}

        window._showOnboardingWizard();
    });

    document.getElementById('btn-run-benchmark')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof window._runBenchmark === 'function') window._runBenchmark();
    });
    document.getElementById('btn-refresh-fleet')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof window._refreshFleet === 'function') window._refreshFleet();
    });
    document.getElementById('btn-health-report')?.addEventListener('click', (e) => {
        e.preventDefault();
        if (typeof window._generateHealthReport === 'function') window._generateHealthReport();
    });

    // Self-contained settings refresh — does not depend on window._loadHealthSettings
    // being defined in the later inline <script> tag.
    async function refreshSettingsView(_retry = 0) {
        try {
            const [healthRes, overRes, prefRes] = await Promise.all([
                fetch('/api/system/health'),
                fetch('/api/settings/fleet-overrides'),
                fetch('/api/fleet/role-preference'),
            ]);

            if (!healthRes.ok) {
                if (_retry < 10) setTimeout(() => refreshSettingsView(_retry + 1), 2000);
                return;
            }

            const health = await healthRes.json();
            const modelKeys = Object.keys(health.models || {});

            // If registry is still empty (fleet still booting), retry
            if (modelKeys.length === 0 && _retry < 10) {
                const inv = document.getElementById('ui-fleet-inventory');
                if (inv)
                    inv.innerHTML = `<div class="fleet-inventory-empty">Waiting for fleet... (${_retry + 1}/10)</div>`;
                setTimeout(() => refreshSettingsView(_retry + 1), 2000);
                return;
            }

            // Fleet panels — one renderer, shared with index.html's refresh path.
            renderFleetPanels(health);

            // ADR-0022. Deliberately not awaited: probing endpoints crosses a
            // network, and the rest of the settings view must not wait on a host
            // that may be down.
            loadInferencePanel();

            // ── Telemetry ────────────────────────────────────────────────────
            const tokensEl = document.getElementById('ui-health-tokens');
            if (tokensEl && health.metrics) {
                tokensEl.textContent = `Total Tokens: ${(health.metrics.tokensGenerated || 0).toLocaleString()} | API Calls: ${(health.metrics.localInferences || 0).toLocaleString()}`;
            }
            const memEl = document.getElementById('ui-health-mem');
            if (memEl && health.hardware) {
                memEl.textContent = `RAM: ${health.hardware.memory}% used | CPU: ${health.hardware.cpu}% | VRAM: ${health.hardware.vram}%`;
            }
            const issuesEl = document.getElementById('ui-health-issues');
            if (issuesEl) {
                issuesEl.innerHTML = (health.issues || [])
                    .map((i) => `<div><i class="fas fa-exclamation-triangle"></i> ${i}</div>`)
                    .join('');
            }

            // ── Fleet override dropdowns and sliders ─────────────────────────
            const overrides = overRes.ok ? (await overRes.json()).overrides || {} : {};
            const preferences = prefRes.ok ? await prefRes.json() : {};
            await populateRoleControls({ models: health.models, overrides, preferences });

            // Expose for external calls (benchmarks, save-overrides etc.)
            window._jarvisInstalledModels = modelKeys;
            window._jarvisHealthModelsCache = health.models;
            window._jarvisFleetOverrides = overrides;
        } catch (e) {
            console.error('[UI] refreshSettingsView error:', e);
        }
    }

    // ── Published price proposals ────────────────────────────────────────────

    /**
     * Show what the providers publish against what CAIRN charges from.
     *
     * Every row is a PROPOSAL. Nothing here has been applied, and the accept
     * button is the only thing that changes a rate — an automatic updater would
     * put a scraped number straight into the operator's cost figures, and a
     * scraper that misreads a column produces a confident wrong invoice rather
     * than a visible error.
     *
     * A binding CAIRN is not sure about is labelled as such: Google and Anthropic
     * publish marketing names, not API ids, so "Claude Opus 5" to
     * `claude-opus-5` is a suggestion. Attaching a real price to the wrong model
     * is worse than having no price, because it looks right until the bill.
     */
    async function renderPriceProposals() {
        const list = document.getElementById('price-proposals');
        const sourcesEl = document.getElementById('price-sources');
        const activeCardEl = document.getElementById('active-model-pricing-card');
        const searchInput = document.getElementById('price-search-input');
        if (!list) return;

        let data;
        try {
            const res = await fetch('/api/pricing/proposals');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            data = await res.json();
        } catch (e) {
            list.innerHTML = `<div class="fleet-inventory-empty">Could not read price proposals: ${escapeHtml(e.message)}</div>`;
            return;
        }

        if (sourcesEl) {
            // A source that could not be read is stated. Silence here would be
            // indistinguishable from "checked, nothing changed".
            const failed = (data.sources || []).filter((s) => !s.ok);
            sourcesEl.innerHTML = failed
                .map(
                    (s) =>
                        `<div><strong>${escapeHtml(s.provider)} pricing page could not be read:</strong> ${escapeHtml(s.reason || 'unknown')}. Rates for this provider are unchanged and may be stale.</div>`,
                )
                .join('');
        }

        const activeModel = data.activeModel || 'gemini-1.5-flash';
        const sheet = data.sheet || {};
        const proposals = data.proposals || [];

        const norm = (s) =>
            String(s || '')
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-|-$/g, '');
        const activeNorm = norm(activeModel);

        // Find active model rate in sheet
        let activeProvider = null;
        let activeRate = null;
        for (const [prov, models] of Object.entries(sheet.providers || {})) {
            if (models && models[activeModel]) {
                activeProvider = prov;
                activeRate = models[activeModel];
                break;
            }
        }
        if (!activeRate) {
            for (const [prov, models] of Object.entries(sheet.providers || {})) {
                for (const [mId, r] of Object.entries(models || {})) {
                    if (mId.toLowerCase() === activeModel.toLowerCase() || norm(mId) === activeNorm) {
                        activeProvider = prov;
                        activeRate = r;
                        break;
                    }
                }
                if (activeRate) break;
            }
        }

        // Check if active model has a pending proposal
        const activeProposal = proposals.find((p) => {
            if (p.modelId === activeModel) return true;
            if (p.modelId && norm(p.modelId) === activeNorm) return true;
            if (p.displayName && norm(p.displayName) === activeNorm) return true;
            return false;
        });

        // Render Active Model Card
        if (activeCardEl) {
            const rateStr = activeRate
                ? `$${activeRate.inPerMTok} in / $${activeRate.outPerMTok} out per Mtok`
                : '<span class="lang-badge lang-badge-warn">not on price sheet</span>';
            const asOfStr = sheet.asOf ? `(as of ${escapeHtml(sheet.asOf)})` : '';
            const provStr = activeProvider ? `[${escapeHtml(activeProvider)}] ` : '';

            let alertHtml = '';
            if (activeProposal) {
                const isNew = !activeRate || activeProposal.current === null;
                const icon = isNew
                    ? '<i class="fas fa-info-circle"></i>'
                    : '<i class="fas fa-exclamation-triangle"></i>';
                const color = isNew ? '#60a5fa' : '#fbbf24';
                const label = isNew ? 'Published Rate Found:' : 'Rate Update Published:';
                const btnLabel = isNew ? '<i class="fas fa-plus"></i> Add to Price Sheet' : 'Accept Update';

                alertHtml = `
                <div class="active-model-alert">
                    <div>
                        <strong style="color: ${color};">${icon} ${label}</strong>
                        <span>Proposed rate for active model: <strong>$${activeProposal.proposed.inPerMTok} in / $${activeProposal.proposed.outPerMTok} out</strong> per Mtok</span>
                    </div>
                    <span>
                        <button class="action-btn" data-accept="${escapeHtml(activeProposal.provider)}|${escapeHtml(activeProposal.modelId)}">${btnLabel}</button>
                        <button class="action-btn" data-dismiss="${escapeHtml(activeProposal.provider)}|${escapeHtml(activeProposal.modelId)}">Dismiss</button>
                    </span>
                </div>`;
            }

            activeCardEl.innerHTML = `
            <div class="active-model-box">
                <div class="active-model-header">
                    <div>
                        <span style="font-size: var(--text-xs); text-transform: uppercase; letter-spacing: var(--tracking-wide); color: var(--text-muted);">Active Cloud Model:</span>
                        <div style="font-size: var(--text-base); font-weight: var(--weight-semibold); color: var(--text-main, #f8fafc); margin-top: 0.15rem;">
                            ${provStr}<code>${escapeHtml(activeModel)}</code>
                        </div>
                    </div>
                    <div>
                        <span class="active-model-badge"><i class="fas fa-bolt"></i> Metered Active</span>
                    </div>
                </div>
                <div style="font-size: var(--text-sm); color: var(--text-muted); display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.5rem;">
                    <span>Configured Sheet Rate: <strong style="color: var(--text-main, #f8fafc);">${rateStr}</strong> ${asOfStr}</span>
                </div>
                ${alertHtml}
            </div>`;
        }

        function updateSearchResults() {
            const q = (searchInput?.value || '').trim().toLowerCase();
            const listEl = document.getElementById('price-proposals');
            if (!listEl) return;

            if (!q) {
                const nonActiveProposals = proposals.filter((p) => p !== activeProposal);
                if (nonActiveProposals.length > 0) {
                    listEl.innerHTML = `
                    <div class="price-search-count">
                        <i class="fas fa-info-circle"></i> Active model metered above. Type in search bar above to look up rates for specific models or inspect ${nonActiveProposals.length} published proposal(s).
                    </div>`;
                } else {
                    const when = data.checkedAt ? new Date(data.checkedAt).toLocaleDateString() : 'never';
                    listEl.innerHTML = `<div class="fleet-inventory-empty">No pending price changes. Last checked: ${escapeHtml(when)}.</div>`;
                }
                return;
            }

            const matches = [];
            const seenKeys = new Set();

            for (const p of proposals) {
                const key = `${p.provider}:${p.modelId}`.toLowerCase();
                const text = `${p.provider} ${p.modelId} ${p.displayName || ''}`.toLowerCase();
                if (text.includes(q)) {
                    seenKeys.add(key);
                    matches.push({
                        provider: p.provider,
                        modelId: p.modelId,
                        displayName: p.displayName,
                        sourceUrl: p.sourceUrl,
                        parseBasis: p.parseBasis,
                        bindingBasis: p.bindingBasis,
                        bindingConfident: p.bindingConfident,
                        current: p.current,
                        proposed: p.proposed,
                        hasProposal: true,
                    });
                }
            }

            for (const [prov, models] of Object.entries(sheet.providers || {})) {
                for (const [mId, rate] of Object.entries(models || {})) {
                    const key = `${prov}:${mId}`.toLowerCase();
                    if (seenKeys.has(key)) continue;
                    const text = `${prov} ${mId}`.toLowerCase();
                    if (text.includes(q)) {
                        seenKeys.add(key);
                        matches.push({
                            provider: prov,
                            modelId: mId,
                            displayName: mId,
                            sourceUrl: rate.sourceUrl || null,
                            parseBasis: rate.source || 'configured',
                            bindingBasis: null,
                            bindingConfident: true,
                            current: { inPerMTok: rate.inPerMTok, outPerMTok: rate.outPerMTok },
                            proposed: null,
                            hasProposal: false,
                        });
                    }
                }
            }

            if (!matches.length) {
                listEl.innerHTML = `<div class="fleet-inventory-empty">No models matching &quot;${escapeHtml(q)}&quot;.</div>`;
                return;
            }

            listEl.innerHTML =
                `<div class="price-search-count" style="margin-bottom: 0.5rem;">Found ${matches.length} matching model(s):</div>` +
                matches
                    .map((m) => {
                        const from = m.current
                            ? `${m.current.inPerMTok} / ${m.current.outPerMTok}`
                            : '<span class="lang-badge lang-badge-warn">not on your sheet</span>';
                        const warn =
                            m.hasProposal && !m.bindingConfident
                                ? `<div class="price-warn">Model id is a suggestion: ${escapeHtml(m.bindingBasis)}. Confirm it matches the model you actually call before accepting.</div>`
                                : '';

                        let actionsHtml = '';
                        if (m.hasProposal) {
                            actionsHtml = `
                            <span>
                                <button class="action-btn" data-accept="${escapeHtml(m.provider)}|${escapeHtml(m.modelId)}">Accept</button>
                                <button class="action-btn" data-dismiss="${escapeHtml(m.provider)}|${escapeHtml(m.modelId)}">Dismiss</button>
                            </span>`;
                        } else {
                            const isActive = m.modelId.toLowerCase() === activeModel.toLowerCase();
                            actionsHtml = isActive
                                ? `<span class="active-model-badge"><i class="fas fa-check"></i> Active</span>`
                                : `<span class="lang-badge lang-badge-ready">On Sheet</span>`;
                        }

                        const figureHtml = m.proposed
                            ? `<div class="price-figures">
                                 <span class="price-meta">now ${from}</span>
                                 <span class="lang-badge lang-badge-ready">${m.proposed.inPerMTok} / ${m.proposed.outPerMTok} per Mtok</span>
                               </div>`
                            : `<div class="price-figures">
                                 <span class="lang-badge lang-badge-ready">${m.current.inPerMTok} / ${m.current.outPerMTok} per Mtok</span>
                               </div>`;

                        const srcLink = m.sourceUrl
                            ? ` — <a href="${escapeHtml(m.sourceUrl)}" target="_blank" rel="noopener">source</a>`
                            : '';

                        return `<div class="price-row">
                            <div>
                                <div class="price-model">${escapeHtml(m.provider)} · <code>${escapeHtml(m.modelId)}</code></div>
                                <div class="price-meta">${escapeHtml(m.displayName || '')}${srcLink}</div>
                                ${warn}
                            </div>
                            ${figureHtml}
                            ${actionsHtml}
                        </div>`;
                    })
                    .join('');

            bindActions(listEl);
        }

        function bindActions(container) {
            if (!container) return;
            const post = async (url, attr, btn) => {
                const [provider, modelId] = btn.getAttribute(attr).split('|');
                btn.disabled = true;
                await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ provider, modelId }),
                });
                renderPriceProposals();
            };
            container
                .querySelectorAll('[data-accept]')
                .forEach((b) =>
                    b.addEventListener('click', () =>
                        post('/api/pricing/proposals/accept', 'data-accept', b),
                    ),
                );
            container
                .querySelectorAll('[data-dismiss]')
                .forEach((b) =>
                    b.addEventListener('click', () =>
                        post('/api/pricing/proposals/dismiss', 'data-dismiss', b),
                    ),
                );
        }

        updateSearchResults();
        if (activeCardEl) bindActions(activeCardEl);

        if (searchInput && !searchInput.dataset.bound) {
            searchInput.dataset.bound = 'true';
            searchInput.addEventListener('input', () => {
                updateSearchResults();
            });
        }
    }
    window._renderPriceProposals = renderPriceProposals;

    document.getElementById('btn-check-prices')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        // Says what it is doing: this reaches the internet, deliberately.
        btn.innerHTML = '<i class="fas fa-sync fa-spin"></i> Reading published pricing pages...';
        try {
            await fetch('/api/pricing/check', { method: 'POST' });
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="fas fa-sync"></i> Check published prices now';
            renderPriceProposals();
        }
    });

    // ── Cloud Spend Limits & Gateway Budget (ADR-0010 Phase 1) ───────────────

    async function renderBudgetPanel() {
        const dailySpendEl = document.getElementById('budget-daily-spend-display');
        const monthlySpendEl = document.getElementById('budget-monthly-spend-display');
        const dailyBadgeEl = document.getElementById('budget-daily-limit-badge');
        const monthlyBadgeEl = document.getElementById('budget-monthly-limit-badge');
        const dailyProgressEl = document.getElementById('budget-daily-progress');
        const monthlyProgressEl = document.getElementById('budget-monthly-progress');
        const dailyInput = document.getElementById('input-budget-daily');
        const monthlyInput = document.getElementById('input-budget-monthly');
        const actionSelect = document.getElementById('select-budget-action');

        if (!dailySpendEl) return;

        let data;
        try {
            const res = await fetch('/api/economics/budget');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            data = await res.json();
        } catch (e) {
            return;
        }

        const dailySpend = data.dailySpend || 0;
        const monthlySpend = data.monthlySpend || 0;
        const dailyLimit = data.dailyLimitUSD;
        const monthlyLimit = data.monthlyLimitUSD;
        const action = data.actionOnExceeded || 'fallback_to_local';

        dailySpendEl.textContent = `$${dailySpend.toFixed(4)}`;
        monthlySpendEl.textContent = `$${monthlySpend.toFixed(4)}`;

        if (dailyLimit !== null && dailyLimit > 0) {
            const pct = Math.min(100, Math.round((dailySpend / dailyLimit) * 100));
            dailyBadgeEl.textContent = `Cap: $${dailyLimit.toFixed(2)} (${pct}%)`;
            dailyBadgeEl.className =
                pct >= 100 ? 'lang-badge lang-badge-warn' : 'lang-badge lang-badge-ready';
            dailyProgressEl.style.width = `${pct}%`;
            dailyProgressEl.className = pct >= 80 ? 'budget-progress-fill warn' : 'budget-progress-fill';
            if (dailyInput && !dailyInput.dataset.touched) dailyInput.value = dailyLimit;
        } else {
            dailyBadgeEl.textContent = 'No Daily Cap';
            dailyBadgeEl.className = 'lang-badge lang-badge-ready';
            dailyProgressEl.style.width = '0%';
            dailyProgressEl.className = 'budget-progress-fill';
            if (dailyInput && !dailyInput.dataset.touched) dailyInput.value = '';
        }

        if (monthlyLimit !== null && monthlyLimit > 0) {
            const pct = Math.min(100, Math.round((monthlySpend / monthlyLimit) * 100));
            monthlyBadgeEl.textContent = `Cap: $${monthlyLimit.toFixed(2)} (${pct}%)`;
            monthlyBadgeEl.className =
                pct >= 100 ? 'lang-badge lang-badge-warn' : 'lang-badge lang-badge-ready';
            monthlyProgressEl.style.width = `${pct}%`;
            monthlyProgressEl.className = pct >= 80 ? 'budget-progress-fill warn' : 'budget-progress-fill';
            if (monthlyInput && !monthlyInput.dataset.touched) monthlyInput.value = monthlyLimit;
        } else {
            monthlyBadgeEl.textContent = 'No Monthly Cap';
            monthlyBadgeEl.className = 'lang-badge lang-badge-ready';
            monthlyProgressEl.style.width = '0%';
            monthlyProgressEl.className = 'budget-progress-fill';
            if (monthlyInput && !monthlyInput.dataset.touched) monthlyInput.value = '';
        }

        if (actionSelect && !actionSelect.dataset.touched) {
            actionSelect.value = action;
        }
    }
    window._renderBudgetPanel = renderBudgetPanel;

    document.getElementById('btn-save-budget')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const statusEl = document.getElementById('budget-save-status');
        const dailyInput = document.getElementById('input-budget-daily');
        const monthlyInput = document.getElementById('input-budget-monthly');
        const actionSelect = document.getElementById('select-budget-action');

        btn.disabled = true;
        if (statusEl) statusEl.textContent = 'Saving...';

        try {
            const res = await fetch('/api/economics/budget', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    dailyLimitUSD: dailyInput.value.trim() !== '' ? Number(dailyInput.value) : null,
                    monthlyLimitUSD: monthlyInput.value.trim() !== '' ? Number(monthlyInput.value) : null,
                    actionOnExceeded: actionSelect.value,
                }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            if (statusEl) {
                statusEl.textContent = 'Saved successfully';
                setTimeout(() => {
                    if (statusEl) statusEl.textContent = '';
                }, 3000);
            }
            if (dailyInput) dailyInput.dataset.touched = '';
            if (monthlyInput) monthlyInput.dataset.touched = '';
            if (actionSelect) actionSelect.dataset.touched = '';
            await renderBudgetPanel();
        } catch (err) {
            if (statusEl) statusEl.textContent = `Error: ${err.message}`;
        } finally {
            btn.disabled = false;
        }
    });

    ['input-budget-daily', 'input-budget-monthly', 'select-budget-action'].forEach((id) => {
        document.getElementById(id)?.addEventListener('input', (e) => {
            e.currentTarget.dataset.touched = 'true';
        });
    });

    renderBudgetPanel();

    // ── Language Sandboxes panel (ADR-0013) ──────────────────────────────────

    const LANG_BADGE = {
        ready: ['lang-badge-ready', 'Sandbox ready'],
        'image-missing': ['lang-badge-warn', 'Static only - image not cached'],
        'docker-unavailable': ['lang-badge-warn', 'Static only - Docker not running'],
        unknown: ['lang-badge-none', 'Execution state unknown'],
    };

    /**
     * Render one row per runtime, with execution and syntax as SEPARATE badges.
     *
     * Two badges rather than one is the whole point. They are independent
     * capabilities fixed by different things — pulling an image makes a language
     * runnable and does not give it a parser — so a single "ready" light has to
     * be wrong about one of them, and it would be wrong in the direction that
     * over-promises. An operator told "Go: ready" who then receives static_only
     * was handed a verification-shaped promise nothing had made.
     *
     * Nothing here is declared. Every state comes from the probe the server ran.
     */
    async function renderLanguagePanel() {
        const list = document.getElementById('lang-sandbox-list');
        const integrityEl = document.getElementById('lang-integrity');
        if (!list) return;

        let data;
        try {
            const res = await fetch('/api/sandbox/languages');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            data = await res.json();
        } catch (e) {
            // A panel that cannot report is not a panel that found nothing.
            list.innerHTML = `<div class="fleet-inventory-empty">Could not read runtime capability: ${escapeHtml(e.message)}</div>`;
            return;
        }

        if (integrityEl) {
            // A refused manifest must not look like an absent one — the operator
            // registered those languages and needs to know they are inactive.
            integrityEl.innerHTML = (data.refusals || [])
                .map(
                    (r) =>
                        `<div><strong>${escapeHtml(r.language || 'Manifest')} refused (${escapeHtml(r.reason)}):</strong> ${escapeHtml(r.detail)}</div>`,
                )
                .join('');
        }

        const rows = Object.entries(data.capability || {});
        if (!rows.length) {
            list.innerHTML = '<div class="fleet-inventory-empty">No runtimes are configured.</div>';
            return;
        }

        list.innerHTML = rows
            .map(([name, c]) => {
                const [execCls, execLabel] = LANG_BADGE[c.execution.state] || LANG_BADGE.unknown;
                const syn = c.syntax.usable
                    ? `<span class="lang-badge lang-badge-ready" title="${escapeHtml(c.syntax.checker || '')}">Syntax checked</span>`
                    : `<span class="lang-badge lang-badge-none" title="${escapeHtml(c.syntax.reason || '')}">No syntax checker</span>`;
                const canPull = c.execution.state === 'image-missing';
                const removable = c.source === 'registered';
                return `<div class="lang-row" data-language="${escapeHtml(name)}">
                <div class="fleet-role-name">
                    <span class="fleet-role-title">${escapeHtml(c.displayName || name)}</span>
                    <span class="fleet-role-desc">${escapeHtml(c.execution.image)}</span>
                </div>
                <span class="lang-badge ${execCls}" title="${escapeHtml(c.execution.reason || 'Image is present on this machine.')}">${execLabel}</span>
                ${syn}
                <span class="lang-source">${c.source === 'registered' ? 'registered' : 'built in'}</span>
                <span class="fleet-role-caps" title="${escapeHtml(c.execution.digest || 'No digest recorded for this image.')}">${c.execution.digest ? 'digest pinned' : ''}</span>
                <span>
                    ${
                        canPull
                            ? `<button class="action-btn" data-pull="${escapeHtml(name)}" title="Downloads ${escapeHtml(c.execution.image)}. This is a deliberate network operation and may take several minutes.">Pull &amp; Cache</button>`
                            : ''
                    }
                    ${removable ? `<button class="model-delete-btn" data-remove="${escapeHtml(name)}" aria-label="Remove ${escapeHtml(name)} runtime" title="Remove this runtime">${CarbonIcons.get('trashCan', { size: 16 })}</button>` : ''}
                </span>
            </div>`;
            })
            .join('');

        list.querySelectorAll('[data-pull]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const name = btn.getAttribute('data-pull');
                btn.disabled = true;
                // Says what it is doing, because it is the one thing in CAIRN
                // that deliberately reaches the internet.
                btn.textContent = 'Downloading...';
                try {
                    const res = await fetch(`/api/sandbox/languages/${encodeURIComponent(name)}/pull`, {
                        method: 'POST',
                    });
                    const out = await res.json();
                    if (!out.present) {
                        btn.textContent = 'Pull failed';
                        btn.title = out.reason || out.error || 'Unknown error';
                        btn.disabled = false;
                        return;
                    }
                } catch (e) {
                    btn.textContent = 'Pull failed';
                    btn.title = e.message;
                    btn.disabled = false;
                    return;
                }
                // Re-render from a fresh probe rather than assuming the pull
                // means the badge changed.
                renderLanguagePanel();
            });
        });

        list.querySelectorAll('[data-remove]').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const name = btn.getAttribute('data-remove');
                if (
                    !confirm(
                        `Remove the "${name}" runtime? Scripts in this language will no longer be executable.`,
                    )
                )
                    return;
                await fetch(`/api/sandbox/languages/${encodeURIComponent(name)}`, { method: 'DELETE' });
                renderLanguagePanel();
            });
        });

        // Update persistent sidebar and top telemetry indicators
        updateGlobalSandboxIndicators(data);
    }
    window._renderLanguagePanel = renderLanguagePanel;

    /**
     * Consecutive probes that came back with nothing.
     *
     * The first one always does — it fires while the server is still starting —
     * so the badge stays neutral until the probe has had a fair chance, and only
     * then says it cannot reach anything.
     */
    let sandboxProbeFailures = 0;
    const SANDBOX_SETTLE_ATTEMPTS = 2;

    /** Update the live sandbox engine states in the sidebar footer. */
    async function updateGlobalSandboxIndicators(existingData = null) {
        const wsbDot = document.getElementById('sidebar-wsb-dot');
        const wsbBadge = document.getElementById('sidebar-wsb-badge');
        const dockerDot = document.getElementById('sidebar-docker-dot');
        const dockerBadge = document.getElementById('sidebar-docker-badge');

        let data = existingData;
        if (!data) {
            try {
                const res = await fetch('/api/sandbox/languages');
                if (res.ok) {
                    data = await res.json();
                } else {
                    console.warn(`[SANDBOX PROBE] /api/sandbox/languages returned HTTP ${res.status}`);
                }
            } catch (err) {
                console.warn('[SANDBOX PROBE] Failed to fetch sandbox capability:', err.message);
            }
        }
        if (!data) {
            // ── WAITING IS NOT FAILING ──────────────────────────────────────
            //
            // This wrote "Error" the moment a probe came back without data, and
            // the FIRST probe fires while the server is still starting. So every
            // launch showed two sandboxes in error for up to 25 seconds — the
            // retry interval — and then quietly corrected itself.
            //
            // Nothing had failed. The answer was not in yet, and "Error" is a
            // claim about a thing that was never established. It is the same
            // distinction this codebase enforces everywhere else: UNCHECKED is
            // not a pass, and it is not a failure either.
            //
            // A real failure still has to be reachable, or this would trade a
            // false alarm for a permanent silence — so a probe that keeps coming
            // back empty escalates, and says what it could not reach rather than
            // the word "Error" on its own.
            sandboxProbeFailures++;
            const settling = sandboxProbeFailures <= SANDBOX_SETTLE_ATTEMPTS;
            const text = settling ? 'Connecting…' : 'No answer';
            const tone = settling ? '#94a3b8' : '#fbbf24';
            const tip = settling
                ? 'Waiting for the sandbox probe to answer. This is normal while CAIRN is starting.'
                : `The sandbox probe has not answered in ${sandboxProbeFailures} attempts. The engines may be fine; CAIRN cannot currently tell.`;
            for (const badge of [wsbBadge, dockerBadge]) {
                if (!badge) continue;
                badge.textContent = text;
                badge.style.color = tone;
                badge.title = tip;
            }
            return;
        }
        // An answer resets the count: the next outage starts from "Connecting…"
        // again rather than inheriting a stale escalation.
        sandboxProbeFailures = 0;

        // 1. Windows Sandbox (Isolated VM) state
        const wsbEngine = data.engines?.windowsSandbox;
        if (wsbEngine) {
            if (wsbEngine.available) {
                if (wsbDot) wsbDot.style.background = 'var(--accent-green, #22c55e)';
                if (wsbBadge) {
                    wsbBadge.textContent = 'VM Ready';
                    wsbBadge.style.color = '#4ade80';
                    wsbBadge.title =
                        'Windows Sandbox is available on this host and will launch on demand for VM verification.';
                }
            } else {
                if (wsbDot) wsbDot.style.background = '#64748b';
                if (wsbBadge) {
                    wsbBadge.textContent = 'Disabled';
                    wsbBadge.style.color = '#94a3b8';
                    wsbBadge.title =
                        wsbEngine.reason || 'Windows Sandbox feature is not enabled on this host.';
                }
            }
        }

        // 2. Docker container engine state & cached images
        const dockerEngine = data.engines?.docker;
        const caps = Object.values(data.capability || {});
        const readyDockerCount = caps.filter(
            (c) => c.execution?.state === 'ready' && c.execution?.engine !== 'windows_sandbox',
        ).length;

        if (dockerEngine) {
            if (dockerEngine.available) {
                if (dockerDot) {
                    dockerDot.style.background =
                        readyDockerCount > 0 ? 'var(--accent-green, #22c55e)' : '#38bdf8';
                }
                if (dockerBadge) {
                    dockerBadge.textContent =
                        readyDockerCount > 0 ? `${readyDockerCount} Active` : 'Online (0 imgs)';
                    dockerBadge.style.color = readyDockerCount > 0 ? '#4ade80' : '#38bdf8';
                    dockerBadge.title =
                        readyDockerCount > 0
                            ? `Docker daemon running with ${readyDockerCount} language container(s) cached.`
                            : 'Docker daemon is online. Pull container images in Settings to enable Linux runtime execution.';
                }
            } else {
                if (dockerDot) dockerDot.style.background = '#f59e0b';
                if (dockerBadge) {
                    dockerBadge.textContent = 'Offline';
                    dockerBadge.style.color = '#fbbf24';
                    dockerBadge.title = 'Docker Desktop is stopped. Start Docker Desktop and re-check.';
                }
            }
        }

        // The top telemetry pill was removed on 2026-08-16. It collapsed the two
        // engine states above into a single summary line, so the same screen
        // carried two readouts of one measurement at different resolutions — and
        // the coarser one was the more prominent. The sidebar panel names each
        // engine, its state and its image count, which is what an operator needs
        // when the answer is "static only" and they want to know why.
    }
    window._updateGlobalSandboxIndicators = updateGlobalSandboxIndicators;

    /** Parse the markers textarea: one `regex | why` per line. */
    function parseMarkers(text) {
        return String(text || '')
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .map((line) => {
                const i = line.lastIndexOf('|');
                if (i === -1) return { pattern: line, why: line };
                return { pattern: line.slice(0, i).trim(), why: line.slice(i + 1).trim() };
            });
    }

    // Wired up as part of initCairnApp rather than from the DOMContentLoaded
    // block at the bottom, because both this and the renderer close over
    // `escapeHtml` and `CarbonIcons` from this scope.
    initLanguagePanel();

    function initLanguagePanel() {
        const overlay = document.getElementById('language-overlay');
        const errors = document.getElementById('lang-form-errors');
        const val = (id) => document.getElementById(id)?.value?.trim() || '';

        const navigateToSandboxes = () => {
            const settingsBtn = document.querySelector('.nav-btn[data-target="settings-view"]');
            if (settingsBtn) {
                settingsBtn.click();
                setTimeout(() => {
                    const el =
                        document.getElementById('lang-sandbox-list')?.closest('.settings-card') ||
                        document.getElementById('lang-sandbox-list');
                    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }, 150);
            }
        };

        // The sidebar panel is now the only sandbox surface; the top pill it used
        // to duplicate was removed on 2026-08-16.
        document.getElementById('sidebar-sandbox-panel')?.addEventListener('click', navigateToSandboxes);

        // Initial background probe & recurring 25-second telemetry refresh
        updateGlobalSandboxIndicators();
        setInterval(updateGlobalSandboxIndicators, 25000);

        document.getElementById('btn-refresh-languages')?.addEventListener('click', renderLanguagePanel);
        document.getElementById('btn-add-language')?.addEventListener('click', () => {
            if (errors) errors.innerHTML = '';
            overlay?.classList.add('active');
        });
        document.getElementById('btn-lang-cancel')?.addEventListener('click', () => {
            overlay?.classList.remove('active');
        });

        document.getElementById('btn-lang-save')?.addEventListener('click', async () => {
            if (errors) errors.innerHTML = '';

            // Parsed here so a malformed argv array is reported as "that is not
            // JSON" rather than arriving at the server as a string and being
            // refused with a message about arrays.
            let run;
            try {
                run = JSON.parse(val('lang-f-run'));
            } catch {
                if (errors)
                    errors.innerHTML =
                        '<ul><li>Run command must be a JSON array, for example ["go", "run", "{{file}}"]</li></ul>';
                return;
            }

            const body = {
                name: val('lang-f-name').toLowerCase(),
                displayName: val('lang-f-display'),
                ext: val('lang-f-ext'),
                image: val('lang-f-image'),
                run,
                fences: val('lang-f-fences')
                    .split(',')
                    .map((s) => s.trim().toLowerCase())
                    .filter(Boolean),
                markers: parseMarkers(val('lang-f-markers')),
                memoryMb: Number(val('lang-f-memory')) || 256,
            };

            const res = await fetch('/api/sandbox/languages', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const out = await res.json();
            if (!res.ok) {
                // EVERY reason, not the first. The server returns a list for
                // exactly this — filling in a form one rejected field at a time
                // is how people give up on a form.
                const list = out.errors?.length ? out.errors : [out.error || 'Registration refused'];
                if (errors)
                    errors.innerHTML = `<ul>${list.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>`;
                return;
            }
            overlay?.classList.remove('active');
            renderLanguagePanel();
        });
    }

    // Make globally accessible for post-benchmark refresh etc.

    /**
     * The seven rows that exist in the panel, and nothing else.
     *
     * This list used to exist TWICE — here and inline in index.html — and had
     * already drifted once: `crucible` was added to one copy and not the other,
     * so its dropdown was never populated and sat on the static "(Probing
     * Hardware & Fleet...)" placeholder forever. It had also carried `chat`,
     * `synthesiser` and `planner`, which have no row: `getElementById` returned
     * null and the loop skipped them in silence. There is one list now, and the
     * roles on it are exactly the roles with controls on the page.
     */
    const PANEL_ROLES = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];

    /**
     * role -> the model CAIRN has actually resolved for it, from the registry.
     *
     * `data.role` is a display string that may name several roles
     * ("path, forge, crucible"), so it is split rather than compared whole.
     *
     * This reads `health.models`, which is `MODEL_REGISTRY` served verbatim by
     * `/api/system/health` — the same object the delete guard consults. The
     * dropdown label and the capability column therefore agree by construction
     * rather than by two lookups that can diverge.
     */
    function resolvedRoleModels(models) {
        const assigned = new Map();
        for (const [name, data] of Object.entries(models || {})) {
            if (!data || !data.role) continue;
            for (const r of String(data.role).split(',')) {
                const role = r.trim().toLowerCase();
                if (role) assigned.set(role, name);
            }
        }
        return assigned;
    }

    /**
     * Populate every role's model select and speed/accuracy slider.
     *
     * ONE implementation, called by both refresh paths, for the same reason
     * `renderFleetPanels` is: index.html ran its own copy of this loop, and the
     * copies had already drifted — only this one ever offered the cloud
     * optgroup, so whether a pillar could be pointed at a cloud model came down
     * to which refresh path had run last.
     *
     * The unpinned option NAMES THE MODEL. It used to read "(Auto-Matched via
     * Probed Hardware)", which describes a mechanism and states no outcome: the
     * operator asking "what is CAIRN running?" was shown a sentence about how
     * the question would be answered. Where no model is resolved it says so —
     * an empty role and a role whose name we simply did not render must not
     * look the same, which is the §1 rule applied to a label.
     */
    async function populateRoleControls({ models, overrides = {}, preferences = {} }) {
        const modelKeys = Object.keys(models || {});
        const resolved = resolvedRoleModels(models);

        // Cloud candidates, served from the same place the SOTA panel reads so
        // the two cannot disagree about which pillars are eligible.
        let cloud = { configured: false, candidates: [], eligibility: [] };
        try {
            const cRes = await fetch('/api/settings/cloud-candidates');
            if (cRes.ok) cloud = await cRes.json();
        } catch (e) {
            /* selector still works with local models only */
        }
        const eligibilityFor = (role) => cloud.eligibility?.find((e) => e.role === role) || {};

        PANEL_ROLES.forEach((role) => {
            const select = document.getElementById(`ui-override-${role}`);
            if (select) {
                select.innerHTML = '';

                // What this pillar is pinned to RIGHT NOW, recorded on the element.
                // The change handler in index.html reverts to it when the server
                // refuses a backing, and the options are rebuilt on every refresh —
                // so a value captured in a closure would be pointing at a discarded
                // <option> by the time it was needed.
                select.dataset.pinned = overrides[role] || '';

                // A status from a previous save does not describe this render.
                // Leaving "Pinned to X" next to a control that has just been
                // rebuilt from the server is a stale claim presented as current.
                const staleStatus = select.closest('.fleet-role-row')?.querySelector('.fleet-role-status');
                if (staleStatus) staleStatus.textContent = '';

                // The unpinned option, stating the resolved model.
                const auto = document.createElement('option');
                auto.value = '';
                const running = resolved.get(role);
                auto.textContent = running ? `Auto · ${running}` : 'Auto · no model resolved yet';
                auto.title = running
                    ? `Not pinned. ${role.toUpperCase()} is running on ${running}, selected from benchmarks. Choose a model to pin it.`
                    : `Not pinned, and no model is currently assigned to ${role.toUpperCase()}.`;
                select.appendChild(auto);

                modelKeys.forEach((m) => {
                    const opt = document.createElement('option');
                    opt.value = m;
                    opt.textContent = m;
                    if (overrides[role] === m) opt.selected = true;
                    select.appendChild(opt);
                });

                // ── CLOUD OPTIONS ────────────────────────────────────────────
                // Offered for every pillar the trust plane permits. ADR-0010 §0:
                // cloud is not disfavoured, and on constrained hardware it may be
                // the only way a pillar clears its capability floor.
                const el = eligibilityFor(role);
                if (cloud.configured && el.eligible && cloud.candidates.length) {
                    const group = document.createElement('optgroup');
                    group.label = 'Cloud (your API key)';
                    cloud.candidates.forEach((c) => {
                        const opt = document.createElement('option');
                        opt.value = c.value;
                        opt.textContent = c.label;
                        // The price rides on the option itself, so the choice is
                        // made with the cost visible rather than met on the
                        // invoice. "not yet known" where it is not known.
                        opt.title = [c.priceNote, el.hotPath ? el.hotPathReason : null]
                            .filter(Boolean)
                            .join(' — ');
                        if (overrides[role] === c.value) opt.selected = true;
                        group.appendChild(opt);
                    });
                    select.appendChild(group);
                } else if (el.pinnedReason) {
                    // Say why rather than silently offering less. A control that
                    // quietly withholds an option reads as broken.
                    const opt = document.createElement('option');
                    opt.disabled = true;
                    opt.textContent = 'Cloud — not available for this pillar';
                    opt.title = el.pinnedReason;
                    select.appendChild(opt);
                }
            }
        });
    }
    window._populateRoleControls = populateRoleControls;

    /**
     * Render the fleet inventory and per-role capability from one health payload.
     *
     * ONE implementation, called by both refresh paths. The Loaded Models table
     * existed TWICE — here and inline in index.html — and the copies had already
     * drifted: this one shipped with an empty `<button></button>` while the other
     * carried an SVG, so which icon you saw depended on which refresh path had
     * run last. That is the same duplication §4 of the handover records for
     * CRUCIBLE going missing from one of two identical role lists.
     *
     * The panel is role-primary because roles are what the operator decides.
     * Models holding no role are inventory: listed separately, deletable, and
     * incapable of affecting the fleet.
     */
    /**
     * The remove-from-Ollama control, in ONE place.
     *
     * Two panels list removable models — the unused-model inventory and the
     * superseded list — and each of them wrote this button itself. That is the
     * exact duplication this file was cut down to remove: the Loaded Models table
     * existed twice, the copies drifted, and one shipped an empty `<button></button>`
     * while the other carried an SVG, so which icon appeared depended on which
     * refresh path ran last. A second list is a second chance for the same drift,
     * so there is one emitter and both panels call it.
     */
    function modelDeleteButton(name) {
        const safe = escapeHtml(name);
        return `<button class="model-delete-btn"
                    onclick="window._jarvisDeleteModel && window._jarvisDeleteModel('${name}')"
                    aria-label="Remove ${safe} from Ollama"
                    title="Remove ${safe} from Ollama">${CarbonIcons.get('trashCan', { size: 16 })}</button>`;
    }

    function renderFleetPanels(health) {
        const models = (health && health.models) || {};

        // Driven from here so BOTH refresh paths get these from one call site.
        //
        // This matters more than it reads. Settings has two refresh paths —
        // `refreshSettingsView` here and `loadHealthSettings` in index.html — and
        // the nav button calls THIS one. The Model Library auto-load was first
        // wired into the other, which meant opening Settings the ordinary way ran
        // none of it: the panel still sat on "Reading the registry..." with no
        // request ever issued. Caught by watching the network in the running app,
        // not by reading the source, where it looked correct.
        //
        // Neither is awaited: both are independent fetches and the panels below
        // must not wait on them.
        renderSupersededPanel();
        if (typeof window._loadModelLibrary === 'function') window._loadModelLibrary();

        // Which models hold a role. Shared with the dropdown labels — the panel
        // and the selects must not be able to name different models for one role.
        const assigned = resolvedRoleModels(models);
        window._jarvisAssignedModels = new Set(assigned.values());

        // Per-role capability, shown inline so the old table's Tools/Speed
        // columns are not lost in the merge.
        for (const [role, modelName] of assigned.entries()) {
            const el = document.getElementById(`ui-caps-${role}`);
            if (!el) continue;
            const d = models[modelName] || {};
            const tps = d.benchmarks && d.benchmarks.tps > 0 ? d.benchmarks.tps : null;
            const tools = d.nativeToolCalling ? 'Native' : 'Fallback';
            // A refused benchmark is not a missing one. "not benchmarked" is true
            // either way, but only one of the two has an explanation the operator
            // can act on, and hiding it is how the bad figures survived two days.
            const rejected = d.benchmarks && d.benchmarks.tpsRejectedReason;
            el.textContent = tps ? `${tools} · ${tps.toFixed(1)} t/s` : `${tools} · not benchmarked`;
            el.title = `${modelName} — tool calling: ${tools}${
                tps
                    ? `, ${tps.toFixed(1)} tokens/sec${d.benchmarks.tpsBasis === 'wall_clock' ? ' (includes model load time)' : ''}`
                    : rejected
                      ? `. Speed not shown: ${rejected}`
                      : ', no benchmark recorded'
            }`;
        }
        // Roles with no resolved model must not keep a stale capability string.
        for (const role of PANEL_ROLES) {
            if (assigned.has(role)) continue;
            const el = document.getElementById(`ui-caps-${role}`);
            if (el) {
                el.textContent = '';
                el.title = '';
            }
        }

        const inv = document.getElementById('ui-fleet-inventory');
        if (!inv) return;

        const spare = Object.entries(models).filter(([name]) => !window._jarvisAssignedModels.has(name));
        if (!Object.keys(models).length) {
            // Two different states, and asking "is Ollama running?" is the wrong
            // question for one of them. If CAIRN tried to launch Ollama and could
            // not, it knows exactly which paths it tried and why each failed —
            // sending the operator to check a service that is installed and fine
            // wastes their time and teaches them nothing.
            const failure = health && health.ollamaFailure;
            inv.innerHTML = failure
                ? `<div class="fleet-inventory-empty">${escapeHtml(failure)}</div>`
                : '<div class="fleet-inventory-empty">No models found — is Ollama running?</div>';
            return;
        }
        if (!spare.length) {
            inv.innerHTML =
                '<div class="fleet-inventory-empty">Every installed model holds a role. Nothing here to remove.</div>';
            return;
        }

        inv.innerHTML = spare
            .map(([name, d]) => {
                const tps = d && d.benchmarks && d.benchmarks.tps > 0 ? d.benchmarks.tps : null;
                const col = !tps
                    ? 'var(--text-muted)'
                    : tps >= 30
                      ? '#10b981'
                      : tps >= 10
                        ? '#f59e0b'
                        : '#ef4444';
                const rejected = d && d.benchmarks && d.benchmarks.tpsRejectedReason;
                const speed = tps
                    ? `<span style="color:${col}">${tps.toFixed(1)} t/s</span>`
                    : `<span style="color:var(--text-muted)" title="${rejected ? escapeHtml(rejected) : 'No benchmark recorded for this model.'}">not benchmarked</span>`;
                return `<div class="fleet-inventory-row">
                    <span class="fleet-inventory-name">${name}</span>
                    <span class="fleet-inventory-tools">${d && d.nativeToolCalling ? 'Native' : 'Fallback'}</span>
                    <span class="fleet-inventory-speed">${speed}</span>
                    ${modelDeleteButton(name)}
                </div>`;
            })
            .join('');
    }
    // ── WHERE INFERENCE RUNS (ADR-0022) ──────────────────────────────────────
    //
    // The panel exists because the alternative is an environment variable and a
    // restart, and because an operator choosing between hosts needs to know which
    // one would actually answer. Health is fetched with the list rather than
    // behind a button: a list of endpoints without it is a list of places
    // inference MIGHT go.
    //
    // Everything rendered here comes from the server's own parser. The panel does
    // not decide what is valid — it shows what the loader made of the file, so the
    // two cannot disagree about it.

    const INFERENCE_STATE = {
        endpoints: [],
        pillars: {},
        defaultId: 'local',
        pinnedLocal: {},
        allPillars: [],
    };

    function endpointStatusLabel(h) {
        if (!h) return { cls: 'unknown', text: 'not checked' };
        if (h.reachable) {
            return {
                cls: 'online',
                text: `online · ${h.latencyMs}ms · ${h.models.length} model${h.models.length === 1 ? '' : 's'}`,
            };
        }
        // The reason, not just "offline". An operator whose host is down needs to
        // know whether it refused, timed out, or does not resolve.
        return { cls: 'offline', text: `unreachable — ${h.error || 'no reason recorded'}` };
    }

    function renderInferencePanel(data) {
        INFERENCE_STATE.endpoints = data.endpoints || [];
        INFERENCE_STATE.pillars = data.pillars || {};
        INFERENCE_STATE.defaultId = data.defaultId || 'local';
        INFERENCE_STATE.pinnedLocal = data.pinnedLocal || {};
        INFERENCE_STATE.allPillars = data.allPillars || [];

        // ── Posture, stated at the top ───────────────────────────────────────
        const post = document.getElementById('ui-inference-posture');
        if (post) {
            const pl = data.placement || {};
            const off = pl.offMachine;
            // Three states, not two: an accelerator in your own rack and someone
            // else's hosted GPU are not the same disclosure.
            post.className = `inference-posture ${
                !off ? 'is-local' : pl.boundary === 'cloud' ? 'is-thirdparty' : 'is-private'
            }`;
            post.innerHTML = off
                ? `<i class="fas fa-network-wired"></i> <strong>Reasoning runs on ${escapeHtml(
                      pl.active?.label || pl.active?.url || 'another host',
                  )}</strong>${
                      pl.boundary === 'cloud'
                          ? ', which you declared as a <strong>third-party</strong> endpoint.'
                          : ', inside your own network.'
                  }` +
                  (pl.boundaryDeclared
                      ? ` You declared it a <code>${escapeHtml(pl.boundary)}</code> endpoint, so the egress gate treats it accordingly.`
                      : ` Its boundary was <strong>guessed</strong> from the address — declare it to make it a decision.`) +
                  ` Verification, sandboxing and the audit ledger stay here.`
                : `<i class="fas fa-house"></i> <strong>Reasoning runs on this machine.</strong> Nothing is sent to another host.`;
        }

        // ── Endpoints ────────────────────────────────────────────────────────
        const list = document.getElementById('ui-inference-endpoints');
        if (list) {
            list.innerHTML = INFERENCE_STATE.endpoints
                .map((e) => {
                    const st = endpointStatusLabel(e.health);
                    const isDefault = e.id === INFERENCE_STATE.defaultId;
                    const models = (e.health?.models || []).slice(0, 4).join(', ');
                    const more =
                        (e.health?.models || []).length > 4 ? ` +${e.health.models.length - 4} more` : '';
                    return `
                    <div class="inference-endpoint ${isDefault ? 'is-default' : ''}">
                      <div class="inference-endpoint-head">
                        <span class="inference-dot ${st.cls}"></span>
                        <span class="inference-endpoint-name">${escapeHtml(e.label || e.id)}</span>
                        <span class="inference-boundary ${escapeHtml(e.boundary)}">${escapeHtml(e.boundary)}${
                            e.boundaryDeclared ? '' : ' (guessed)'
                        }</span>
                        ${isDefault ? '<span class="inference-default-tag">default</span>' : ''}
                      </div>
                      <div class="inference-endpoint-url">${escapeHtml(e.url)}</div>
                      <div class="inference-endpoint-status ${st.cls}">${escapeHtml(st.text)}</div>
                      ${
                          /* WHERE the credential comes from, never the credential. An
                             operator staring at a 401 needs to know which variable to
                             set; the value itself is non-enumerable on the endpoint
                             and never reaches this panel. */
                          e.apiKeySource
                              ? `<div class="inference-models">Authenticated via <code>${escapeHtml(
                                    e.apiKeySource,
                                )}</code></div>`
                              : ''
                      }
                      ${models ? `<div class="inference-models">${escapeHtml(models)}${escapeHtml(more)}</div>` : ''}
                      ${
                          e.hardware
                              ? `<div class="inference-models">Declared: ${escapeHtml(
                                    [
                                        e.hardware.vramGB ? `${e.hardware.vramGB} GB VRAM` : null,
                                        e.hardware.systemMemoryGB
                                            ? `${e.hardware.systemMemoryGB} GB system`
                                            : null,
                                        e.hardware.isUnifiedMemory ? 'unified' : null,
                                        e.hardware.platformTags?.length
                                            ? e.hardware.platformTags.join(', ')
                                            : null,
                                    ]
                                        .filter(Boolean)
                                        .join(' · '),
                                )}</div>`
                              : ''
                      }
                      <div class="inference-endpoint-actions">
                        ${
                            isDefault
                                ? ''
                                : `<button class="action-btn small" data-inference-default="${escapeHtml(e.id)}">Make default</button>`
                        }
                        ${
                            e.id === 'local'
                                ? ''
                                : `<button class="action-btn small danger" data-inference-remove="${escapeHtml(e.id)}">Remove</button>`
                        }
                      </div>
                    </div>`;
                })
                .join('');
        }

        // ── Per-pillar HOST assignment ────────────────────────────────────────
        //
        // ── ONE ROW, NOT TWO PANELS ──────────────────────────────────────────
        //
        // This used to build a whole second `.fleet-role-grid` from scratch,
        // in a card of its own, entirely separate from "Fleet Roles" below —
        // which model runs and which host it runs on were two different
        // questions in two different places, both about the same pillar, with
        // nothing on screen showing they were related. Reported live,
        // 2026-08-25: correct to keep them as two independent choices (ADR-0022
        // is explicit that a host pin and a model pin are different decisions),
        // "but visually can they be combined into one section as it's slightly
        // unclear to the 'common' user."
        //
        // Each pillar's row in `index.html` now carries BOTH selects as fixed
        // elements — `#ui-host-${role}` here, `#ui-override-${role}` from
        // `populateRoleControls()` below. This writes into the host half of a
        // row the other half already owns, rather than building either row from
        // scratch, so the two independent data loads (`/api/inference/endpoints`
        // here, `/api/system/health` there) can keep refreshing on their own
        // schedules without either one clobbering the other's half of the row.
        // ── §60.4: THE DEVICE PICKER AND "FOLLOW DEFAULT" ARE TWO CONTROLS ──────
        //
        // Used to be one `<select>` with a `Default (dgx-spark)` option sitting
        // beside the concrete devices as if it were a third one. It is not: the
        // empty-value option meant "follow whatever the default is, now and
        // after it changes" (no entry in `pillars.role`), and a named endpoint
        // meant "pinned here regardless of what the default becomes" (an entry
        // written). Reported live as looking redundant once the two panels were
        // merged (§60.3) — the fix is presentation only, not a data-model
        // change: `INFERENCE_STATE.pillars[role]` absent vs. set is still the
        // whole story, `ui-follow-default-${role}` just makes the choice its own
        // control instead of a hybrid option.
        for (const role of INFERENCE_STATE.allPillars) {
            const select = document.getElementById(`ui-host-${role}`);
            const followBox = document.getElementById(`ui-follow-default-${role}`);
            const followRow = followBox ? followBox.closest('.fleet-role-follow') : null;
            const note = document.getElementById(`ui-pin-note-${role}`);
            if (!select) continue;

            const pinned = INFERENCE_STATE.pinnedLocal[role];
            if (note) {
                note.textContent = pinned ? `Pinned to this machine — ${pinned}` : '';
            }

            if (pinned) {
                // CAIRN never leaves this machine (ADR-0010 §1) — "follow the
                // default" is not a choice available to it either.
                if (followRow) followRow.style.display = 'none';
                select.disabled = true;
                select.innerHTML = '<option>This machine (pinned)</option>';
                continue;
            }

            if (followRow) followRow.style.display = '';

            const assigned = INFERENCE_STATE.pillars[role] || '';
            const following = !assigned;
            if (followBox) followBox.checked = following;

            // Only concrete devices, never a "Default (...)" hybrid entry —
            // that ambiguity is what made the merged row look redundant. While
            // following, the picker shows what the default currently resolves
            // to, disabled; unchecking enables it with nothing written yet.
            select.disabled = following;
            select.innerHTML = INFERENCE_STATE.endpoints
                .map((e) => {
                    const isSelected = following ? e.id === INFERENCE_STATE.defaultId : e.id === assigned;
                    return `<option value="${escapeHtml(e.id)}"${isSelected ? ' selected' : ''}>${escapeHtml(
                        e.label || e.id,
                    )}</option>`;
                })
                .join('');
        }

        // ── §60.5: PROACTIVE DISCLOSURE WHEN THE SHARED DEFAULT IS DOWN ─────────
        //
        // `resolveForPillar()` already discloses failover, but only PER TURN —
        // an operator learns the default is unreachable by generating something
        // and reading the decision record. §60.4 made "follow the default" an
        // explicit, visible choice for potentially several pillars at once;
        // this is the piece the handover flagged as missing: seeing, without
        // attempting a generation, that the host they are riding on is down
        // right now, and which pillars that affects.
        //
        // No extra probe round trip — `INFERENCE_STATE.endpoints[].health` is
        // already fetched for the endpoint list's own online/offline dots
        // above, so the default's reachability is read off data this panel
        // loaded anyway.
        const warn = document.getElementById('ui-fleet-default-warning');
        if (warn) {
            const defaultEp = INFERENCE_STATE.endpoints.find((e) => e.id === INFERENCE_STATE.defaultId);
            // `health` is `null` when the panel was refreshed with probing
            // skipped (`?probe=false`) — that is "unknown", not "down", and
            // must not read as one. Only an explicit `reachable === false`
            // warns.
            const defaultDown = defaultEp?.health && defaultEp.health.reachable === false;
            const following = defaultDown
                ? INFERENCE_STATE.allPillars.filter(
                      (role) => !INFERENCE_STATE.pinnedLocal[role] && !INFERENCE_STATE.pillars[role],
                  )
                : [];
            warn.innerHTML = following.length
                ? `<i class="fas fa-exclamation-triangle"></i> Your default host, ` +
                  `<strong>${escapeHtml(defaultEp.label || defaultEp.id)}</strong>, is not answering ` +
                  `(${escapeHtml(defaultEp.health.error || 'no reason recorded')}). ${following.length} ` +
                  `pillar${following.length === 1 ? '' : 's'} following it — ${following
                      .map((r) => r.toUpperCase())
                      .join(', ')} — will fall back to this machine on its next turn, and say so in the ` +
                  `decision record.`
                : '';
        }

        // ── Anything the loader refused ──────────────────────────────────────
        // Surfaced rather than dropped: an operator who declared an endpoint and
        // cannot see it needs the reason, not an absence.
        const rej = document.getElementById('ui-inference-rejected');
        if (rej) {
            const items = data.rejected || [];
            rej.innerHTML = items.length
                ? `<div class="inference-rejected-title"><i class="fas fa-exclamation-triangle"></i> ${
                      items.length
                  } entr${items.length === 1 ? 'y was' : 'ies were'} not used</div>` +
                  items.map((r) => `<div class="inference-rejected-item">${escapeHtml(r)}</div>`).join('')
                : '';
        }
    }

    async function loadInferencePanel({ force = false } = {}) {
        try {
            const res = await fetch(`/api/inference/endpoints${force ? '?force=true' : ''}`);
            if (!res.ok) return;
            renderInferencePanel(await res.json());
        } catch {
            /* the panel is not worth an error dialog; Re-check retries it */
        }
    }

    async function saveInferenceRegistry(mutate) {
        const payload = {
            endpoints: INFERENCE_STATE.endpoints.map((e) => ({
                id: e.id,
                url: e.url,
                boundary: e.boundary,
                label: e.label,
                // Every save round-trips through this mapper, including ones
                // that have nothing to do with hardware (picking a model,
                // toggling follow-default). Omitting this field here would
                // silently drop a declared hardware block on the next
                // unrelated save.
                ...(e.hardware ? { hardware: e.hardware } : {}),
            })),
            default: INFERENCE_STATE.defaultId,
            pillars: { ...INFERENCE_STATE.pillars },
        };
        mutate(payload);
        const res = await fetch('/api/inference/endpoints', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            // The server reverted rather than leaving the node unable to reach
            // anything, so the message is the loader's own words.
            alert(`Not saved.\n\n${body.error || 'Unknown error'}\n\n${(body.rejected || []).join('\n')}`);
        }
        await loadInferencePanel({ force: true });
    }

    document.addEventListener('click', async (ev) => {
        const mk = ev.target.closest('[data-inference-default]');
        if (mk) {
            await saveInferenceRegistry((p) => {
                p.default = mk.getAttribute('data-inference-default');
            });
            return;
        }
        const rm = ev.target.closest('[data-inference-remove]');
        if (rm) {
            const id = rm.getAttribute('data-inference-remove');
            if (!confirm(`Remove the endpoint "${id}"? Any role assigned to it returns to the default.`))
                return;
            await saveInferenceRegistry((p) => {
                p.endpoints = p.endpoints.filter((e) => e.id !== id);
                if (p.default === id) p.default = 'local';
                for (const [role, ep] of Object.entries(p.pillars)) if (ep === id) delete p.pillars[role];
            });
            return;
        }
        if (ev.target.closest('#btn-inference-probe')) {
            await loadInferencePanel({ force: true });
            return;
        }
        if (ev.target.closest('#btn-inference-add')) {
            const id = (document.getElementById('ui-inference-new-id')?.value || '').trim();
            const url = (document.getElementById('ui-inference-new-url')?.value || '').trim();
            const boundary = document.getElementById('ui-inference-new-boundary')?.value || 'lan';
            // The NAME of an environment variable, never the key. See the note by
            // the field: the registry file travels, and a secret typed here would
            // travel with it.
            const apiKeyEnv = (document.getElementById('ui-inference-new-authenv')?.value || '').trim();
            if (!id || !url) {
                alert('An endpoint needs an id and a URL.');
                return;
            }
            // Check before saving. An address that does not answer is worth knowing
            // about now rather than as a permanently unreachable registry entry —
            // but it is a WARNING, not a refusal: an operator may legitimately
            // declare a host that is currently switched off.
            const verified = await verifyTypedEndpoint();
            if (verified && !verified.ok) {
                if (!confirm(`${verified.url} did not answer:\n\n${verified.error}\n\nAdd it anyway?`))
                    return;
            }
            // Optional. Only the fields the operator actually filled in travel —
            // an unfilled number input reads back as '', not 0, and 0 GB is not
            // a real declaration to send.
            const vramGB = parseFloat(document.getElementById('ui-inference-new-vram')?.value);
            const systemMemoryGB = parseFloat(document.getElementById('ui-inference-new-sysmem')?.value);
            const isUnifiedMemory = document.getElementById('ui-inference-new-unified')?.checked || false;
            const platformTags = (document.getElementById('ui-inference-new-platform')?.value || '')
                .split(',')
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean);
            const hasHardware = Number.isFinite(vramGB) || Number.isFinite(systemMemoryGB);
            const hardware = hasHardware
                ? {
                      ...(Number.isFinite(vramGB) ? { vramGB } : {}),
                      ...(Number.isFinite(systemMemoryGB) ? { systemMemoryGB } : {}),
                      isUnifiedMemory,
                      platformTags,
                  }
                : undefined;
            // Re-adding an id that already exists is now the ordinary way to
            // attach hardware to a host declared earlier — this form has no
            // separate "edit" mode. Keeping its current label rather than
            // resetting it to the bare id is what makes that not also cost
            // the operator their endpoint's display name.
            const existingLabel = INFERENCE_STATE.endpoints.find((e) => e.id === id)?.label;
            await saveInferenceRegistry((p) => {
                p.endpoints = p.endpoints
                    .filter((e) => e.id !== id)
                    .concat([
                        {
                            id,
                            url,
                            boundary,
                            label: existingLabel || id,
                            ...(apiKeyEnv ? { apiKeyEnv } : {}),
                            ...(hardware ? { hardware } : {}),
                        },
                    ]);
            });
            const idEl = document.getElementById('ui-inference-new-id');
            const urlEl = document.getElementById('ui-inference-new-url');
            const vramEl = document.getElementById('ui-inference-new-vram');
            const sysmemEl = document.getElementById('ui-inference-new-sysmem');
            const unifiedEl = document.getElementById('ui-inference-new-unified');
            const platformEl = document.getElementById('ui-inference-new-platform');
            const authEnvEl = document.getElementById('ui-inference-new-authenv');
            if (authEnvEl) authEnvEl.value = '';
            if (idEl) idEl.value = '';
            if (urlEl) urlEl.value = '';
            if (vramEl) vramEl.value = '';
            if (sysmemEl) sysmemEl.value = '';
            if (unifiedEl) unifiedEl.checked = false;
            if (platformEl) platformEl.value = '';
        }
    });

    document.addEventListener('change', async (ev) => {
        const sel = ev.target.closest('[data-inference-pillar]');
        if (sel) {
            const role = sel.getAttribute('data-inference-pillar');
            const val = sel.value;
            await saveInferenceRegistry((p) => {
                if (val) p.pillars[role] = val;
                else delete p.pillars[role];
            });
            return;
        }
        // §60.4: checking "follow default" clears the pin and saves immediately
        // — there is nothing left to choose. Unchecking is NOT itself a save: it
        // only enables the device picker, per the agreed design ("writes an
        // explicit pillars.role entry the moment a device is chosen") — writing
        // one here, before a device is picked, would pin the role to whatever
        // the default happened to resolve to at that instant rather than to a
        // decision the operator made.
        const follow = ev.target.closest('[data-follow-default-pillar]');
        if (follow) {
            const role = follow.getAttribute('data-follow-default-pillar');
            if (follow.checked) {
                await saveInferenceRegistry((p) => {
                    delete p.pillars[role];
                });
            } else {
                const select = document.getElementById(`ui-host-${role}`);
                if (select) select.disabled = false;
            }
        }
    });

    function renderVerifyResult(v) {
        const el = document.getElementById('ui-inference-verify');
        if (!el) return;
        if (!v) {
            el.innerHTML = '';
            return;
        }
        el.className = `inference-verify ${v.ok ? 'ok' : 'bad'}`;
        el.innerHTML = v.ok
            ? `<i class="fas fa-check"></i> <strong>${escapeHtml(v.url)}</strong> answered — ` +
              `${v.models.length} model${v.models.length === 1 ? '' : 's'}` +
              (v.models.length ? `: ${escapeHtml(v.models.slice(0, 5).join(', '))}` : '') +
              `. Boundary <code>${escapeHtml(v.boundary)}</code>. ${escapeHtml(v.note || '')}`
            : `<i class="fas fa-times"></i> ${escapeHtml(v.url || '')} — ${escapeHtml(v.error || 'no reason recorded')}`;
    }

    async function verifyTypedEndpoint() {
        const urlEl = document.getElementById('ui-inference-new-url');
        const url = (urlEl?.value || '').trim();
        if (!url) {
            renderVerifyResult({ ok: false, error: 'Type an address first.' });
            return null;
        }
        renderVerifyResult({ ok: false, url, error: 'checking…' });
        try {
            const res = await fetch('/api/inference/verify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url }),
            });
            const v = await res.json();
            renderVerifyResult(v);
            // The verifier normalises — a bare IP gains :11434 — so put the address
            // it actually reached back in the field rather than leaving the
            // operator to add a port they were not asked for.
            if (v.ok && urlEl) urlEl.value = v.url;
            // And propose the boundary it worked out, rather than leaving whatever
            // the dropdown happened to be on.
            const bEl = document.getElementById('ui-inference-new-boundary');
            if (v.boundary && bEl) bEl.value = v.boundary;
            return v;
        } catch (e) {
            renderVerifyResult({ ok: false, url, error: e.message });
            return null;
        }
    }

    function renderDiscovered(data) {
        const el = document.getElementById('ui-inference-found');
        if (!el) return;
        const found = (data.found || []).filter((f) => !f.alreadyDeclared);
        if (!data.found?.length) {
            el.innerHTML = `<div class="inference-found-empty">Swept ${data.scanned} address(es) on ${escapeHtml(
                (data.subnets || []).join(', '),
            )} — nothing answering Ollama that is not already declared.</div>`;
            return;
        }
        el.innerHTML =
            `<div class="inference-found-title">Found ${found.length} candidate${
                found.length === 1 ? '' : 's'
            } — accept the ones you control</div>` +
            found
                .map(
                    (f) => `
              <div class="inference-found-row">
                <span class="inference-found-url">${escapeHtml(f.url)}</span>
                <span class="inference-boundary ${escapeHtml(f.boundary)}">${escapeHtml(f.boundary)}</span>
                <span class="inference-found-models">${escapeHtml(
                    f.models.slice(0, 3).join(', ') || 'no models',
                )}</span>
                <button class="action-btn small" data-inference-accept="${escapeHtml(f.url)}"
                        data-boundary="${escapeHtml(f.boundary)}" data-suggested="${escapeHtml(f.suggestedId)}">Accept</button>
              </div>`,
                )
                .join('');
    }

    document.addEventListener('click', async (ev) => {
        if (ev.target.closest('#btn-inference-verify')) {
            await verifyTypedEndpoint();
            return;
        }
        if (ev.target.closest('#btn-inference-discover')) {
            const el = document.getElementById('ui-inference-found');
            if (el) el.innerHTML = '<div class="inference-found-empty">Sweeping your private subnets…</div>';
            try {
                const res = await fetch('/api/inference/discover', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({}),
                });
                renderDiscovered(await res.json());
            } catch (e) {
                if (el)
                    el.innerHTML = `<div class="inference-found-empty">Could not sweep: ${escapeHtml(e.message)}</div>`;
            }
            return;
        }
        const acc = ev.target.closest('[data-inference-accept]');
        if (acc) {
            const url = acc.getAttribute('data-inference-accept');
            const boundary = acc.getAttribute('data-boundary') || 'lan';
            const suggested = acc.getAttribute('data-suggested') || '';
            // Named by the operator, because an id is what they will read in every
            // decision record afterwards.
            const id = prompt(`Name this endpoint (it appears in the audit trail):`, suggested);
            if (!id) return;
            await saveInferenceRegistry((pl) => {
                pl.endpoints = pl.endpoints
                    .filter((e) => e.id !== id && e.url !== url)
                    .concat([{ id, url, boundary, label: id }]);
            });
            const found = document.getElementById('ui-inference-found');
            if (found) found.innerHTML = '';
        }
    });

    window._loadInferencePanel = loadInferencePanel;

    window._renderFleetPanels = renderFleetPanels;

    /**
     * Models a newer generation of themselves has replaced.
     *
     * Read from `/api/fleet/superseded` rather than worked out here. The rule for
     * "same model, later version" is genuinely fiddly — family, variant,
     * quantisation, and a parameter count that shifts between generations — and a
     * second implementation of it in the browser is the duplication this file has
     * already been cut down twice to remove. src/fleet/supersession.js decides;
     * this renders.
     *
     * The panel HIDES itself when there is nothing to say. An empty "Superseded"
     * heading standing over a blank box on a tidy fleet is a permanent suggestion
     * that something is wrong.
     */
    async function renderSupersededPanel() {
        const panel = document.getElementById('ui-superseded-panel');
        const list = document.getElementById('ui-superseded-list');
        if (!panel || !list) return;

        let payload;
        try {
            const res = await fetch('/api/fleet/superseded');
            payload = await res.json();
        } catch (e) {
            // Silent. This panel is an offer, not a status: a failed fetch means
            // CAIRN cannot say whether anything is superseded, and announcing that
            // in red next to the fleet would read as a fleet problem.
            panel.style.display = 'none';
            return;
        }

        const rows = (payload && payload.ok && payload.superseded) || [];
        if (!rows.length) {
            panel.style.display = 'none';
            return;
        }
        panel.style.display = '';

        list.innerHTML = rows
            .map((r) => {
                // A model holding a role is shown, and shown as undeletable, with
                // the role named. The delete endpoint refuses it anyway; offering
                // a button that is going to be refused wastes a click and teaches
                // the operator that the controls here are unreliable.
                const action = r.heldRole
                    ? `<span class="fleet-inventory-tools" title="${escapeHtml(
                          `${r.model} is assigned to ${r.heldRole}. Point that role at ${r.supersededBy} first — deleting it now would leave the role to fall back to whatever the benchmarks pick next.`,
                      )}">holds ${escapeHtml(String(r.heldRole).toUpperCase())}</span>`
                    : modelDeleteButton(r.model);

                return `<div class="fleet-inventory-row">
                    <span class="fleet-inventory-name">${escapeHtml(r.model)}</span>
                    <span class="fleet-inventory-speed" title="${escapeHtml(r.reason)}">superseded by ${escapeHtml(r.supersededBy)}</span>
                    ${action}
                </div>`;
            })
            .join('');
    }
    window._renderSupersededPanel = renderSupersededPanel;

    window._refreshSettingsView = refreshSettingsView;

    // ── MOTION GRAPHIC LOGIC (Pulse Line) ──
    let animationFrame;
    let time = 0;
    let currentState = 'idle'; // idle, cloud, local

    function drawPulse() {
        time += 0.05;
        let d = `M 0 100`;

        for (let i = 0; i <= 800; i += 10) {
            let y = 100;
            const x = i;
            const centerFactor = Math.max(0, 1 - Math.abs(x - 400) / 300);

            if (currentState === 'idle') {
                y += Math.sin(time + x * 0.01) * 5 * centerFactor;
            } else if (currentState === 'cloud') {
                y += Math.sin(time * 5 + x * 0.05) * 40 * centerFactor;
                y += Math.cos(time * 3 + x * 0.1) * 20 * centerFactor;
            } else if (currentState === 'local') {
                const pulse = Math.sin(time * 2) > 0.8 ? 50 : 0;
                y += pulse * Math.sin(x * 0.02) * centerFactor;
                y += Math.sin(time * 4 + x * 0.01) * 10 * centerFactor;
            }

            d += ` L ${x} ${y}`;
        }

        if (pulsePath) pulsePath.setAttribute('d', d);
        animationFrame = requestAnimationFrame(drawPulse);
    }
    if (pulsePath) drawPulse();

    function formatPillarStatusText(msg) {
        if (!msg) return '';
        let text = String(msg);
        text = text.replace(/\bAGENT\s*\[?\s*EXECUTOR\s*\]?/gi, 'PILLAR [FORGE]');
        text = text.replace(/\bAGENT\s*\[?\s*CODER\s*\]?/gi, 'PILLAR [FORGE]');
        text = text.replace(/\bAGENT\s*\[?\s*PLANNER\s*\]?/gi, 'PILLAR [PATH]');
        text = text.replace(/\bAGENT\s*\[?\s*RESEARCHER\s*\]?/gi, 'PILLAR [ATLAS]');
        text = text.replace(/\bAGENT\s*\[?\s*CHECKER\s*\]?/gi, 'PILLAR [COMPASS]');
        text = text.replace(/\bAGENT\s*\[?\s*REVIEWER\s*\]?/gi, 'PILLAR [COMPASS]');
        text = text.replace(/\bAGENT\s*\[?\s*MESSENGER\s*\]?/gi, 'PILLAR [BEACON]');
        text = text.replace(/\bAGENT\s*\[?\s*GENERAL\s*\]?/gi, 'PILLAR [BEACON]');
        return text.toUpperCase();
    }

    // ── COMMUNICATION-PATH INDICATOR: WHICH PILLAR IS ACTIVE ────────────────
    //
    // The status pill used to print the full broadcast sentence — "Local Fleet
    // analysing follow-up intent...", "JSON MAP RETURNED: ..." — every one of
    // which is also written to the audit trail in full. Printing it twice was
    // the same fact shown to the operator in two places, one of them terse and
    // easy to miss, the other complete. This shows WHICH PILLAR instead, as an
    // icon lighting up in `#ui-pillar-status` (public/index.html), and keeps
    // the full sentence one hover away rather than deleting it outright.
    const PILLAR_NAMES = ['cairn', 'path', 'beacon', 'compass', 'atlas', 'forge', 'crucible'];

    // A message naming a pillar explicitly is the strongest signal there is —
    // formatPillarStatusText() above already promotes internal agent names
    // (EXECUTOR, PLANNER, RESEARCHER, ...) to "PILLAR [X]" text, so most
    // messages carry one by the time this runs. This is only the fallback for
    // the messages that do not.
    const STAGE_PILLAR_FALLBACK = {
        thinking: 'path',
        routing: 'path',
        planning: 'path',
        searching: 'atlas',
        executing: 'forge',
        autonomous: 'forge',
        generating: 'beacon',
        synthesising: 'beacon',
    };

    function detectActivePillar(stage, message) {
        const text = String(message || '');
        for (const p of PILLAR_NAMES) {
            if (new RegExp(`\\b${p}\\b`, 'i').test(text)) return p;
        }
        return STAGE_PILLAR_FALLBACK[stage] || null;
    }

    // ── SYNTHESIS: DRAWN AS A HAND-OFF, BECAUSE THAT IS WHAT IT IS ──────────
    //
    // Synthesis is not an eighth pillar. It is a PURPOSE — the same taxonomy that
    // separates routing, generation, embedding and attestation — and it is BEACON's
    // work. An eighth icon would state something false about the architecture in
    // the one place an operator looks to learn it.
    //
    // What it IS, is a hand-off: a pillar produced something and BEACON turns it
    // into an answer. So the source is the pillar that GENUINELY just ran, held
    // here from the previous status message. When nothing ran before the synthesis
    // — a reply composed with no tool behind it — there is no hand-off to draw and
    // nothing is drawn, rather than an arrow invented to fill the space.
    let lastNonBeaconPillar = null;

    // ── EVERY PILLAR THAT HAS WORKED IN THIS TURN ───────────────────────────
    //
    // `setActivePillar` lit exactly one icon, so the strip could say what is
    // happening now and nothing about what already happened. A turn that routed
    // on PATH and composed on BEACON looked identical, at the moment of
    // composing, to one that had only ever used BEACON.
    //
    // Cleared when the turn ends — `setActivePillar(null)` — for the same reason
    // `lastNonBeaconPillar` is: a trail carried into the next turn would state
    // something false about that turn.
    const turnPillars = new Set();

    function iconFor(strip, pillar) {
        for (const el of strip.children) {
            if (el.getAttribute && el.getAttribute('data-pillar') === pillar) return el;
        }
        return null;
    }

    function setSynthesisFlow(strip, fromPillar) {
        let layer = strip.querySelector('.pillar-flow');
        const to = iconFor(strip, 'beacon');
        const from = fromPillar ? iconFor(strip, fromPillar) : null;

        if (!from || !to || from === to) {
            if (layer) layer.classList.remove('on');
            return;
        }

        if (!layer) {
            layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            layer.setAttribute('class', 'pillar-flow');
            layer.setAttribute('aria-hidden', 'true');
            layer.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
            strip.appendChild(layer);
        }

        // Measured from the live boxes rather than computed from icon size and gap:
        // both of those have changed twice already, and a hardcoded geometry would
        // go on drawing a line to where the icons used to be.
        const box = strip.getBoundingClientRect();
        const a = from.getBoundingClientRect();
        const b = to.getBoundingClientRect();
        const x1 = a.left - box.left + a.width / 2;
        const x2 = b.left - box.left + b.width / 2;
        const y = a.height / 2;
        // Bowed under the row so the line reads as a route between the marks
        // rather than a strike-through across them.
        const lift = y + Math.min(14, Math.abs(x2 - x1) / 5);

        layer.querySelector('path').setAttribute('d', `M ${x1} ${y} Q ${(x1 + x2) / 2} ${lift} ${x2} ${y}`);
        layer.classList.add('on');
    }

    function setActivePillar(pillar, stage) {
        const strip = document.getElementById('ui-pillar-status');
        if (!strip) return;

        // Recorded BEFORE painting, so the pillar working right now is also shown
        // as a participant the moment the turn moves on from it.
        if (pillar) turnPillars.add(pillar);
        else turnPillars.clear();

        // The two ends of a hand-off, when one is being drawn. Computed here so
        // the icons and the curve below cannot disagree about which pillars the
        // animation is between.
        const drawingFlow = stage === 'synthesising' || (pillar === 'beacon' && lastNonBeaconPillar);
        const flowEnds =
            drawingFlow && lastNonBeaconPillar ? new Set([lastNonBeaconPillar, 'beacon']) : new Set();

        for (const icon of strip.children) {
            if (!icon.getAttribute) continue;
            const p = icon.getAttribute('data-pillar');
            icon.classList.toggle('active', Boolean(pillar) && p === pillar);
            icon.classList.toggle('contributed', turnPillars.has(p) && p !== pillar);
            icon.classList.toggle('flow-end', flowEnds.has(p) && p !== pillar);
        }

        if (stage === 'synthesising' || (pillar === 'beacon' && lastNonBeaconPillar)) {
            setSynthesisFlow(strip, lastNonBeaconPillar);
        } else {
            const layer = strip.querySelector('.pillar-flow');
            if (layer) layer.classList.remove('on');
        }

        // Remembered AFTER drawing, so a synthesis turn draws from the pillar that
        // preceded it rather than from itself.
        if (pillar && pillar !== 'beacon') lastNonBeaconPillar = pillar;
        if (!pillar) lastNonBeaconPillar = null; // turn over — the trail is stale
    }

    // A short stage word replaces the full sentence in the visible label —
    // the sentence itself is not lost, just moved to the tooltip and the
    // audit trail, which already had it verbatim.
    const STAGE_LABELS = {
        thinking: 'THINKING',
        routing: 'ROUTING',
        planning: 'PLANNING',
        autonomous: 'WORKING',
        executing: 'EXECUTING',
        generating: 'GENERATING',
        loading: 'LOADING',
        synthesising: 'SYNTHESISING',
        searching: 'SEARCHING',
    };

    function setSystemState(state, label, fullText = null) {
        currentState = state;
        // Null-guarded: these are decorative status elements. 'pulse-path' in
        // particular no longer exists in index.html, which made this function
        // throw a TypeError on every call. Because setSystemState() is invoked
        // in the send handler BEFORE its try/catch, that throw aborted the
        // whole handler silently — the user's message rendered, then nothing:
        // no fetch, no error, no response. A decorative element must never be
        // able to break message sending.
        if (pulsePath && pulsePath.className) pulsePath.className.baseVal = `pulse-path ${state}`;
        if (statusLabel) {
            statusLabel.className = `status-label ${state}`;
            if (label) statusLabel.innerText = formatPillarStatusText(label);
            statusLabel.title = fullText || '';
        }
    }

    // ── CHAT & WEBSOCKET LOGIC ──
    /**
     * The verification panel — rendered from MEASURED FACTS, never from prose.
     *
     * ── WHY THIS IS NOT JUST MORE MARKDOWN ──────────────────────────────────
     *
     * `docs/USABILITY-PLAN.md` T6: no surface may present a model assertion and a
     * verified outcome in the same visual register. The answer already carries a
     * verification block in its text, and it says so — "measured by the system,
     * not written by the model" — but that sentence renders in the same bubble,
     * in the same typeface, as the paragraph above it. It is distinguished only
     * by a reader believing it, and **a model could write the same words**.
     *
     * `refusalNote.js` states the principle for governance refusals: a fact
     * recorded beside the channel cannot be forged through the channel. This is
     * that, for verification. The server sends `verification` as a field; this
     * renders that field and nothing else. Text in the answer that imitates a
     * verification block stays inside `.message-text`, where the model put it.
     *
     * Returns '' when nothing was measured. An empty panel would suggest a
     * verification ran and had nothing to say.
     */
    function renderVerificationPanel(v) {
        if (!v || v.measured !== true) return '';
        const esc = (x) =>
            String(x).replace(
                /[&<>'"]/g,
                (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c],
            );

        const rows = [];
        if (v.gradeWithheld) {
            // The block withholds a grade when the result contradicts itself.
            // Printing one here would state a measurement the measurer refused
            // to make.
            rows.push(['Assurance grade', 'WITHHELD — the verification result is internally inconsistent']);
        } else {
            rows.push(['Assurance grade', v.grade]);
        }
        if (v.script) rows.push(['Script', v.script]);
        rows.push([
            'Syntax',
            v.syntaxChecked === true
                ? `checked with ${v.checker || 'an unnamed parser'}`
                : v.syntaxChecked === false
                  ? 'NOT checked'
                  : 'not reported by the verifier',
        ]);
        rows.push([
            'Execution',
            v.executed
                ? `ran in ${v.method === 'windows_sandbox' ? 'a disposable Windows Sandbox VM' : 'an isolated container'}`
                : 'nothing was executed',
        ]);
        if (v.environmentStartedByCairn) rows.push(['Environment', 'started by CAIRN for this run']);

        const body = rows
            .map(
                ([k, val]) =>
                    `<div style="display:flex;gap:0.75rem;"><span style="min-width:9rem;opacity:0.75;">${esc(k)}</span><span>${esc(val)}</span></div>`,
            )
            .join('');

        return `<div class="verification-panel" data-measured="true" style="margin-top:1rem;border:1px solid var(--border-color);border-left:3px solid #38bdf8;border-radius:4px;padding:0.75rem 0.9rem;font-family:var(--font-mono);font-size:var(--text-xs);color:var(--text-muted);display:flex;flex-direction:column;gap:0.35rem;">
            <div style="font-weight:var(--weight-bold);color:#38bdf8;letter-spacing:var(--tracking-caps);">MEASURED BY CAIRN</div>
            ${body}
        </div>`;
    }

    function addMessage(role, text, usage = null, verification = null) {
        const div = document.createElement('div');
        div.className = `message ${role}-msg`;

        // Extract URLs for citations
        const urlRegex = /(https?:\/\/[^\s]+)/g;
        let citations = [];
        let match;
        while ((match = urlRegex.exec(text)) !== null) {
            citations.push(match[1]);
        }

        const safeText = text.replace(
            /[&<>'"]/g,
            (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c],
        );
        let inner = `<div style="font-size: var(--text-sm); color: var(--text-muted); margin-bottom: 0.4rem;">${role === 'user' ? 'You' : agentName}</div><div class="message-text">${safeText}</div>`;

        if (citations.length > 0 || (usage && (usage.local > 0 || usage.cloud > 0))) {
            inner += `<div style="margin-top: 1rem; padding-top: 0.75rem; border-top: 1px solid var(--border-color); display: flex; flex-direction: column; gap: 0.5rem; font-family: var(--font-mono); font-size: var(--text-xs); color: var(--text-muted);">`;

            if (citations.length > 0 && role === 'agent') {
                citations.forEach((url, i) => {
                    let displayUrl = url.replace(/^https?:\/\//, '');
                    if (displayUrl.length > 45) displayUrl = displayUrl.substring(0, 45) + '...';

                    const docIcon = window.CarbonIcons
                        ? CarbonIcons.get('document', { size: 14, color: 'var(--text-muted)' })
                        : '';
                    inner += `<div style="display: flex; justify-content: space-between; align-items: center;">
                        <a href="${url}" target="_blank" style="color: var(--text-muted); text-decoration: none; display: flex; align-items: center; gap: 0.4rem;">
                            <span>${docIcon}</span> ${displayUrl}
                        </a>
                    </div>`;
                });
            }
            if (usage && (usage.local > 0 || usage.cloud > 0)) {
                let badgeText = [];
                const chipIcon = window.CarbonIcons
                    ? CarbonIcons.get('chip', { size: 14, color: '#38bdf8' })
                    : '';
                const cloudIcon = window.CarbonIcons
                    ? CarbonIcons.get('cloud', { size: 14, color: '#c084fc' })
                    : '';
                if (usage.local > 0) badgeText.push(`${chipIcon} Local: ${usage.local}`);
                if (usage.cloud > 0) badgeText.push(`${cloudIcon} Cloud: ${usage.cloud}`);
                inner += `<div style="display: flex; justify-content: flex-end; opacity: 0.9; gap: 1rem; font-weight: var(--weight-bold);">
                    <span style="display: flex; align-items: center; gap: 0.5rem;">${badgeText.join(' | ')}</span>
                </div>`;
            }
            inner += `</div>`;
        }

        // After the citations/cost strip, and outside `.message-text` — the
        // separation is the point, not the order.
        inner += renderVerificationPanel(verification);

        div.innerHTML = inner;
        chatHistory.appendChild(div);
        chatHistory.scrollTop = chatHistory.scrollHeight;
    }

    function showThinkingIndicator() {
        if (document.getElementById('thinking-indicator')) return;
        const div = document.createElement('div');
        div.id = 'thinking-indicator';
        div.className = 'message agent-msg';
        div.innerHTML = `<strong>${agentName}:</strong><br>
            <div class="typing-indicator">
                <div class="typing-dot"></div>
                <div class="typing-dot"></div>
                <div class="typing-dot"></div>
            </div>
            <div class="thinking-note" id="thinking-note"></div>`;
        chatHistory.appendChild(div);
        chatHistory.scrollTop = chatHistory.scrollHeight;
    }

    // ── THE SILENCE WAS THE PROBLEM, NOT THE WAIT ───────────────────────────
    //
    // §102 measured the cold-load wait at 21.4s against a 360s timeout and
    // concluded "the wait was never the problem, the silence was". The fix went
    // into the STATUS STRIP, which now says LOADING <model> (9GB) on <host>.
    //
    // The first outside review (2026-09-19) hit a 40s load and read it as an
    // unhandled hang anyway, because the CHAT -- where they had just pressed
    // send, and where they were looking -- showed three animated dots and
    // nothing else for the whole wait. The notice was one pane away from the
    // eye it was written for.
    //
    // The elapsed counter is the part that distinguishes a slow turn from a
    // dead one: a number that moves cannot be mistaken for a frozen window.
    let loadNoteTimer = null;

    function noteModelLoading(data) {
        showThinkingIndicator();
        const note = document.getElementById('thinking-note');
        if (!note) return;

        const size = data.sizeGB ? ` (${Math.round(data.sizeGB)}GB)` : '';
        const where = data.host ? ` on ${data.host}` : '';
        const started = Date.now();

        const paint = () => {
            const secs = Math.round((Date.now() - started) / 1000);
            // Stated rather than promised: this says what is happening and that
            // the turn is alive. It does NOT claim the wait never recurs --
            // a model evicted from memory loads again, and a sentence that
            // said otherwise would be the next thing a reviewer falsifies.
            note.textContent =
                `Loading ${data.model}${size}${where} into memory. ` +
                `The turn has not stalled — generation starts when the load finishes. ` +
                `${secs}s so far.`;
        };

        paint();
        clearInterval(loadNoteTimer);
        loadNoteTimer = setInterval(paint, 1000);
    }

    function removeThinkingIndicator() {
        clearInterval(loadNoteTimer);
        loadNoteTimer = null;
        const indicator = document.getElementById('thinking-indicator');
        if (indicator) {
            indicator.remove();
        }
    }

    // ── CONVERSATION HISTORY ──
    let activeConvId = null;
    let chatMessages = [];

    // Read by the Trust & Audit panel, which lives in index.html's inline script
    // and cannot see this scope. A function rather than a mirrored `window`
    // property, because a copy assigned at one moment goes stale the next time
    // the conversation changes — and a stale id here would have the trust panel
    // counting the decisions of a conversation the operator has already left.
    window._getActiveConvId = () => activeConvId;

    function formatRelativeTime(isoStr) {
        const d = new Date(isoStr);
        const now = new Date();
        const diffMs = now - d;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);
        if (diffMins < 1) return 'Just now';
        if (diffMins < 60) return `${diffMins}m ago`;
        if (diffHours < 24) return `${diffHours}h ago`;
        if (diffDays === 1) return 'Yesterday';
        return d.toLocaleDateString();
    }

    async function renderConvList(passedConvs = null) {
        try {
            const convs = passedConvs || (await (await fetch('/api/conversations')).json());
            const list = document.getElementById('conv-list');
            if (!list) return;
            list.innerHTML = '';

            if (convs.length === 0) {
                list.innerHTML = '<div class="conv-section-label">No past conversations</div>';
                return;
            }

            list.innerHTML = '<div class="conv-section-label">Recent</div>';
            convs.forEach((conv) => {
                const item = document.createElement('div');
                item.className = 'conv-item' + (conv.id === activeConvId ? ' active' : '');
                item.dataset.id = conv.id;
                item.innerHTML = `
                    <div class="conv-item-text">
                        <div class="conv-item-title">${conv.title}</div>
                        <div class="conv-item-meta">${formatRelativeTime(conv.createdAt)} · ${conv.messageCount} msgs</div>
                    </div>
                    <button class="conv-delete-btn" data-id="${conv.id}" title="Delete">&#x2715;</button>
                `;
                item.querySelector('.conv-item-text').addEventListener('click', () =>
                    loadConversation(conv.id),
                );
                item.querySelector('.conv-delete-btn').addEventListener('click', async (e) => {
                    e.stopPropagation();
                    if (!confirm(`Delete "${conv.title}"?`)) return;
                    await fetch(`/api/conversations/${conv.id}`, { method: 'DELETE' });
                    if (conv.id === activeConvId) startNewChat();
                    else renderConvList();
                });
                list.appendChild(item);
            });
        } catch (e) {
            console.error('Conv list error:', e);
        }
    }

    async function loadConversation(id) {
        try {
            const res = await fetch(`/api/conversations/${id}/load`, { method: 'POST' });
            const conv = await res.json();
            activeConvId = conv.id;
            chatMessages = conv.messages;
            const histEl = document.getElementById('chat-history');
            histEl.innerHTML = '';
            conv.messages.forEach((m) => addMessage(m.role === 'assistant' ? 'agent' : 'user', m.content));
            renderConvList();
        } catch (e) {
            console.error('Load conv error:', e);
        }
    }

    async function startNewChat() {
        try {
            stopCurrentTTS();
            const res = await fetch('/api/conversations/new', { method: 'POST' });
            const conv = await res.json();
            activeConvId = conv.id;
            chatMessages = [];
            const histEl = document.getElementById('chat-history');
            if (histEl) {
                histEl.innerHTML = `<div class="message system-msg">New conversation started. How can I help?</div>`;
            }
            renderConvList();
        } catch (e) {
            console.error('New chat error:', e);
        }
    }

    async function initConversation() {
        try {
            renderConvList(); // Render past conversations in sidebar RECENT list
            const histEl = document.getElementById('chat-history');
            if (histEl) {
                histEl.innerHTML = `<div class="message system-msg" id="welcome-msg">Welcome</div>`;
            }
            chatMessages = [];
            activeConvId = null;
        } catch (e) {
            console.error('Init conv error:', e);
        }
    }

    document.getElementById('new-chat-btn')?.addEventListener('click', startNewChat);

    // ── CLEAR CHAT MODAL ───────────────────────────────────────────────────────
    const clearChatOverlay = document.getElementById('clear-chat-overlay');
    const clearChatOpenBtn = document.getElementById('clear-chat-open-btn');
    const clearChatCloseBtn = document.getElementById('clear-chat-close-btn');
    const clearChatCancelBtn = document.getElementById('clear-chat-cancel-btn');
    const clearChatConfirmBtn = document.getElementById('clear-chat-confirm-btn');

    if (clearChatOpenBtn) {
        clearChatOpenBtn.addEventListener('click', () => {
            if (clearChatOverlay) clearChatOverlay.style.display = 'flex';
        });
    }

    const closeClearModal = () => {
        if (clearChatOverlay) clearChatOverlay.style.display = 'none';
    };

    if (clearChatCloseBtn) clearChatCloseBtn.addEventListener('click', closeClearModal);
    if (clearChatCancelBtn) clearChatCancelBtn.addEventListener('click', closeClearModal);

    if (clearChatConfirmBtn) {
        clearChatConfirmBtn.addEventListener('click', async () => {
            const selectedRadio = document.querySelector('input[name="clear-time-range"]:checked');
            const range = selectedRadio ? selectedRadio.value : '1h';
            const checkbox = document.getElementById('clear-all-convs-checkbox');
            const applyToAllConvs = checkbox ? checkbox.checked : true;

            clearChatConfirmBtn.disabled = true;
            clearChatConfirmBtn.textContent = 'Clearing...';

            try {
                const res = await fetch('/api/conversations/clear', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ range, applyToAllConvs }),
                });
                const data = await res.json();

                if (!res.ok || !data.success) {
                    throw new Error(data.error || 'Failed to clear chat');
                }

                closeClearModal();

                if (data.activeConversation) {
                    activeConvId = data.activeConversation.id;
                    chatMessages = data.activeConversation.messages || [];
                    const histEl = document.getElementById('chat-history');
                    if (histEl) {
                        histEl.innerHTML = '';
                        if (chatMessages.length > 0) {
                            chatMessages.forEach((m) =>
                                addMessage(m.role === 'assistant' ? 'agent' : 'user', m.content),
                            );
                        } else {
                            histEl.innerHTML = `<div class="message system-msg">Chat history cleared (${range === 'all' ? 'All Time' : range}).</div>`;
                        }
                    }
                }
                renderConvList(data.conversations);
            } catch (e) {
                console.error('Clear chat error:', e);
                alert('Failed to clear chat history: ' + e.message);
            } finally {
                clearChatConfirmBtn.disabled = false;
                clearChatConfirmBtn.textContent = 'Clear Data';
            }
        });
    }

    // ── ACCESSIBILITY: SPOKEN OUTPUT ─────────────────────────────────────────────
    /**
     * Wire the Accessibility card in Settings.
     *
     * Reports unavailability with the actual reason rather than leaving the control
     * inert. A checkbox that can be ticked but produces no sound is the worst
     * possible outcome for the person this feature exists for: they have no visual
     * confirmation to fall back on, and silence looks identical to "nothing to say".
     */
    function initSpeechSettings() {
        const box = document.getElementById('speech-enabled');
        const rate = document.getElementById('speech-rate');
        const rateVal = document.getElementById('speech-rate-value');
        const testBtn = document.getElementById('speech-test');
        const stopBtn = document.getElementById('speech-stop');
        const status = document.getElementById('speech-status');
        if (!box || !window.cairnSpeech) return;

        const s = window.cairnSpeech.support();
        if (!s.available) {
            box.checked = false;
            box.disabled = true;
            if (rate) rate.disabled = true;
            if (testBtn) testBtn.disabled = true;
            if (status) status.textContent = `Unavailable: ${s.reason}`;
            return;
        }

        box.checked = window.cairnSpeech.isEnabled();
        if (rate) {
            rate.value = String(window.cairnSpeech.getRate());
            if (rateVal) rateVal.textContent = `${Number(rate.value).toFixed(1)}x`;
        }
        if (status) {
            status.textContent = box.checked ? 'Replies will be read aloud.' : 'Replies are not read aloud.';
        }

        box.addEventListener('change', () => {
            window.cairnSpeech.setEnabled(box.checked);
            if (status) {
                status.textContent = box.checked
                    ? 'Replies will be read aloud.'
                    : 'Replies are not read aloud.';
            }
            // Confirm audibly on enable, so the user learns immediately that it
            // works rather than waiting for the next reply to find out.
            if (box.checked) {
                window.cairnSpeech.speak('Spoken replies are on.', { interrupt: true });
            } else {
                window.cairnSpeech.stop();
            }
        });

        rate?.addEventListener('input', () => {
            const r = Number(rate.value);
            window.cairnSpeech.setRate(r);
            if (rateVal) rateVal.textContent = `${r.toFixed(1)}x`;
        });
        rate?.addEventListener('change', () => {
            window.cairnSpeech.speak('This is the new speaking rate.', { force: true, interrupt: true });
        });

        testBtn?.addEventListener('click', () => {
            // force: true so the preview works before the setting is switched on —
            // hearing it first is how you decide whether to enable it.
            window.cairnSpeech.speak(
                'This is CAIRN Trust Fabric. Spoken output uses the voices installed on this computer.',
                { force: true, interrupt: true },
            );
        });
        stopBtn?.addEventListener('click', () => window.cairnSpeech.stop());
        initKokoroSettings();
    }

    /**
     * Offline voice: recommendation, download, verification.
     *
     * The recommendation is computed from the same hardware profile that drives
     * fleet selection, and the reasoning is shown rather than just the verdict —
     * a recommendation you cannot interrogate is indistinguishable from a default.
     * The other option stays selectable.
     */
    async function initKokoroSettings() {
        const sel = document.getElementById('speech-engine');
        const recEl = document.getElementById('kokoro-recommendation');
        const listEl = document.getElementById('kokoro-variants');
        const statusEl = document.getElementById('kokoro-status');
        if (!sel || !window.cairnSpeech) return;

        const say = (msg) => {
            if (statusEl) statusEl.textContent = msg || '';
        };

        let opts;
        try {
            opts = await (await fetch('/api/voice/kokoro/options')).json();
        } catch (e) {
            if (recEl) recEl.textContent = `Could not read offline voice options: ${e.message}`;
            return;
        }

        const installed = opts.variants.filter((v) => v.installed);
        sel.options[1].disabled = installed.length === 0;
        sel.options[1].textContent = installed.length
            ? 'Offline voice (Kokoro)'
            : 'Offline voice (not installed)';
        sel.value = window.cairnSpeech.getEngine();

        if (recEl) {
            recEl.textContent = opts.reason;
        }

        if (listEl) {
            listEl.innerHTML = opts.variants
                .map(
                    (v) => `
                <div style="display:flex;align-items:center;gap:0.6rem;margin-bottom:0.45rem;font-size: var(--text-sm)">
                    <button class="action-btn action-btn-primary" data-kokoro-install="${v.id}"
                            ${v.installed ? 'disabled' : ''} style="min-width:104px">
                        ${v.installed ? 'Installed' : 'Download'}
                    </button>
                    <span>
                        <strong>${v.label}</strong>${v.recommended ? ' — recommended for this machine' : ''}
                        <br /><span style="opacity:0.7">${v.describe} About ${v.approxMB} MB.</span>
                        ${v.partial ? '<br /><span style="color:var(--warn)">Partially downloaded; missing ' + v.missing.length + ' file(s).</span>' : ''}
                    </span>
                    ${v.installed ? `<button class="action-btn" data-kokoro-remove="${v.id}">Remove</button>` : ''}
                </div>`,
                )
                .join('');
        }

        if (!opts.pinned) {
            // Stated plainly. Without checksums the download cannot be verified,
            // and the user is entitled to know that before choosing to proceed.
            say(
                'Note: no integrity checksums are pinned for these files in this build, so a download cannot be verified. Installation is blocked until they are pinned, or you sideload from media you control.',
            );
        }

        listEl?.addEventListener('click', async (ev) => {
            const install = ev.target.closest('[data-kokoro-install]');
            const remove = ev.target.closest('[data-kokoro-remove]');

            if (install) {
                const id = install.getAttribute('data-kokoro-install');
                install.disabled = true;
                say('Requesting approval to download the offline voice…');
                try {
                    const res = await fetch('/api/voice/kokoro/install', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ variantId: id }),
                    });
                    const out = await res.json();
                    if (!out.installed) {
                        say(`Not installed: ${out.reason || out.error}`);
                        install.disabled = false;
                        return;
                    }
                    // Files on disk is not proof of speech. Prove it before the
                    // option is offered, so the user never selects a silent engine.
                    say('Downloaded. Verifying it can actually speak…');
                    const check = await window.cairnSpeech.verifyKokoro({ onStatus: say });
                    if (!check.ok) {
                        say(
                            `Downloaded, but it could not produce audio: ${check.reason} Staying on the system voice.`,
                        );
                        return;
                    }
                    say(`Offline voice ready, running on ${check.backend}.`);
                    await initKokoroSettings();
                } catch (e) {
                    say(`Install failed: ${e.message}`);
                    install.disabled = false;
                }
            }

            if (remove) {
                const id = remove.getAttribute('data-kokoro-remove');
                await fetch('/api/voice/kokoro/remove', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ variantId: id }),
                });
                if (window.cairnSpeech.getEngine() === 'kokoro') window.cairnSpeech.setEngine('system');
                say('Offline voice removed. Using the system voice.');
                await initKokoroSettings();
            }
        });

        sel.addEventListener('change', async () => {
            if (sel.value !== 'kokoro') {
                window.cairnSpeech.setEngine('system');
                say('Using the system voice.');
                return;
            }
            say('Starting the offline voice…');
            const check = await window.cairnSpeech.verifyKokoro({ onStatus: say });
            if (!check.ok) {
                // Refuse the selection rather than accepting it and going quiet.
                sel.value = 'system';
                window.cairnSpeech.setEngine('system');
                say(`${check.reason} Staying on the system voice.`);
                return;
            }
            window.cairnSpeech.setEngine('kokoro');
            say(`Offline voice active, running on ${check.backend}.`);
        });
    }

    /**
     * The Updates card.
     *
     * ── WHAT THIS DELIBERATELY DOES NOT DO ──────────────────────────────────
     * Download anything. CAIRN has no code-signing certificate, so an updater
     * that installed what it fetched would be installing unsigned code — see
     * docs/RELEASE-CHECKLIST.md. Every state below ends in either silence or a
     * link the operator follows themselves.
     *
     * ── EVERY STATE SAYS WHAT IT MEANS ──────────────────────────────────────
     * Four of the five are NOT invitations, and rendering them the same way is
     * how "we could not verify this release" turns into a download. In
     * particular `unverified` is a WARNING, styled as one, with no link.
     */
    function initUpdateSettings() {
        const box = document.getElementById('update-check-enabled');
        const btn = document.getElementById('update-check-now');
        const status = document.getElementById('update-status');
        const result = document.getElementById('update-result');
        if (!box || !btn) return;

        const setStatus = (t) => {
            if (status) status.textContent = t;
        };

        function render(r) {
            if (!result) return;
            if (!r) {
                result.style.display = 'none';
                return;
            }
            result.style.display = 'block';

            // `when` is stated on every state. A panel that shows a verdict with no
            // time attached is how a failed fetch from an hour ago keeps reading as
            // "up to date" — §1's rule applied to a status line.
            const when = r.checkedAt ? new Date(r.checkedAt).toLocaleString() : 'unknown time';

            if (r.state === 'available') {
                result.innerHTML =
                    `<strong>Version ${escapeHtml(r.latestVersion)} is available.</strong> ` +
                    `Signed by the same key as previous releases (checked ${escapeHtml(when)}).<br />` +
                    `<a href="${escapeHtml(r.releaseUrl)}" target="_blank" rel="noopener noreferrer">Open the release page</a> ` +
                    `— download it yourself and run <code>verify-release.cjs</code> before installing. ` +
                    `CAIRN will not install it for you.`;
                result.style.color = '';
            } else if (r.state === 'unverified') {
                // The one state that must never look like an invitation.
                result.innerHTML =
                    `<strong>Warning: a release was found that CAIRN could not verify.</strong><br />` +
                    `${escapeHtml(r.reason || '')}<br />No link is shown deliberately. Checked ${escapeHtml(when)}.`;
                result.style.color = 'var(--danger, #c0392b)';
            } else if (r.state === 'unreachable') {
                // Offline is a supported configuration, not a fault.
                result.textContent = `Could not reach the release feed (checked ${when}). This is expected on a machine with no internet access.`;
                result.style.color = '';
            } else if (r.state === 'current') {
                result.textContent = `You are running the newest published release (checked ${when}).`;
                result.style.color = '';
            } else {
                result.style.display = 'none';
            }
        }

        function escapeHtml(s) {
            return String(s ?? '').replace(
                /[&<>"']/g,
                (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
            );
        }

        /**
         * ── A FAILED READ MUST NOT RENDER AS "OFF" ──────────────────────────
         * Found in the live pass, not by a test. This ran once at init, and on a
         * cold start it races the server coming up — so the fetch threw, and the
         * card was left showing an UNCHECKED box, a blank version and a blank
         * fingerprint.
         *
         * That is the worst available outcome for this particular control. An
         * unchecked privacy toggle is a positive claim: it tells the operator no
         * outbound request is made. The server meanwhile had consent recorded and
         * would happily make one. The panel was not merely stale, it was asserting
         * the opposite of the truth about a network boundary.
         *
         * So: on failure the control is DISABLED and says the state is unknown —
         * an honest "cannot tell" rather than a confident wrong answer — and the
         * read is retried whenever the operator opens the tab, which is the moment
         * they actually look.
         */
        let loaded = false;

        async function load() {
            try {
                const r = await fetch('/api/updates/status').then((x) => x.json());
                box.disabled = false;
                // Cleared explicitly. A checkbox left indeterminate renders as a
                // DASH rather than a tick, so after a failed read followed by a
                // successful retry the operator saw "unknown" over a setting that
                // was known and on. Found by driving the recovery, not the failure —
                // the failure path looked perfect on its own.
                box.indeterminate = false;
                box.checked = r.enabled === true;
                btn.disabled = !box.checked;
                const cur = document.getElementById('update-current-version');
                if (cur) cur.textContent = r.currentVersion || '—';
                const host = document.getElementById('update-host');
                if (host && r.host) host.textContent = r.host;
                const fp = document.getElementById('update-fingerprint');
                if (fp) fp.textContent = r.signingKeyFingerprint || '—';
                render(r.lastResult);
                setStatus(box.checked ? '' : 'No outbound request is made while this is off.');
                loaded = true;
            } catch {
                // Indeterminate, and shown as such.
                box.disabled = true;
                btn.disabled = true;
                box.indeterminate = true;
                setStatus('Could not read the update setting, so it is not shown. Reopen this tab to retry.');
                loaded = false;
            }
        }

        box.addEventListener('change', async () => {
            const enabled = box.checked;
            btn.disabled = !enabled;
            setStatus('Saving...');
            try {
                await fetch('/api/updates/settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled }),
                });
                if (!enabled) render(null);
                setStatus(
                    enabled
                        ? 'On. Nothing is sent about this machine.'
                        : 'No outbound request is made while this is off.',
                );
            } catch {
                setStatus('Could not save that setting.');
            }
        });

        btn.addEventListener('click', async () => {
            btn.disabled = true;
            setStatus('Checking...');
            try {
                const r = await fetch('/api/updates/check', { method: 'POST' }).then((x) => x.json());
                render(r);
                setStatus('');
            } catch {
                setStatus('The check could not be run.');
            } finally {
                btn.disabled = !box.checked;
            }
        });

        // Retry when the operator opens the tab. The first load races app startup,
        // and this is both the cheapest retry and the one that happens at the exact
        // moment somebody is looking at the card.
        document.querySelector('[data-settings-tab="maintenance"]')?.addEventListener('click', () => {
            if (!loaded) load();
        });

        load();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initSpeechSettings);
        document.addEventListener('DOMContentLoaded', initUpdateSettings);
    } else {
        initSpeechSettings();
        initUpdateSettings();
    }

    // ── TTS AUDIO QUEUE (PARKED — server-engine path, not currently reachable) ───
    // This is the streaming audio pipeline for a SERVER-side speech engine: fetch
    // an audio blob per sentence from /api/tts, schedule it on an AudioContext,
    // prefetch the next. It is intact and unreferenced.
    //
    // Nothing calls processVoiceQueue() any more. Spoken output now goes through
    // window.cairnSpeech (public/speech.js), which uses the browser engine and the
    // user's own system voices. This code stays because it is the scaffolding the
    // Kokoro path will need once an ONNX runtime and the voice packs exist — and
    // rewriting it later would be wasted work.
    //
    // Left deliberately rather than deleted, but flagged so nobody reads it as live:
    // until then every call here would hit /api/tts, which returns 501.
    let ttsAudioCtx = null;
    let ttsActiveSources = [];
    // Mutex: only one processVoiceQueue loop may run at a time.
    // ttsQueueLock is a Promise while a loop is active, null when idle.
    let ttsQueueLock = null;
    let ttsNextStartTime = 0;
    let ttsStreamQueue = [];
    let ttsPrefetchQueue = [];

    function stopCurrentTTS() {
        // Invalidate any running lock so the active loop exits cleanly
        ttsQueueLock = null;
        ttsNextStartTime = 0; // reset to prevent silence gap on next playback
        ttsActiveSources.forEach((source) => {
            try {
                source.stop();
            } catch (e) {}
        });
        ttsActiveSources = [];
        if (ttsAudioCtx && ttsAudioCtx.state !== 'closed') {
            ttsAudioCtx.close().catch((e) => console.error('[TTS] AudioContext close error:', e));
        }
        ttsAudioCtx = null;
        ttsStreamQueue = [];
        ttsPrefetchQueue = [];
    }

    /** Robustly split text into chunks suitable for TTS (max ~300 chars) */
    function chunkText(text) {
        if (!window.Intl || !window.Intl.Segmenter) {
            return text.match(/[^.!?\n]+[.!?\n]+(\s|$)|[^.!?\n]+$/g) || [text];
        }
        const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
        return Array.from(segmenter.segment(text))
            .map((s) => s.segment.trim())
            .filter(Boolean);
    }

    function cleanTextForTTS(text) {
        let t = text.replace(/```[\s\S]*?```/g, '');
        t = t.replace(/`[^`]*`/g, '');
        t = t.replace(/https?:\/\/[^\s]+/g, 'link');
        t = t.replace(/[*_~#]/g, '').trim();
        return t;
    }

    async function fetchTTSBlob(text) {
        const res = await fetch('/api/tts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
        });
        if (!res.ok) throw new Error(`TTS fetch failed: ${res.status}`);
        return res.blob();
    }

    // Push a new sentence into the streaming TTS queue
    /**
     * Queue a sentence produced mid-stream.
     *
     * Gated at the top so a disabled setting costs nothing on the streaming hot
     * path — this runs once per sentence of every reply.
     */
    function enqueueVoiceChunk(text) {
        if (!window.cairnSpeech || !window.cairnSpeech.isEnabled()) return;
        const cleanText = cleanTextForTTS(text);
        if (!cleanText) return;
        window.cairnSpeech.speak(cleanText);
    }

    // Play a complete text block (used for Welcome message and "Test TTS" button)
    /**
     * Speak a complete block of text.
     *
     * Routed through the browser speech engine and gated on the accessibility
     * setting. Previously this called /api/tts unconditionally on every welcome
     * message and every streamed sentence — an endpoint that returns 501 because
     * src/voice/tts.js is a stub. So every message produced a failed request, and
     * anyone reading the network tab saw errors that looked like a broken feature
     * rather than an unbuilt one.
     */
    async function playVoice(text) {
        stopCurrentTTS();
        if (!window.cairnSpeech || !window.cairnSpeech.isEnabled()) return;
        window.cairnSpeech.speak(text, { interrupt: true });
    }

    async function processVoiceQueue() {
        // Mutex: bail out immediately if another loop is already running
        if (ttsQueueLock) return;

        // Capture a unique token for this invocation. If stopCurrentTTS()
        // is called it nullifies ttsQueueLock, and the while-loop below
        // checks identity to know it has been cancelled.
        const lockToken = {};
        ttsQueueLock = lockToken;

        try {
            if (!ttsAudioCtx || ttsAudioCtx.state === 'closed') {
                ttsAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
            }
            if (ttsAudioCtx.state === 'suspended') {
                await ttsAudioCtx.resume();
            }

            let prefetchPromise = null;

            while (ttsStreamQueue.length > 0 && ttsQueueLock === lockToken) {
                const chunk = ttsStreamQueue.shift();
                let currentBlob;

                if (prefetchPromise) {
                    currentBlob = await prefetchPromise;
                    prefetchPromise = null;
                } else {
                    currentBlob = await fetchTTSBlob(chunk).catch((e) => {
                        console.error('[TTS] Fetch error:', e);
                        return null;
                    });
                }

                if (!currentBlob || ttsQueueLock !== lockToken) break;

                // Prefetch next chunk while we decode/play the current one
                if (ttsStreamQueue.length > 0) {
                    prefetchPromise = fetchTTSBlob(ttsStreamQueue[0]).catch(() => null);
                }

                try {
                    const arrayBuffer = await currentBlob.arrayBuffer();
                    if (ttsQueueLock !== lockToken) break; // cancelled during decode
                    const audioBuffer = await ttsAudioCtx.decodeAudioData(arrayBuffer);

                    const source = ttsAudioCtx.createBufferSource();
                    source.buffer = audioBuffer;
                    source.connect(ttsAudioCtx.destination);

                    const now = ttsAudioCtx.currentTime;
                    if (ttsNextStartTime < now) {
                        ttsNextStartTime = now + 0.05; // tight gap on resync
                    }

                    source.start(ttsNextStartTime);
                    ttsNextStartTime += audioBuffer.duration;
                    ttsActiveSources.push(source);

                    source.onended = () => {
                        ttsActiveSources = ttsActiveSources.filter((s) => s !== source);
                    };
                } catch (e) {
                    console.error('[TTS] Playback error:', e);
                }
            }
        } finally {
            // Only release the lock if we still own it (stopCurrentTTS may have nullified it)
            if (ttsQueueLock === lockToken) {
                ttsQueueLock = null;
            }
        }
    }
    function blobIsValid(blob) {
        return blob && blob instanceof Blob;
    }
    // ─────────────────────────────────────────────────────────────────────────────
    // Expose TTS stop for Electron main process clean shutdown (called via executeJavaScript on quit)
    window._cairnStopTTS = function () {
        try {
            stopCurrentTTS();
        } catch (e) {}
    };

    let currentImageData = null;
    let currentUploadId = null;
    const previewContainer = document.getElementById('chat-image-preview');
    const previewImg = document.getElementById('chat-preview-img');
    const removePreviewBtn = document.getElementById('remove-preview-btn');

    // ── LICENCE DROPPED INTO CHAT ────────────────────────────────────────────
    /**
     * Recognise a CAIRN licence, validate it, and offer to install it.
     *
     * Returns true if the file was handled as a licence, false to fall through to
     * the normal document upload.
     *
     * Detection is on SHAPE, not filename. People rename downloads — "licence (2).json"
     * is the file Alex actually had — so matching on a name would fail for exactly
     * the case this is meant to serve, while a signed payload is unambiguous.
     */
    async function maybeHandleLicenceDrop(file) {
        if (!/\.json$/i.test(file.name)) return false;
        // Licences are small. Refusing to read a large file into memory on the off
        // chance it is one is cheap insurance.
        if (file.size > 256 * 1024) return false;

        let text;
        try {
            text = await file.text();
        } catch {
            return false;
        }

        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return false; // not JSON at all; let the document path have it
        }
        const looksLikeLicence =
            parsed && typeof parsed === 'object' && parsed.signature && (parsed.payload || parsed.edition);
        if (!looksLikeLicence) return false;

        addMessage('agent', `Reading ${file.name}…`);

        let info;
        try {
            const res = await fetch('/api/licence/inspect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ licence: text }),
            });
            info = await res.json();
            if (!res.ok) throw new Error(info.error || `HTTP ${res.status}`);
        } catch (err) {
            addMessage('agent', `That looks like a licence, but I could not check it: ${err.message}`);
            return true;
        }

        if (!info.valid) {
            // Say which of the three things is wrong. "Invalid" alone sends someone
            // hunting for tampering when the real problem is often a wrong machine.
            let detail;
            if (!info.signatureVerified) {
                detail =
                    'The signature does not verify, so this file was modified or was not issued by CAIRN.';
            } else if (info.expired) {
                detail = `The signature is genuine, but the licence expired on ${String(info.expiresAt).slice(0, 10)}.`;
            } else if (!info.nodeLockMatches) {
                detail =
                    `The signature is genuine, but this licence is locked to a different machine. ` +
                    `This machine's ID is ${info.thisMachineFingerprint}. Ask for a licence issued against that, or an unlocked one.`;
            } else {
                detail = info.reason || 'It did not validate.';
            }
            addMessage(
                'agent',
                `I checked that licence and it is not usable here. ${detail}\n\nNothing has been changed.`,
            );
            return true;
        }

        const lines = [
            `That licence checks out. Here is what it grants before I install anything:`,
            ``,
            `Edition: ${String(info.edition).toUpperCase()}`,
            info.licensee ? `Licensed to: ${info.licensee}` : null,
            info.seats ? `Seats: ${info.seats}` : null,
            `Expires: ${info.expiresAt ? String(info.expiresAt).slice(0, 10) : 'never'}`,
            info.nodeLocked
                ? `Node-locked: yes, and it matches this machine`
                : `Node-locked: no, it is portable`,
            `Entitlements: ${info.features.includes('*') ? 'all features' : info.features.join(', ')}`,
            ``,
            `Install it?`,
        ].filter((l) => l !== null);

        addMessage('agent', lines.join('\n'));
        renderLicenceInstallPrompt(text, info);
        return true;
    }

    /** Two buttons, appended after the summary. Consent is explicit, not implied by the drop. */
    function renderLicenceInstallPrompt(rawLicence, info) {
        const host = document.getElementById('chat-history');
        if (!host) return;

        const wrap = document.createElement('div');
        wrap.className = 'message system-msg';
        wrap.style.cssText = 'display:flex; gap:8px; align-items:center; flex-wrap:wrap;';

        // `action-btn` / `action-btn-primary` are CAIRN's own classes from
        // styles/index.css. The earlier `btn` / `btn-secondary` are not defined
        // anywhere in this app, so the browser fell back to default grey chrome —
        // controls that look foreign to the product read as untrusted, which is the
        // opposite of what a licence prompt should convey.
        const install = document.createElement('button');
        install.className = 'action-btn action-btn-primary';
        install.textContent = `Install ${String(info.edition).toUpperCase()} licence`;

        const cancel = document.createElement('button');
        cancel.className = 'action-btn';
        cancel.textContent = 'Not now';

        const status = document.createElement('span');
        status.style.cssText = 'font-size: var(--text-sm); opacity:0.8;';

        install.addEventListener('click', async () => {
            install.disabled = true;
            cancel.disabled = true;
            status.textContent = 'Installing…';
            try {
                const res = await fetch('/api/licence', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ licence: rawLicence }),
                });
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.error || 'Install failed');

                status.textContent = '';
                wrap.remove();
                // Confirm from what the server reports back, not from what we sent —
                // the question is what is now active, and only the server can answer it.
                addMessage(
                    'agent',
                    [
                        `Licence installed. ${String(data.edition).toUpperCase()} edition is now active.`,
                        ``,
                        `Now available: ${
                            Array.isArray(data.features) && data.features.includes('*')
                                ? 'all features'
                                : (data.features || []).join(', ') || 'see Settings'
                        }`,
                        ``,
                        `Ask me "what edition am I running" any time to check.`,
                    ].join('\n'),
                );
                if (typeof window._refreshSettingsView === 'function') window._refreshSettingsView();
            } catch (err) {
                install.disabled = false;
                cancel.disabled = false;
                status.textContent = `Not installed: ${err.message}`;
                status.style.color = 'var(--danger, #ef4444)';
            }
        });

        cancel.addEventListener('click', () => {
            wrap.remove();
            addMessage('agent', 'Left as is. Upload the file again whenever you want to install it.');
        });

        wrap.append(install, cancel, status);
        host.appendChild(wrap);
        host.scrollTop = host.scrollHeight;
    }

    /**
     * Drag and drop onto the chat.
     *
     * "Upload it to the chat" means dropping the file, not locating a paperclip.
     * Licences are recognised and handled here; anything else falls through to the
     * normal attachment path so this adds a gesture rather than a special case.
     */
    (function enableChatDrop() {
        const zone = document.getElementById('chat-history');
        if (!zone) return;

        let depth = 0; // dragenter/leave fire per child element, so count instead of toggling
        const show = (on) => {
            zone.style.outline = on ? '2px dashed var(--accent, #3b82f6)' : '';
            zone.style.outlineOffset = on ? '-8px' : '';
        };

        ['dragenter', 'dragover'].forEach((ev) =>
            zone.addEventListener(ev, (e) => {
                if (!e.dataTransfer?.types?.includes('Files')) return;
                e.preventDefault();
                if (ev === 'dragenter') depth++;
                show(true);
            }),
        );
        zone.addEventListener('dragleave', () => {
            depth = Math.max(0, depth - 1);
            if (depth === 0) show(false);
        });

        zone.addEventListener('drop', async (e) => {
            if (!e.dataTransfer?.files?.length) return;
            e.preventDefault();
            depth = 0;
            show(false);

            const file = e.dataTransfer.files[0];
            if (await maybeHandleLicenceDrop(file)) return;

            // Not a licence: hand it to the existing attachment input so there is
            // one upload path rather than two that can drift apart.
            const input = document.getElementById('chat-file-input');
            if (input) {
                const dt = new DataTransfer();
                dt.items.add(file);
                input.files = dt.files;
                input.dispatchEvent(new Event('change'));
            }
        });
    })();

    // ── FILE ATTACHMENT DOM ──
    const fileInput = document.getElementById('chat-file-input');
    const attachFileBtn = document.getElementById('attach-file-btn');
    const filePreview = document.getElementById('chat-file-preview');
    const fileNameEl = document.getElementById('chat-file-name');
    const fileMetaEl = document.getElementById('chat-file-meta');
    const removeFileBtn = document.getElementById('remove-file-btn');

    if (removePreviewBtn) {
        removePreviewBtn.addEventListener('click', () => {
            currentImageData = null;
            previewContainer.style.display = 'none';
            previewImg.src = '';
        });
    }

    if (attachFileBtn && fileInput) {
        attachFileBtn.addEventListener('click', () => fileInput.click());

        fileInput.addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (!file) return;

            // A licence is not a document to summarise — it changes what the product
            // is permitted to do. Recognising it here means the operator drops the
            // file they were sent and CAIRN takes it from there, instead of being
            // asked to find a path or open the file and paste JSON out of it.
            if (await maybeHandleLicenceDrop(file)) {
                fileInput.value = '';
                return;
            }

            // Show loading state
            filePreview.style.display = 'flex';
            fileNameEl.textContent = file.name;
            fileMetaEl.textContent = 'Uploading...';

            const formData = new FormData();
            formData.append('file', file);

            try {
                const res = await fetch('/api/upload', {
                    method: 'POST',
                    body: formData,
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Upload failed');

                currentUploadId = data.uploadId;
                fileMetaEl.textContent = `${data.pageCount} page${data.pageCount !== 1 ? 's' : ''} · ${(data.charCount / 1024).toFixed(1)} KB text`;
            } catch (err) {
                fileMetaEl.textContent = `Error: ${err.message}`;
                fileMetaEl.style.color = '#ef4444';
            }
            // Clear input so same file can be selected again
            fileInput.value = '';
        });
    }

    if (removeFileBtn) {
        removeFileBtn.addEventListener('click', async () => {
            if (currentUploadId) {
                await fetch(`/api/upload/${currentUploadId}`, { method: 'DELETE' }).catch(() => {});
            }
            currentUploadId = null;
            filePreview.style.display = 'none';
            fileNameEl.textContent = '';
            fileMetaEl.textContent = '';
            fileMetaEl.style.color = ''; // reset error color if any
        });
    }

    chatInput.addEventListener('paste', (e) => {
        const items = (e.clipboardData || e.originalEvent.clipboardData).items;
        for (let index in items) {
            const item = items[index];
            if (item.kind === 'file' && item.type.startsWith('image/')) {
                const file = item.getAsFile();
                const reader = new FileReader();
                reader.onload = (event) => {
                    currentImageData = event.target.result;
                    previewImg.src = currentImageData;
                    previewContainer.style.display = 'block';
                };
                reader.readAsDataURL(file);
            }
        }
    });

    // ── SLASH COMMANDS ──────────────────────────────────────────────────────
    //
    // The menu is built from /api/commands, which serves the same table the
    // orchestrator matches against. A command shown here therefore always has a
    // handler — the drift scriptedCommands.js exists to prevent, closed by
    // construction rather than by discipline.
    //
    // Client commands (/help, /new, /clear, /audit, /trust) never reach a model
    // or a tool. That is deliberate: they are the ones most likely to be typed
    // when something else is broken.
    let SLASH = [];
    let slashIndex = 0;
    const slashMenu = document.getElementById('slash-menu');

    fetch('/api/commands')
        .then((r) => r.json())
        .then((d) => {
            SLASH = d.commands || [];
        })
        .catch(() => {
            // A failed fetch means no menu, not a broken input. The commands
            // still work when typed in full, because matching happens server
            // side — the menu is discovery, not the mechanism.
            SLASH = [];
        });

    function slashMatches() {
        const v = chatInput.value;
        if (!/^\/[a-z0-9-]*$/i.test(v.trim()) || v.includes('\n')) return [];
        const q = v.trim().slice(1).toLowerCase();
        return SLASH.filter((c) => c.slash.slice(1).startsWith(q));
    }

    // The placeholder is swapped while the menu is open and restored when it
    // closes, so the input itself tells you what typing does next.
    const SLASH_FILTER_PLACEHOLDER = 'Type to filter, Enter to run, Esc to close';
    let placeholderBeforeSlash = null;

    function renderSlashMenu() {
        if (!slashMenu) return;
        const matches = slashMatches();
        const typed = chatInput.value.trim();

        if (matches.length === 0) {
            // A "/" that matches nothing is not the same as not typing "/" at
            // all. Saying so beats silently vanishing, which reads as the menu
            // being broken — and an unknown /command is REFUSED server-side, so
            // the user is better told now than after pressing Enter.
            if (/^\/[a-z0-9-]*$/i.test(typed) && typed.length > 1) {
                slashMenu.innerHTML = `<div class="slash-empty">No command matches "${typed}". Press Esc, or delete back to / to see them all.</div>`;
                slashMenu.style.display = 'block';
                return;
            }
            hideSlashMenu();
            return;
        }

        if (placeholderBeforeSlash === null) {
            placeholderBeforeSlash = chatInput.placeholder;
            chatInput.placeholder = SLASH_FILTER_PLACEHOLDER;
        }

        if (slashIndex >= matches.length) slashIndex = 0;
        slashMenu.innerHTML =
            `<div class="slash-head">${matches.length} command${matches.length === 1 ? '' : 's'} — answered directly, without a model</div>` +
            matches
                .map(
                    (c, i) =>
                        `<div class="slash-item${i === slashIndex ? ' slash-item-active' : ''}" data-slash="${c.slash}" role="option" aria-selected="${i === slashIndex}">
                        <span class="slash-item-name">${c.slash}</span>
                        <span class="slash-item-summary">${c.summary}</span>
                    </div>`,
                )
                .join('');
        slashMenu.style.display = 'block';

        // Keep the highlighted row in view when arrowing past the fold.
        slashMenu.querySelector('.slash-item-active')?.scrollIntoView({ block: 'nearest' });
    }

    function hideSlashMenu() {
        if (slashMenu) {
            slashMenu.style.display = 'none';
            slashMenu.innerHTML = '';
        }
        if (placeholderBeforeSlash !== null) {
            chatInput.placeholder = placeholderBeforeSlash;
            placeholderBeforeSlash = null;
        }
        slashIndex = 0;
    }

    chatInput.addEventListener('input', renderSlashMenu);
    chatInput.addEventListener('blur', () => setTimeout(hideSlashMenu, 150));

    chatInput.addEventListener('keydown', (e) => {
        const matches = slashMatches();
        if (matches.length === 0 || slashMenu?.style.display === 'none') return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            slashIndex = (slashIndex + 1) % matches.length;
            renderSlashMenu();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            slashIndex = (slashIndex - 1 + matches.length) % matches.length;
            renderSlashMenu();
        } else if (e.key === 'Tab' || (e.key === 'Enter' && matches.length > 0)) {
            // Tab completes; Enter completes AND sends, because a user who has
            // picked a command from a list has already chosen it.
            e.preventDefault();
            chatInput.value = matches[slashIndex].slash;
            hideSlashMenu();
            if (e.key === 'Enter') sendBtn.click();
        } else if (e.key === 'Escape') {
            hideSlashMenu();
        }
    });

    slashMenu?.addEventListener('mousedown', (e) => {
        const item = e.target.closest('.slash-item');
        if (!item) return;
        e.preventDefault();
        chatInput.value = item.getAttribute('data-slash');
        hideSlashMenu();
        sendBtn.click();
    });

    /** Client-side commands, executed in the browser with nothing in the loop. */
    window._runClientCommand = (action) => {
        // Every id here was checked against index.html. A `?.click()` on a
        // missing element does nothing and reports nothing, so a typo would make
        // a command that silently no-ops — which is worse than one that errors.
        if (action === 'new-chat') document.getElementById('new-chat-btn')?.click();
        else if (action === 'clear-chat') document.getElementById('clear-chat-open-btn')?.click();
        // `/audit` calls the opener directly rather than synthesising a click on
        // a chrome element. The button it used to click no longer exists.
        else if (action === 'open-audit') window._openAuditTrace?.();
        else if (action === 'open-trust') {
            document.querySelector('.nav-btn[data-target="trust-view"]')?.click();
        }
    };

    /*
     * ── STARTER CHIPS ────────────────────────────────────────────────────────
     * The greeting names three things to try; these send them without retyping.
     * Two rules, and both are about not taking the offer away prematurely:
     *
     *   - The chip is retired AFTER the message is sent, not on click. A chip
     *     that vanishes on mousedown and then fails to send has removed the
     *     suggestion and delivered nothing.
     *   - The text sent is the server's, not the label's. Both come from the
     *     same `currentStarters()` call, so there is nothing to drift — but
     *     reading the text off the element the user clicked keeps it that way
     *     even if someone later makes the label shorter than the prompt.
     *
     * The list itself is chosen per install as of 2.2.3 (connectors configured,
     * scripts already written, how capable the fleet is), so this strip can no
     * longer be reasoned about as three fixed strings. What has not changed is
     * that every phrase it shows either resolves to a scripted handler or is an
     * ordinary request — see src/onboarding/starterPrompts.js.
     */
    const starterStrip = document.getElementById('starter-chips');

    async function renderStarterChips() {
        if (!starterStrip) return;
        let starters = [];
        try {
            const res = await fetch('/api/onboarding/starters');
            starters = (await res.json()).starters || [];
        } catch {
            // A failed fetch means no chips, not a broken input. The greeting
            // still lists the same three phrases in full, so nothing is lost
            // that the operator cannot type.
            starters = [];
        }
        starterStrip.innerHTML = '';
        if (!starters.length) {
            starterStrip.hidden = true;
            return;
        }
        for (const s of starters) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'starter-chip';
            btn.textContent = s.text;
            btn.dataset.starterId = s.id;
            btn.dataset.starterText = s.text;
            starterStrip.appendChild(btn);
        }
        starterStrip.hidden = false;
    }

    starterStrip?.addEventListener('click', async (ev) => {
        const chip = ev.target.closest('.starter-chip');
        if (!chip || chip.disabled) return;
        const { starterId, starterText } = chip.dataset;

        // Disabled, not removed: if sending fails the chip is still there and
        // still says what it would have sent.
        chip.disabled = true;
        chatInput.value = starterText;
        chatInput.dispatchEvent(new Event('input', { bubbles: true }));
        sendBtn.click();

        try {
            await fetch('/api/onboarding/starter-used', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: starterId }),
            });
        } catch {
            /* it was sent; failing to record that is not worth interrupting anyone */
        }
        await renderStarterChips();
    });

    renderStarterChips();
    // Re-read after a new conversation: re-running guided setup resets the
    // dismissals server-side, and this is the moment that becomes visible.
    window._refreshStarterChips = renderStarterChips;

    // The slash menu was reachable only by knowing to type "/" — discoverable
    // for people who already knew. This opens the same menu, from the same
    // table, rather than duplicating the list anywhere.
    // There was briefly a "/" button here. It is gone: the menu opening when you
    // TYPE "/" is the discoverable behaviour, and it only felt broken because
    // `.input-area` was not a positioned ancestor, so the menu rendered 172px
    // above the top of the viewport. A button was compensating for a layout bug
    // by adding a second way to reach the same broken thing.

    sendBtn.addEventListener('click', async () => {
        hideSlashMenu();
        const text = chatInput.value.trim();
        if (!text && !currentImageData && !currentUploadId) return;

        addMessage('user', text || '[Sent an image]');
        chatInput.value = '';
        chatInput.style.height = 'auto';
        chatInput.focus();

        const userPayload = { role: 'user', content: text };
        if (currentImageData) {
            userPayload.image = currentImageData;
            // Clear preview
            currentImageData = null;
            previewContainer.style.display = 'none';
            previewImg.src = '';
        }
        chatMessages.push(userPayload);

        // Capture upload ID before clearing UI
        const sentUploadId = currentUploadId;
        if (currentUploadId) {
            currentUploadId = null;
            filePreview.style.display = 'none';
        }

        // NOTE: these two are inside the try on purpose. Previously they sat
        // above it, so a throw in either (e.g. setSystemState hitting a
        // missing DOM node) aborted the handler before fetch() was ever
        // called — producing exactly "the app does nothing": user message on
        // screen, no network request, no error. Anything that can throw
        // between capturing the message and sending it belongs in here.
        try {
            setSystemState('cloud', 'ORCHESTRATOR PLANNING (GEMINI)');
            showThinkingIndicator();

            const res = await fetch('/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messages: chatMessages, uploadId: sentUploadId }),
            });
            const data = await res.json();

            if (!res.ok) {
                throw new Error(data.error || 'Server returned an error');
            }

            const reply = data.choices[0].message.content;
            const usage = data.usage;

            // Re-render the full message with citations/usage metadata now that generation is done
            if (activeStreamMessageEl) {
                activeStreamMessageEl.remove();
                activeStreamMessageEl = null;
            } else {
                removeThinkingIndicator();
            }

            // A client command answers with an action rather than prose. `/help`
            // carries both — the list to show and nothing to do — so the text is
            // rendered whenever there is any, and the action runs regardless.
            if (data.clientAction) {
                if (reply && reply.trim()) {
                    addMessage('agent', reply, usage);
                    chatMessages.push({ role: 'assistant', content: reply });
                }
                window._runClientCommand(data.clientAction);
                setSystemState('idle', 'IDLE');
                return;
            }

            addMessage('agent', reply, usage, data.verification || null);
            chatMessages.push({ role: 'assistant', content: reply });
            // playVoice is now handled dynamically during stream_token events
        } catch (e) {
            removeThinkingIndicator();
            addMessage('agent', `[Error] ${e.message}`);
        }

        setSystemState('idle', 'IDLE');
        fetchStats();
    });

    chatInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendBtn.click();
        }
    });

    chatInput.addEventListener('input', () => {
        chatInput.style.height = 'auto';
        chatInput.style.height = chatInput.scrollHeight + 'px';
    });

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams(window.location.search);
    const token = params.get('auth');
    const wsUrl = token
        ? `${protocol}//${window.location.host}/?auth=${token}`
        : `${protocol}//${window.location.host}`;
    const ws = new WebSocket(wsUrl);
    // Expose globally so the approval modal can send responses back
    window._jarvisWS = ws;
    const terminalOutput = document.getElementById('terminal-output');

    ws.onerror = (err) => {
        console.error('WebSocket error:', err);
        warmupStatus.textContent = 'Connection error...';
        dismissWarmup();
    };

    ws.onclose = () => {
        console.warn('WebSocket closed.');
        warmupStatus.textContent = 'Server disconnected...';
        dismissWarmup();
        setSystemState('idle', 'OFFLINE');
    };

    ws.onmessage = (event) => {
        const data = JSON.parse(event.data);

        // Route warmup messages first (highest priority, before other handlers)
        if (window._handleWarmupMsg && window._handleWarmupMsg(data)) return;

        // Route extended message types (approval, agent activity) to index.html handlers
        if (window._handleJarvisExtendedMsg && window._handleJarvisExtendedMsg(data)) {
            return; // handled
        }

        if (data.type === 'log') {
            const div = document.createElement('div');
            div.textContent = data.message;
            if (data.message.includes('[ERROR]')) div.className = 'log-error';
            else if (data.message.includes('\u2584') || data.message.includes('\u2588'))
                div.className = 'log-success qr-code';
            else div.className = 'log-success';

            if (terminalOutput) {
                terminalOutput.appendChild(div);
                terminalOutput.scrollTop = terminalOutput.scrollHeight;
            }
        }

        // ── COST PER TRANSACTION (ADR-0010 Phase 0) ──────────────────────────
        // One muted line per cloud call, in the terminal where the work is
        // happening. Deliberately low-contrast: this is a running disclosure, not
        // an event needing attention, and styling it like a warning would train
        // the operator to filter it out.
        //
        // An unpriced call says "not priced" and names why. It must never render
        // as 0.00 — a zero here understates every total built on it and is
        // indistinguishable from a genuinely free local call.
        if (data.type === 'cost') {
            const div = document.createElement('div');
            div.className = 'log-success';
            div.style.color = 'var(--text-muted, #9ca3af)';
            div.style.fontSize = '0.82em';

            const tokens =
                data.inputTokens === null || data.outputTokens === null
                    ? 'tokens not reported'
                    : `${data.inputTokens.toLocaleString()} in / ${data.outputTokens.toLocaleString()} out`;

            const parts = [
                `[COST] ${String(data.pillar || 'unknown').toUpperCase()} ${data.purpose || ''}`.trim(),
                `${data.provider}:${data.model}`,
                tokens,
                data.display,
            ];
            // The price-sheet date travels with the figure. A cost computed from a
            // stale sheet is still a claim about money, and the operator is
            // entitled to know which sheet produced it.
            if (data.measured && data.asOf) parts.push(`prices ${data.asOf}`);
            // A rate CAIRN retrieved from the web is not one the operator set. The
            // trailing "~" on the figure marks it inline; this spells it out, so
            // the distinction is legible rather than a symbol to decode.
            if (data.rateSource === 'discovered') parts.push('rate retrieved, unverified');
            if (!data.measured && data.reason) parts.push(data.reason);

            div.textContent = parts.join(' · ');

            if (terminalOutput) {
                terminalOutput.appendChild(div);
                terminalOutput.scrollTop = terminalOutput.scrollHeight;
            }
        }

        if (data.type === 'activity') {
            updateStatus(data.agent, data.activity);
            if (data.activity === 'IDLE') {
                // Re-enable input if idle
            }
        }

        // `data` IS the payload — `approval_required` messages from
        // src/api/approvals.js put requestId/toolName/etc. directly on the
        // broadcast object, not nested under a `.data` key. Passing `data.data`
        // handed `showApprovalModal` `undefined`, which threw on `data.requestId`
        // before the overlay could ever open — this fallback only runs when
        // `_handleJarvisExtendedMsg` (index.html) is unavailable, so a thrown
        // exception here was the entire approval prompt silently never appearing.
        if (data.type === 'approval_required') showApprovalModal(data);

        if (data.type === 'tool_started') {
            if (typeof appendLog !== 'undefined') appendLog(`[TOOL] Starting: ${data.toolName}`);
        }

        if (data.type === 'daemon_log') {
            const logsDiv = document.getElementById('daemon-logs');
            if (logsDiv) {
                if (logsDiv.innerHTML.includes('Waiting for background tasks...')) logsDiv.innerHTML = '';
                const div = document.createElement('div');
                div.style.color = data.isError ? '#ef4444' : '#a8f5c5';
                div.textContent = `[${data.name}] ${data.message}`;
                logsDiv.appendChild(div);
                logsDiv.scrollTop = logsDiv.scrollHeight;
            }
        }

        if (data.type === 'daemon_status_update') {
            refreshDaemons();
        }

        if (data.type === 'strix_status') {
            const statusEl = document.getElementById('strix-status-ui');
            const btnEl = document.getElementById('run-strix-btn');
            if (statusEl && btnEl) {
                if (data.status === 'running') {
                    statusEl.textContent = 'Audit running in background...';
                    statusEl.style.color = '#f59e0b';
                } else if (data.status === 'complete') {
                    btnEl.disabled = false;
                    if (data.error) {
                        statusEl.textContent = 'Audit finished: ' + data.error;
                        statusEl.style.color = '#f59e0b';
                    } else {
                        statusEl.textContent = 'Audit complete! Report saved to vault.';
                        statusEl.style.color = '#10b981';
                    }
                }
            }
        }

        if (data.type === 'ratchet_status') {
            const statusEl = document.getElementById('ratchet-status-ui');
            const btnEl = document.getElementById('run-ratchet-btn');
            if (statusEl && btnEl) {
                if (data.status === 'running') {
                    statusEl.textContent = 'Ratchet running (tuning hyper-parameters)...';
                    statusEl.style.color = '#f59e0b';
                } else if (data.status === 'complete') {
                    btnEl.disabled = false;
                    if (data.error) {
                        statusEl.textContent = 'Ratchet finished: ' + data.error;
                        statusEl.style.color = '#f59e0b';
                    } else {
                        statusEl.textContent = 'Ratchet complete! Proposal saved to vault.';
                        statusEl.style.color = '#10b981';
                    }
                }
            }
        }

        if (data.type === 'status') {
            const formattedMsg = formatPillarStatusText(data.message);
            const shortLabel = STAGE_LABELS[data.stage];

            // ── A LOADING MODEL DOES NOT CHANGE WHICH PILLAR IS WORKING ──
            //
            // `detectActivePillar` reads a pillar name out of the message, and a
            // load notice names a MODEL and a HOST. It would find nothing, fall
            // through to a stage that has no mapping, and clear the strip — so
            // the icons would go dark for the twenty seconds the operator most
            // wants to see which pillar they are waiting on.
            if (data.stage !== 'loading') {
                setActivePillar(
                    data.stage === 'done' ? null : detectActivePillar(data.stage, data.message),
                    data.stage,
                );
            }

            // The one status where the detail IS the message. Everything else
            // collapses to a stage word deliberately; this must not, because the
            // word alone is indistinguishable from a product that has hung.
            if (data.stage === 'loading') {
                const size = data.sizeGB ? ` (${Math.round(data.sizeGB)}GB)` : '';
                setSystemState(
                    'loading',
                    `LOADING ${data.model}${size}${data.host ? ` on ${data.host}` : ''}`,
                    formattedMsg,
                );
                // The same fact, in the pane the operator is looking at. The
                // strip above was the 2026-09-19 review's "impression of an
                // unhandled hang" -- correct, and one pane away from the eye.
                noteModelLoading(data);
                return;
            }
            if (data.stage === 'thinking') setSystemState('cloud', shortLabel, formattedMsg);
            else if (data.stage === 'routing') setSystemState('local', shortLabel, formattedMsg);
            else if (data.stage === 'planning') setSystemState('cloud', shortLabel, formattedMsg);
            else if (data.stage === 'autonomous') setSystemState('local', shortLabel, formattedMsg);
            else if (['executing', 'generating', 'synthesising'].includes(data.stage))
                setSystemState('local', shortLabel, formattedMsg);
            else if (data.stage === 'done') setSystemState('idle', 'IDLE');
        } else if (data.type === 'conv_updated') {
            // Live-update sidebar when a conversation title is set
            renderConvList();
        } else if (data.type === 'welcome_message') {
            const wizard = document.getElementById('cairn-onboarding-wizard');
            const isWizardVisible = wizard && wizard.style.display !== 'none' && wizard.style.display !== '';

            if (isWizardVisible) {
                console.log('[ONBOARDING] Onboarding setup wizard active. Deferring welcome greeting...');
                pendingWelcomeData = data;
            } else {
                processWelcomeMessage(data);
            }
        } else if (data.type === 'stream_token') {
            handleStreamToken(data.token);
        } else if (data.type === 'stream_done') {
            handleStreamDone();
        }
    };

    // ── STREAMING UI & TTS HANDLERS ──
    let activeStreamMessageEl = null;
    let streamFullText = '';
    let streamSentenceBuffer = '';

    function handleStreamToken(token) {
        removeThinkingIndicator();

        // ── THE FIRST TOKEN IS THE END OF LOADING ───────────────────────
        //
        // A load emits no status of its own when it finishes — the next status
        // for this turn was 'done', 60 seconds later. So LOADING sat on screen
        // for the whole generation, which is a different lie from the one it
        // replaced: the operator is told the model is still loading while it is
        // answering them.
        //
        // The first token is the only signal that the wait is over, and it is an
        // exact one.
        if (currentState === 'loading') setSystemState('local', STAGE_LABELS.generating);

        // 1. Update UI
        streamFullText += token;
        if (!activeStreamMessageEl) {
            stopCurrentTTS(); // stop any old TTS when new message starts
            activeStreamMessageEl = document.createElement('div');
            activeStreamMessageEl.className = 'message agent-msg';
            chatHistory.appendChild(activeStreamMessageEl);
        }

        // Basic markdown formatting for streaming view
        const safeText = streamFullText.replace(
            /[&<>'"]/g,
            (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c],
        );
        const formattedText = safeText.replace(/\\n/g, '<br>');
        activeStreamMessageEl.innerHTML = `<div style="font-size: var(--text-sm); color: var(--text-muted); margin-bottom: 0.4rem;">${agentName}</div><div class="message-text">${formattedText}<span class="streaming-cursor"></span></div>`;
        chatHistory.scrollTop = chatHistory.scrollHeight;

        // 2. Queue TTS sentences dynamically
        streamSentenceBuffer += token;
        const sentenceBoundaryRegex = /([.?!])\s|\n/g;
        let match;
        let lastMatchIndex = -1;
        while ((match = sentenceBoundaryRegex.exec(streamSentenceBuffer)) !== null) {
            lastMatchIndex = match.index + match[0].length;
        }

        if (lastMatchIndex > 0) {
            const completeSentence = streamSentenceBuffer.substring(0, lastMatchIndex);
            streamSentenceBuffer = streamSentenceBuffer.substring(lastMatchIndex);
            enqueueVoiceChunk(completeSentence);
        }
    }

    function handleStreamDone() {
        if (streamSentenceBuffer.trim()) {
            enqueueVoiceChunk(streamSentenceBuffer);
        }
        streamSentenceBuffer = '';
        streamFullText = '';
        // Note: activeStreamMessageEl is removed when the final fetch completes so metadata can be attached.
    }

    if (document.getElementById('clear-logs-btn')) {
        document.getElementById('clear-logs-btn').addEventListener('click', () => {
            const out = document.getElementById('terminal-output');
            if (out) out.innerHTML = '';
        });
    }

    // ── POLLING: STATS, MODELS, SCRIPTS ──
    async function fetchStats() {
        try {
            const res = await fetch('/api/stats');
            const stats = await res.json();

            const cpuEl = document.getElementById('cpu-val');
            const memEl = document.getElementById('mem-val');
            const diskEl = document.getElementById('disk-val');
            const gpuEl = document.getElementById('gpu-val');
            const vramEl = document.getElementById('vram-val');

            if (cpuEl) cpuEl.innerText = stats && stats.cpu !== undefined ? stats.cpu : 0;
            if (memEl) memEl.innerText = stats && stats.memory !== undefined ? stats.memory : 0;
            if (diskEl) diskEl.innerText = stats && stats.disk !== undefined ? stats.disk : 0;
            if (gpuEl) gpuEl.innerText = stats && stats.gpu !== undefined ? stats.gpu : 0;
            if (vramEl) vramEl.innerText = stats && stats.vram !== undefined ? stats.vram : 0;

            if (stats.metrics) {
                if (document.getElementById('public-session-tokens-val')) {
                    document.getElementById('public-session-tokens-val').innerText =
                        stats.metrics.sessionTokensPublic || 0;
                    document.getElementById('public-historic-tokens-val').innerText =
                        stats.metrics.historicTokensPublic || 0;
                    document.getElementById('local-session-tokens-val').innerText =
                        stats.metrics.sessionTokensLocal || 0;
                    document.getElementById('local-historic-tokens-val').innerText =
                        stats.metrics.historicTokensLocal || 0;
                }

                // Update sidebar live tokens (we'll show session tokens here as it's the live session)
                if (document.getElementById('nav-cloud-tokens')) {
                    document.getElementById('nav-cloud-tokens').innerText =
                        stats.metrics.sessionTokensPublic || 0;
                    document.getElementById('nav-local-tokens').innerText =
                        stats.metrics.sessionTokensLocal || 0;
                    document.getElementById('nav-cloud-hist-tokens').innerText =
                        stats.metrics.historicTokensPublic || 0;
                    document.getElementById('nav-local-hist-tokens').innerText =
                        stats.metrics.historicTokensLocal || 0;
                }
            }
        } catch (e) {
            console.error('Stats error:', e);
        }
    }

    /**
     * The context window this model actually gets, and what decided it.
     *
     * ── THE NUMBER WAS RIGHT AND NOWHERE ─────────────────────────────────────
     * `numCtx` and `contextBasis` have been correct in MODEL_REGISTRY since the
     * probe was fixed, and `/api/warmth` has been serving them the whole time
     * inside `info` — the card simply never rendered them. An operator working
     * through the test plan was asked to read a figure that does not appear
     * anywhere in the product.
     *
     * The basis is shown, not just the number. `4096` from a real 4096-token
     * model and `4096` because the probe failed are different facts, and telling
     * them apart is the entire reason the basis is carried.
     */
    function describeContextWindow(info) {
        if (!info) return '';
        // Kokoro and anything else without a window says nothing rather than
        // "not established", which would read as a fault on a TTS engine.
        if (info.numCtx == null && !info.contextBasis) return '';

        if (info.contextBasis === 'not_probed' || info.numCtx == null) {
            return '<span style="opacity:0.7">Context: probing…</span>';
        }

        // Browser locale, deliberately — this is client-side and takes the
        // viewer's own formatting rather than a hardcoded one.
        const n = Number(info.numCtx).toLocaleString();
        const max = info.architectureMaxCtx ? Number(info.architectureMaxCtx).toLocaleString() : null;

        switch (info.contextBasis) {
            case 'unknown':
                return `<span style="color:#f59e0b">Context: ${n} (default — not established)</span>`;
            case 'capped_by_memory':
                return `<span style="color:#f59e0b">Context: ${n}${max ? ` (memory-limited; model supports ${max})` : ' (memory-limited)'}</span>`;
            case 'capped_by_modelfile':
                return `<span>Context: ${n} (set by the packaged model)</span>`;
            case 'observed_demand':
                // A raised window has to READ as raised. Rendering it through the
                // default branch would show a bare number the operator cannot
                // reconcile with the memory figure they were shown yesterday, and
                // an unexplained change is the thing the basis exists to prevent.
                return `<span style="color:#10b981" title="${info.contextReason ? String(info.contextReason).replace(/"/g, '&quot;') : ''}">Context: ${n} (raised to fit prompts this model has actually been sent)</span>`;
            default:
                return `<span>Context: ${n} tokens</span>`;
        }
    }

    /**
     * How a model sits in this machine's memory, in the same three words the
     * model library uses for the same three states.
     *
     * Deliberately not "OK / warning / error". The states are not degrees of a
     * fault: a model that spills is working correctly and slowly, and an
     * unestablished size is not a problem with the model at all.
     */
    const PLACEMENT_WORDS = {
        gpu: { cls: 'gpu' },
        spill_to_system_ram: { cls: 'spill' },
        too_large: { cls: 'too_large' },
        unknown: { cls: 'unknown' },
    };

    /**
     * Which memory pool this machine's fit figures were judged against.
     *
     * ── WHY THE LABEL IS NOT A CONSTANT (HANDOVER §144.4) ──────────────────
     * The classifier in src/fleet/modelLibrary.js returns `gpu` to mean "fits
     * where it will run fast", and it is careful about it: with no graphics
     * memory measured it judges against system memory rather than inventing a
     * spill. This file then printed `gpu` as the constant "Runs in graphics
     * memory". On a discrete card that is true. On every CPU-only machine -- the
     * machine most new downloaders have -- it was false on every model card and
     * in the filter note, directly beneath a figure reading "Graphics memory:
     * not established". Found by the 2.10.7 wizard walk. A correct three-state
     * result, flattened into a two-state sentence at the surface.
     *
     * `vramGB: null` must not become 0. `Number(null)` is 0, which is the exact
     * coercion modelLibrary.js's graphicsMemoryGB() exists to prevent: it turns
     * "there is no graphics-memory figure" into "a card with zero gigabytes".
     */
    function memoryPool(host) {
        if (host && host.isUnifiedMemory === true) return 'unified';
        const v = host ? host.vramGB : null;
        if (v === null || v === undefined || v === '') return 'none';
        return Number.isFinite(Number(v)) && Number(v) > 0 ? 'discrete' : 'none';
    }

    /** A placement in the words that are true for THIS machine's pool. */
    function placementLabel(placement, pool) {
        if (placement === 'gpu') {
            if (pool === 'discrete') return 'Runs in graphics memory';
            if (pool === 'unified') return 'Fits in unified memory';
            return 'Fits in system memory';
        }
        if (placement === 'spill_to_system_ram') return 'Spills to system memory';
        if (placement === 'too_large') return 'Larger than this machine';
        if (placement === 'unknown') return 'Fit not established';
        return null;
    }

    /**
     * The note beside the fit filter. The filter is omitted where no pool was
     * measured, so 'none' is not normally reached -- but a function that returned
     * a false sentence when called outside its precondition would be the defect
     * this replaces, waiting for a caller. It is true for every input instead.
     *
     * "Every installed model ..." used to be printed whenever nothing would be
     * HIDDEN -- which counted models whose size was never established as though
     * they had been measured and fitted. The filter deliberately does not hide
     * those, so they are evidence of nothing either way, and the note says so.
     */
    function fitFilterNote(wouldHide, unestablished, localCount, pool) {
        // Every count here is of models ON THIS MACHINE. A model held on another
        // host is never hidden by the filter, so counting it -- as the note did,
        // from the capacity payload, which does not know where a model runs --
        // put "5 would be hidden" above a filter that then hid 2.
        if (localCount === 0) {
            return 'No installed model runs on this machine, so the filter has nothing to hide.';
        }
        if (wouldHide > 0) {
            return `${wouldHide} model${wouldHide === 1 ? '' : 's'} on this machine would be hidden.`;
        }
        if (unestablished > 0) {
            return (
                `None would be hidden. The size of ${unestablished} could not be established, ` +
                `so ${unestablished === 1 ? 'it is' : 'they are'} shown either way.`
            );
        }
        if (pool === 'discrete') return 'Every model on this machine runs in graphics memory.';
        if (pool === 'unified') return 'Every model on this machine fits in unified memory.';
        return 'Every model on this machine fits in system memory.';
    }

    /** Capacity for this host, and where every installed model sits in it. */
    let hostCapacity = null;
    /**
     * The fit filter, off by default and reset on every load.
     *
     * §16 settled this shape on the model library: guidance belongs in what the
     * interface says, not in which controls it withholds. A filter that defaulted
     * to on would hide an operator's own installed models from the tab that lists
     * them, and — worse — hide them from the operator most likely to be looking
     * for exactly that, the one whose pillar is quietly running something else.
     */
    let fitFilterOn = false;

    async function loadHostCapacity() {
        const card = document.getElementById('host-capacity-card');
        if (!card) return null;
        try {
            const res = await fetch('/api/fleet/host-capacity');
            const d = await res.json();
            if (!d.ok) {
                // A named failure, not a blank card. §17: an unreadable card is a
                // red chip, never an empty one.
                card.style.display = 'block';
                card.innerHTML = `<div class="host-capacity-envelope" style="color:#f87171;">This machine's capacity could not be read: ${escapeHtml(d.reason || 'no reason was given')}. The models below are still listed; only the sizing is missing.</div>`;
                return null;
            }
            hostCapacity = d;
            renderHostCapacity(d);
            return d;
        } catch (e) {
            card.style.display = 'block';
            card.innerHTML = `<div class="host-capacity-envelope" style="color:#f87171;">This machine's capacity could not be read: ${escapeHtml(e.message)}.</div>`;
            return null;
        }
    }

    function renderHostCapacity(d) {
        const card = document.getElementById('host-capacity-card');
        if (!card) return;
        const host = d.host || {};
        const env = d.envelope || {};

        // Every figure that was not established says so in words rather than
        // printing a zero or a dash. `hostMeasured` decides the badge, and the
        // tier is omitted entirely when unprobed — the fallback profile's 'C' is
        // a consequence of its own invented 8 GB.
        const fig = (label, value, unknownText) =>
            `<div class="host-capacity-figure">
                <span class="ui-label">${label}</span>
                <span class="ui-value${value == null ? ' unknown' : ''}">${value == null ? unknownText : escapeHtml(String(value))}</span>
            </div>`;

        const basisBadge = host.hostMeasured
            ? '<span class="host-capacity-basis measured">measured on this machine</span>'
            : '<span class="host-capacity-basis assumed">assumed, not probed</span>';

        const envelopeLine = env.comfortable
            ? `Sized for models of about <strong>${escapeHtml(env.comfortable)}</strong> at Ollama's default quantisation.` +
              (env.spillAddsHeadroom && env.limit
                  ? ` Up to <strong>${escapeHtml(env.limit)}</strong> will load by spilling into system memory, and will run several times slower.`
                  : '') +
              ' These are bands rather than exact figures: the weights-per-parameter figure is an estimate and the context window has not been chosen yet.'
            : 'The model size this machine suits could not be established, so none is stated.';

        const installedCount = (d.installed || []).length;
        const pool = memoryPool(host);

        // ── THE FILTER ONLY EXISTS WHERE THERE IS A POOL TO FILTER BY ───────
        // With no graphics memory measured, the classifier judged every model
        // against system memory, so nothing can be sorted into "runs in graphics
        // memory" and the control has nothing true to offer. It is omitted rather
        // than relabelled, and switched off so a previous choice cannot hide
        // models behind a control that is no longer on screen.
        const filterAvailable = pool !== 'none' && installedCount > 0;
        if (!filterAvailable) fitFilterOn = false;

        const fitsPhrase = pool === 'unified' ? 'fit in unified memory' : 'run in graphics memory';
        // The note is left EMPTY here and written by fetchModels(), which always
        // runs after this. Only that loop knows which models run on this machine,
        // so only it can count what the filter will actually hide.

        card.style.display = 'block';
        card.innerHTML = `
            <div class="host-capacity-figures">
                ${fig('CPU', host.cpuBrand, 'not established')}
                ${fig('System memory', host.ramGB ? `${host.ramGB} GB` : null, 'not established')}
                ${fig('Graphics memory', host.vramGB ? `${host.vramGB} GB` : null, host.isUnifiedMemory ? 'unified with system memory' : 'not established')}
                ${fig('Tier', host.tier, 'not established')}
            </div>
            <div class="host-capacity-envelope">${envelopeLine} ${basisBadge}</div>
            ${host.hostNote ? `<div class="host-capacity-envelope" style="color:#fbbf24; margin-top:0.5rem;">${escapeHtml(host.hostNote)}</div>` : ''}
            ${
                filterAvailable
                    ? `<div class="host-capacity-controls">
                <label style="display:flex; align-items:center; gap:0.45rem; cursor:pointer;">
                    <input type="checkbox" id="fleet-fit-filter" ${fitFilterOn ? 'checked' : ''} />
                    Show only models that ${fitsPhrase}
                </label>
                <span class="host-capacity-hidden-note" id="fleet-fit-filter-note"></span>
            </div>`
                    : ''
            }`;

        document.getElementById('fleet-fit-filter')?.addEventListener('change', (ev) => {
            fitFilterOn = Boolean(ev.target.checked);
            fetchModels();
        });
    }

    async function fetchModels() {
        try {
            const res = await fetch('/api/warmth');
            const data = await res.json();
            const grid = document.getElementById('models-grid');
            grid.innerHTML = '';

            // Read once per render from the capacity payload, so the card at the
            // top of this tab and the cards below it cannot disagree about
            // whether a model fits — they are the same server-side assessment.
            const fitByModel = new Map((hostCapacity?.installed || []).map((m) => [m.model, m]));
            const pool = memoryPool(hostCapacity?.host);

            // Counted apart because they are different facts. A model that
            // spills runs, slowly. One that is larger than the machine may not
            // run at all, and the note used to tell the operator it would.
            let hiddenSpill = 0;
            let hiddenTooLarge = 0;

            // What the note above the filter reports, counted in the loop that
            // decides what the filter hides and with the SAME predicate, so the
            // two cannot disagree. Counted whether or not the filter is on: the
            // note says what switching it on WOULD do.
            let wouldHide = 0;
            let localUnestablished = 0;
            let localCount = 0;
            for (const [modelId, details] of Object.entries(data)) {
                const warmthClass = details.warm ? 'warm' : 'cold';
                const fit = fitByModel.get(modelId);
                // ── THIS MACHINE'S MEMORY WORDS, FOR THIS MACHINE'S MODELS ──
                //
                // `hostCapacity.installed` sizes every model against this
                // desktop, so an accelerator's 81GB model was labelled "Larger
                // than this machine" and a 24GB one "Spills to system memory" —
                // on a host with neither problem, in a panel headed "Local Model
                // Fleet". Three false statements about a working arrangement.
                //
                // A model that runs elsewhere gets the one fact this machine can
                // actually establish about it: which host holds it.
                const runsHere = details.host ? details.host.isLocal : true;
                const cls = runsHere ? PLACEMENT_WORDS[fit?.placement]?.cls : null;
                const label = runsHere && fit ? placementLabel(fit.placement, pool) : null;
                const words = cls && label ? { cls, label } : null;

                // The filter hides only what is KNOWN not to fit. A model whose
                // size could not be established is not hidden: refusing to show
                // something on an absent measurement is the same over-claim as
                // recommending it on one.
                const hideable = Boolean(
                    runsHere && fit && fit.placement !== 'gpu' && fit.placement !== 'unknown',
                );
                if (runsHere && fit) {
                    localCount++;
                    if (hideable) wouldHide++;
                    else if (fit.placement === 'unknown') localUnestablished++;
                }
                if (fitFilterOn && hideable) {
                    if (fit.placement === 'too_large') hiddenTooLarge++;
                    else hiddenSpill++;
                    continue;
                }

                const html = `
                    <div class="model-fleet-card ${warmthClass}">
                        <div class="model-fleet-header">
                            <span class="model-warmth-badge ${warmthClass}">${details.warm ? 'WARM' : 'COLD'}</span>
                        </div>
                        <div class="model-fleet-name">${modelId}</div>
                        <div class="model-fleet-role">${details.info?.role || 'Unknown'}</div>
                        <div class="model-fleet-meta">
                            <span>Last used: ${details.lastUsed ? new Date(details.lastUsed).toLocaleTimeString() : 'Never'}</span>
                            ${describeContextWindow(details.info)}
                        </div>
                        ${
                            !runsHere
                                ? `<div class="model-fleet-fit remote" title="This machine cannot measure another host's memory, so no fit is claimed for it.">Runs on ${escapeHtml(details.host.label)}</div>`
                                : words
                                  ? `<div class="model-fleet-fit ${words.cls}" title="${escapeHtml(fit.fitReason || '')}">${words.label}${fit.sizeLabel ? ` · ${escapeHtml(fit.sizeLabel)}` : ''}</div>`
                                  : ''
                        }
                    </div>
                `;
                grid.innerHTML += html;
            }

            // A filter result states itself. An empty grid with a tick box above
            // it is indistinguishable from a fleet that failed to load.
            const noteEl = document.getElementById('fleet-fit-filter-note');
            if (noteEl) noteEl.textContent = fitFilterNote(wouldHide, localUnestablished, localCount, pool);

            const hidden = hiddenSpill + hiddenTooLarge;
            if (fitFilterOn && hidden > 0) {
                const parts = [];
                if (hiddenSpill > 0) {
                    parts.push(
                        `${hiddenSpill} ${hiddenSpill === 1 ? 'runs' : 'run'} on this machine using system memory, and ${hiddenSpill === 1 ? 'is' : 'are'} slower for it.`,
                    );
                }
                if (hiddenTooLarge > 0) {
                    parts.push(
                        `${hiddenTooLarge} ${hiddenTooLarge === 1 ? 'is' : 'are'} larger than this machine, and may not run here at all.`,
                    );
                }
                grid.innerHTML += `<div class="model-fleet-card" style="border-style:dashed;">
                    <div class="model-fleet-role">${hidden} model${hidden === 1 ? '' : 's'} hidden by the filter above. ${parts.join(' ')}</div>
                </div>`;
            }
        } catch (e) {
            console.error('Models error:', e);
        }
    }

    /**
     * Vault script names and descriptions are model-authored and reach this
     * function unfiltered, so they are escaped rather than interpolated raw.
     * The description especially: `save_script` stores the operator's request
     * verbatim, which routinely contains quotes and angle brackets.
     */
    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async function fetchScripts() {
        const grid = document.getElementById('vault-grid');
        if (!grid) return;
        try {
            const res = await fetch('/api/scripts');
            const data = await res.json();

            if (!data.scripts || data.scripts.length === 0) {
                grid.innerHTML = '<div class="vault-card-empty">No scripts found in Automation Vault.</div>';
                return;
            }

            // Built once and assigned once. `grid.innerHTML +=` in a loop reparses
            // and rebuilds the whole grid on every iteration, so the last card was
            // laid out N times.
            grid.innerHTML = data.scripts
                .map((script) => {
                    const name = escapeHtml(script.name);
                    const description = escapeHtml(script.description || 'Automation script');
                    // title carries the untruncated text, because the description
                    // is line-clamped in CSS rather than cut server-side.
                    return `
                    <article class="vault-card">
                        <h3 class="vault-card-name" title="${name}">${name}</h3>
                        <p class="vault-card-desc" title="${description}">${description}</p>
                        <div class="vault-card-actions">
                            <button class="action-btn action-btn-danger vault-delete-btn" data-script="${name}">Delete</button>
                        </div>
                    </article>`;
                })
                .join('');
        } catch (e) {
            console.error('Scripts error:', e);
            grid.innerHTML =
                '<div class="vault-card-empty">The Automation Vault could not be read. This is a failure to load the list, not a statement that the vault is empty.</div>';
        }
    }

    // Delegated, so the handler survives fetchScripts() replacing the grid every
    // ten seconds. The name travels in a data attribute rather than inside an
    // inline onclick string: a filename containing an apostrophe used to break the
    // generated JavaScript and leave a button that silently did nothing.
    document.getElementById('vault-grid')?.addEventListener('click', (event) => {
        const btn = event.target.closest('.vault-delete-btn');
        if (btn) window.deleteScript(btn.dataset.script);
    });

    window.deleteScript = async (name) => {
        if (!name) return;
        if (
            !confirm(
                `Delete ${name}?\n\nAny background daemon or scheduled task registered against this script will be stopped and removed as well.`,
            )
        )
            return;
        try {
            const res = await fetch('/api/scripts/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name }),
            });
            // A 500 used to be swallowed: fetch only rejects on a network fault, so
            // a failed delete refreshed the list, the script was still there, and
            // the operator was left to conclude the button did not work.
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                alert(`${name} was not deleted: ${body.error || `the server returned ${res.status}`}`);
            }
            fetchScripts();
        } catch (e) {
            console.error('Failed to delete script:', e);
            alert(`${name} was not deleted: ${e.message}`);
        }
    };

    setInterval(fetchStats, 2000);
    setInterval(fetchModels, 5000);
    setInterval(fetchScripts, 10000);

    // Initial fetches
    initConversation();
    fetchStats();
    // Once, not on the 5s model interval: the hardware probe behind it caches
    // per process, and re-asking every five seconds would be a request whose
    // answer cannot change without a reboot.
    loadHostCapacity().then(fetchModels, fetchModels);
    fetchScripts();

    // ── GITHUB PAT SETTINGS ──────────────────────────────────────────────────────
    async function loadMcpSecretStatuses() {
        try {
            const res = await fetch('/api/settings/mcp-secret-status');
            const statuses = await res.json();
            const badge = document.getElementById('github-pat-status-badge');
            if (!badge) return;
            const githubStatus = statuses?.github?.GITHUB_PERSONAL_ACCESS_TOKEN;
            if (githubStatus?.is_set) {
                badge.textContent = 'SET OK';
                badge.style.borderColor = 'rgba(16,185,129,0.4)';
                badge.style.background = 'rgba(16,185,129,0.1)';
                badge.style.color = '#10b981';
            } else {
                badge.textContent = 'NOT SET';
                badge.style.borderColor = 'rgba(239,68,68,0.4)';
                badge.style.background = 'rgba(239,68,68,0.1)';
                badge.style.color = '#ef4444';
            }
        } catch (e) {
            console.warn('Could not load MCP secret statuses:', e);
        }
    }
    loadMcpSecretStatuses();

    // Eye toggle — show/hide PAT
    const showPatBtn = document.getElementById('show-github-pat-btn');
    const patInput = document.getElementById('github-pat-input');
    if (showPatBtn && patInput) {
        showPatBtn.addEventListener('click', () => {
            const isHidden = patInput.type === 'password';
            patInput.type = isHidden ? 'text' : 'password';
            showPatBtn.innerHTML = isHidden
                ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="16" height="16" fill="currentColor"><path d="M30.94 15.66A16.69 16.69 0 0 0 16 5 16.69 16.69 0 0 0 1.06 15.66a1 1 0 0 0 0 .68A16.69 16.69 0 0 0 16 27a16.69 16.69 0 0 0 14.94-10.66 1 1 0 0 0 0-.68zM16 25c-5.92 0-11.39-3.6-13.88-9C4.61 10.6 10.08 7 16 7s11.39 3.6 13.88 9C27.39 21.4 21.92 25 16 25zm0-15a6 6 0 1 0 6 6 6 6 0 0 0-6-6zm0 10a4 4 0 1 1 4-4 4 4 0 0 1-4 4z"/></svg>'
                : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="16" height="16" fill="currentColor"><path d="M5.65 5.65 4.22 7.07 8.29 11.14A16.68 16.68 0 0 0 1.06 15.66a1 1 0 0 0 0 .68A16.69 16.69 0 0 0 16 27a16.55 16.55 0 0 0 8.56-2.37l4.79 4.79 1.41-1.41zM16 25A14.73 14.73 0 0 1 3.09 16a14.62 14.62 0 0 1 6.08-7.21l2.9 2.9a6 6 0 0 0 8.24 8.24L22.55 22A14.59 14.59 0 0 1 16 25zm-3.64-10.22 4.86 4.86A4 4 0 0 1 12.36 14.78zM30.94 15.66A16.69 16.69 0 0 0 16 5a16.54 16.54 0 0 0-5.35.9l1.52 1.52A14.55 14.55 0 0 1 16 7a14.73 14.73 0 0 1 12.91 9A14.7 14.7 0 0 1 25 20.57l1.42 1.43A16.66 16.66 0 0 0 30.94 16.34a1 1 0 0 0 0-.68zM19.58 13a4 4 0 0 0-4.6-3.08L16.82 11.5a1.93 1.93 0 0 1 .18 0 2 2 0 0 1 2 2 1.93 1.93 0 0 1 0 .18L20.4 15.1A4 4 0 0 0 19.58 13z"/></svg>';
        });
    }

    // Save Token
    const savePatBtn = document.getElementById('save-github-pat-btn');
    const patStatus = document.getElementById('github-pat-save-status');
    if (savePatBtn && patInput && patStatus) {
        savePatBtn.addEventListener('click', async () => {
            const value = patInput.value.trim();
            if (!value) {
                patStatus.style.color = '#ef4444';
                patStatus.textContent = 'Token cannot be empty.';
                return;
            }
            savePatBtn.disabled = true;
            savePatBtn.textContent = 'Saving...';
            patStatus.textContent = '';
            try {
                const res = await fetch('/api/settings/mcp-secret', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        serverName: 'github',
                        envKey: 'GITHUB_PERSONAL_ACCESS_TOKEN',
                        value,
                    }),
                });
                const data = await res.json();
                if (res.ok && data.success) {
                    patStatus.style.color = '#10b981';
                    patStatus.textContent = 'OK Token saved and GitHub MCP server hot-reloaded.';
                    patInput.value = '';
                    patInput.type = 'password';
                    if (showPatBtn)
                        showPatBtn.innerHTML =
                            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="16" height="16" fill="currentColor"><path d="M30.94 15.66A16.69 16.69 0 0 0 16 5 16.69 16.69 0 0 0 1.06 15.66a1 1 0 0 0 0 .68A16.69 16.69 0 0 0 16 27a16.69 16.69 0 0 0 14.94-10.66 1 1 0 0 0 0-.68zM16 25c-5.92 0-11.39-3.6-13.88-9C4.61 10.6 10.08 7 16 7s11.39 3.6 13.88 9C27.39 21.4 21.92 25 16 25zm0-15a6 6 0 1 0 6 6 6 6 0 0 0-6-6zm0 10a4 4 0 1 1 4-4 4 4 0 0 1-4 4z"/></svg>';
                    loadMcpSecretStatuses(); // refresh badge
                } else {
                    patStatus.style.color = '#ef4444';
                    patStatus.textContent = `Error: ${data.error || 'Unknown error'}`;
                }
            } catch (e) {
                patStatus.style.color = '#ef4444';
                patStatus.textContent = `Network error: ${e.message}`;
            } finally {
                savePatBtn.disabled = false;
                savePatBtn.textContent = 'Save Token';
            }
        });
    }

    async function refreshDaemons() {
        try {
            const res = await fetch('/api/daemons');
            if (!res.ok) return;
            const daemons = await res.json();

            const badge = document.getElementById('daemon-count-badge');
            if (badge) {
                badge.textContent = daemons.length;
                badge.style.display = daemons.length > 0 ? 'inline-block' : 'none';
            }

            const list = document.getElementById('daemons-list');
            if (!list) return;
            list.innerHTML = '';

            if (daemons.length === 0) {
                list.innerHTML =
                    '<div style="color: var(--text-muted); font-style: italic;">No background tasks currently running.</div>';
                return;
            }

            daemons.forEach((d) => {
                const card = document.createElement('div');
                card.className = 'setting-card';
                card.style.display = 'flex';
                card.style.justifyContent = 'space-between';
                card.style.alignItems = 'center';
                card.style.padding = '0.8rem 1rem';

                const upTime = Math.floor((Date.now() - d.startTime) / 1000);

                card.innerHTML = `
                    <div>
                        <div style="font-weight: var(--weight-semibold); color: #fff;">${d.name}</div>
                        <div style="font-size: var(--text-sm); color: var(--text-muted); margin-top: 0.2rem;">
 PID: ${d.pid} | Uptime: ${upTime}s
                        </div>
                    </div>
                    <button class="action-btn" style="background: rgba(239, 68, 68, 0.2); color: #ef4444; border-color: rgba(239, 68, 68, 0.3);" onclick="window.killDaemon('${d.id}')">Kill Task</button>
                `;
                list.appendChild(card);
            });
        } catch (e) {
            console.error('Failed to fetch daemons', e);
        }
    }

    window.killDaemon = async (id) => {
        try {
            await fetch('/api/daemons/kill', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id }),
            });
            refreshDaemons();
        } catch (e) {
            console.error('Failed to kill daemon', e);
        }
    };

    const refreshBtn = document.getElementById('refresh-daemons-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', refreshDaemons);

    // ── TTS SETTINGS TEST ────────────────────────────────────────────────────────
    window._testTTS = async function () {
        const input = document.getElementById('tts-test-input');
        const status = document.getElementById('tts-status');
        const testTtsBtn = document.getElementById('test-tts-btn');
        if (!input || !input.value.trim()) return;

        const originalText = testTtsBtn ? testTtsBtn.textContent : 'Test Voice Output';
        if (testTtsBtn) {
            testTtsBtn.disabled = true;
            testTtsBtn.textContent = 'Generating Speech...';
        }
        if (status) {
            status.textContent = 'Generating speech with Kokoro TTS...';
            status.style.color = '#38bdf8';
        }

        try {
            await playVoice(input.value.trim());
            if (status) {
                status.textContent = 'Playback complete OK';
                status.style.color = '#10b981';
            }
        } catch (e) {
            if (status) {
                status.textContent = 'Error: ' + e.message;
                status.style.color = '#ef4444';
            }
        } finally {
            if (testTtsBtn) {
                testTtsBtn.disabled = false;
                testTtsBtn.textContent = originalText;
            }
        }
    };

    const testTtsBtn = document.getElementById('test-tts-btn');
    if (testTtsBtn) {
        testTtsBtn.addEventListener('click', window._testTTS);
    }

    // ── STRIX AUDIT TEST ────────────────────────────────────────────────────────
    window._runStrix = async function () {
        const status = document.getElementById('strix-status-ui');
        const runStrixBtn = document.getElementById('run-strix-btn');
        if (runStrixBtn) runStrixBtn.disabled = true;
        if (status) {
            status.textContent = 'Starting background security audit...';
            status.style.color = '#10b981';
        }

        try {
            const res = await fetch('/api/strix/run', { method: 'POST' });
            const data = await res.json();
            if (data.success) {
                if (status) status.textContent = 'Strix audit running in background...';
            } else {
                if (status) status.textContent = 'Failed to start audit: ' + (data.error || 'Unknown error');
                if (runStrixBtn) runStrixBtn.disabled = false;
            }
        } catch (e) {
            if (status) {
                status.textContent = 'Error: ' + e.message;
                status.style.color = '#ef4444';
            }
            if (runStrixBtn) runStrixBtn.disabled = false;
        }
    };

    const runStrixBtn = document.getElementById('run-strix-btn');
    if (runStrixBtn) {
        runStrixBtn.addEventListener('click', window._runStrix);
    }

    // ── RATCHET TEST ────────────────────────────────────────────────────────
    window._runRatchet = async function () {
        const status = document.getElementById('ratchet-status-ui');
        const runRatchetBtn = document.getElementById('run-ratchet-btn');
        if (runRatchetBtn) runRatchetBtn.disabled = true;
        if (status) {
            status.textContent = 'Starting background tuning...';
            status.style.color = '#10b981';
        }

        try {
            const res = await fetch('/api/ratchet/run', { method: 'POST' });
            const data = await res.json();
            if (data.success) {
                if (status) status.textContent = 'Autoresearch Ratchet running in background...';
            } else {
                if (status)
                    status.textContent = 'Failed to start ratchet: ' + (data.error || 'Unknown error');
                if (runRatchetBtn) runRatchetBtn.disabled = false;
            }
        } catch (e) {
            if (status) {
                status.textContent = 'Error: ' + e.message;
                status.style.color = '#ef4444';
            }
            if (runRatchetBtn) runRatchetBtn.disabled = false;
        }
    };

    const runRatchetBtn = document.getElementById('run-ratchet-btn');
    if (runRatchetBtn) {
        runRatchetBtn.addEventListener('click', window._runRatchet);
    }

    // WebSocket handler for Strix status updates
    const oldStrixWsHandler = window._handleWarmupMsg;
    window._handleWarmupMsg = function (data) {
        if (oldStrixWsHandler) oldStrixWsHandler(data);
        if (data.type === 'strix_status') {
            const statusEl = document.getElementById('strix-status-ui');
            const btnEl = document.getElementById('run-strix-btn');
            if (statusEl && btnEl) {
                if (data.status === 'running') {
                    statusEl.textContent = 'Audit running (this may take up to 5 minutes)...';
                    statusEl.style.color = '#f59e0b';
                } else if (data.status === 'complete') {
                    btnEl.disabled = false;
                    if (data.error) {
                        statusEl.textContent = 'Audit failed: ' + data.error;
                        statusEl.style.color = '#ef4444';
                    } else {
                        statusEl.textContent = 'Audit complete! Report saved to vault/strix_audit_report.md';
                        statusEl.style.color = '#10b981';
                    }
                }
            }
        } else if (data.type === 'ratchet_status') {
            const statusEl = document.getElementById('ratchet-status-ui');
            const btnEl = document.getElementById('run-ratchet-btn');
            if (statusEl && btnEl) {
                if (data.status === 'running') {
                    statusEl.textContent = 'Ratchet running (tuning hyper-parameters)...';
                    statusEl.style.color = '#f59e0b';
                } else if (data.status === 'complete') {
                    btnEl.disabled = false;
                    if (data.error) {
                        statusEl.textContent = 'Ratchet failed: ' + data.error;
                        statusEl.style.color = '#ef4444';
                    } else {
                        statusEl.textContent =
                            'Ratchet complete! Proposal saved to vault/ratchet_proposal.json';
                        statusEl.style.color = '#10b981';
                    }
                }
            }
        }
    };

    // Initial load
    refreshDaemons();

    // ── AUDIT TRACE — FULL SURFACE ──
    //
    // There is no longer a button in the telemetry strip to hang this off, so the
    // opener is a named function on `window` and every entry point calls IT. The
    // previous arrangement had `/audit` and the Trust panel both doing
    // `document.getElementById('nav-audit-btn')?.click()` — synthesising a click
    // on a DOM node in the chrome to run behaviour neither of them owns. That is
    // fine right up until the node moves or is renamed, at which point the
    // optional chaining swallows it and the command silently does nothing: a
    // failure shaped exactly like success, which is §1.
    const auditOverlay = document.getElementById('audit-overlay');
    const auditClose = document.getElementById('audit-close-btn');
    const auditTimeline = document.getElementById('audit-timeline');
    const auditCount = document.getElementById('audit-count');

    window._openAuditTrace = async function openAuditTrace() {
        if (!auditOverlay || !auditTimeline) return false;
        auditOverlay.classList.add('active');
        if (auditCount) auditCount.textContent = '';
        auditTimeline.innerHTML =
            '<div style="color:var(--text-muted);text-align:center;margin-top:2rem;">Loading...</div>';

        if (!activeConvId) {
            auditTimeline.innerHTML =
                '<div style="color:var(--text-muted);text-align:center;margin-top:2rem;">No active session.</div>';
            return true;
        }

        try {
            const res = await fetch(`/api/audit/${activeConvId}`);
            const trace = await res.json();

            if (!trace || trace.length === 0) {
                auditTimeline.innerHTML =
                    '<div style="color:var(--text-muted);text-align:center;margin-top:2rem;">No audit logs for this session yet.</div>';
                return true;
            }

            if (auditCount) {
                auditCount.textContent = `${trace.length} ${trace.length === 1 ? 'entry' : 'entries'}`;
            }
            auditTimeline.innerHTML = '';
            const PILLAR_COLORS = {
                CAIRN: '#2563eb',
                PATH: '#7c3aed',
                BEACON: '#059669',
                COMPASS: '#db2777',
                ATLAS: '#d97706',
                FORGE: '#dc2626',
                SYSTEM: '#4b5563',
            };

            trace.forEach((entry) => {
                const el = document.createElement('div');
                el.className = `audit-entry cat-${entry.category || 'system'}`;
                el.style.borderLeft = `4px solid ${PILLAR_COLORS[entry.pillar] || '#4b5563'}`;
                el.style.padding = '0.75rem';
                el.style.background = 'rgba(255, 255, 255, 0.03)';
                el.style.borderRadius = '6px';

                const time = new Date(entry.timestamp).toLocaleTimeString();
                const pillarTag = entry.pillar || (entry.category ? entry.category.toUpperCase() : 'SYSTEM');
                const pillarColor = PILLAR_COLORS[pillarTag] || '#4b5563';

                let langBadge = '';
                if (entry.metadata && entry.metadata.language) {
                    const lName = String(entry.metadata.language).toUpperCase();
                    const lBg = lName.includes('POWER') ? '#2563eb' : '#d97706';
                    langBadge = `<span style="background:${lBg}; color:#fff; padding:0.1rem 0.4rem; border-radius:3px; font-weight: var(--weight-bold); font-size: var(--text-2xs); margin-left:0.4rem;">${lName}</span>`;
                }

                let metaStr = '';
                if (entry.metadata && Object.keys(entry.metadata).length > 0) {
                    try {
                        metaStr = JSON.stringify(entry.metadata, null, 2);
                    } catch {}
                }

                el.innerHTML = `
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.3rem;">
                        <div>
                            <span style="background: ${pillarColor}; color: #fff; padding: 0.15rem 0.45rem; border-radius: 4px; font-weight: var(--weight-bold); font-size: var(--text-2xs); text-transform: uppercase;"> ${pillarTag}</span>
                            ${langBadge}
                        </div>
                        <span style="font-size: var(--text-2xs); color: var(--text-muted);">${time} &nbsp;&bull;&nbsp; ${entry.category ? entry.category.toUpperCase() : 'SYSTEM'}</span>
                    </div>
                    <div class="audit-decision" style="font-weight: var(--weight-bold); font-size: var(--text-md); color: var(--text-main); margin-bottom: 0.25rem;">${entry.decision}</div>
                    <div class="audit-rationale" style="font-size: var(--text-xs); color: var(--text-muted); line-height: 1.35;"><strong style="color: #60a5fa;">Rationale / Reason:</strong> ${entry.rationale}</div>
                    ${metaStr ? `<pre style="font-size: var(--text-2xs); color:#a8f5c5; margin-top:0.4rem; background: rgba(0,0,0,0.4); padding: 0.5rem; border-radius: 4px; overflow-x:auto; max-height:180px;">${metaStr}</pre>` : ''}
                `;
                auditTimeline.appendChild(el);
            });

            // The scroller is the SURFACE now, not the timeline — the timeline is
            // an auto-height column inside it. Scrolling the old element would
            // move nothing, which is the sort of thing that looks like "the trace
            // opens at the top" rather than like a bug.
            const scroller = auditOverlay.querySelector('.audit-scroll');
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
            return true;
        } catch (e) {
            auditTimeline.innerHTML =
                '<div style="color:#ef4444;text-align:center;margin-top:2rem;">Error loading trace.</div>';
            return true;
        }
    };

    // ── TWO WAYS OUT, DELIBERATELY ───────────────────────────────────────────
    // This surface once trapped the user: the close handler was correct, but the
    // button it was bound to had no content and therefore no clickable area, and
    // there was no other exit. Killing the application was the only escape.
    //
    // Going full screen REMOVED one of the three exits — there is no backdrop to
    // click past any more — so the remaining two both have to be real. Escape is
    // bound at the document, independent of whether the button renders at all,
    // and the button now carries a text label as well as a glyph so it cannot
    // collapse to zero width again.
    if (auditOverlay) {
        const closeAudit = () => auditOverlay.classList.remove('active');

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && auditOverlay.classList.contains('active')) closeAudit();
        });

        if (auditClose) auditClose.addEventListener('click', closeAudit);
    }

    // ── IBM CARBON DESIGN SYSTEM ICON INITIALIZER ──
    function initCarbonIcons() {
        if (!window.CarbonIcons) return;

        const modalIconContainer = document.getElementById('modal-icon-container');
        if (modalIconContainer)
            modalIconContainer.innerHTML = CarbonIcons.get('security', { size: 36, color: '#38bdf8' });

        const btnApproveIcon = document.getElementById('btn-approve-icon');
        if (btnApproveIcon) btnApproveIcon.innerHTML = CarbonIcons.get('checkmarkOutline', { size: 16 });

        const btnAlwaysIcon = document.getElementById('btn-always-icon');
        if (btnAlwaysIcon) btnAlwaysIcon.innerHTML = CarbonIcons.get('shield', { size: 16 });

        const btnDenyIcon = document.getElementById('btn-deny-icon');
        if (btnDenyIcon) btnDenyIcon.innerHTML = CarbonIcons.get('misuseOutline', { size: 16 });

        const clearChatTitleIcon = document.getElementById('clear-chat-title-icon');
        if (clearChatTitleIcon)
            clearChatTitleIcon.innerHTML = CarbonIcons.get('trashCan', { size: 20, color: '#ef4444' });

        const auditModalTitle = document.getElementById('audit-modal-title');
        if (auditModalTitle && !auditModalTitle.querySelector('svg')) {
            auditModalTitle.insertAdjacentHTML(
                'afterbegin',
                CarbonIcons.get('documentAudit', { size: 20, color: '#38bdf8' }),
            );
        }

        const attachFileBtn = document.getElementById('attach-file-btn');
        if (attachFileBtn) {
            attachFileBtn.innerHTML =
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="16" height="16" fill="currentColor"><path d="M22.5 13.5v7a4.5 4.5 0 0 1-9 0v-10a3 3 0 0 1 6 0v9.5a1.5 1.5 0 0 1-3 0V13h-2v7a3.5 3.5 0 0 0 7 0v-9.5a5 5 0 0 0-10 0v10a6.5 6.5 0 0 0 13 0v-7z"/></svg>';
        }
    }
    initCarbonIcons();
}

// ── WS-12: Licence panel ─────────────────────────────────────────────────────
// Offline activation. The licence file is pasted in and verified locally; nothing
// is transmitted, which is what makes this work in an air-gapped deployment.

async function refreshLicencePanel() {
    const editionEl = document.getElementById('lic-edition');
    if (!editionEl) return; // settings view not present in this build

    try {
        const res = await fetch('/api/licence');
        const lic = await res.json();

        editionEl.textContent = String(lic.edition || 'community').toUpperCase();
        // Community is the free, Apache 2.0 edition: running it without a paid
        // licence is the normal case, not a defect, so it is not called
        // "unlicensed". A paid licence that is present but not in force (expired,
        // wrong machine, bad signature) is a different state and says so; the
        // reason row below gives the detail.
        const hadPaidLicence = Boolean(lic.licensee || lic.expiresAt);
        document.getElementById('lic-licensee').textContent =
            lic.licensee || 'No paid licence (free edition)';
        document.getElementById('lic-expires').textContent = lic.expiresAt
            ? new Date(lic.expiresAt).toLocaleDateString()
            : 'Never';

        const status = document.getElementById('lic-status');
        status.textContent = lic.valid
            ? 'OK active'
            : hadPaidLicence
              ? '(licence not active)'
              : '(free, open source)';
        status.style.color = lic.valid ? 'var(--success, #2E7D32)' : 'var(--text-muted, #888)';

        // Always show WHY a licence is not active. A downgrade the user cannot
        // explain is a support ticket; one that states its reason is self-service.
        const reasonRow = document.getElementById('lic-reason-row');
        if (lic.reason) {
            document.getElementById('lic-reason').textContent = lic.reason;
            reasonRow.style.display = '';
        } else {
            reasonRow.style.display = 'none';
        }

        // Show WHERE the server looks for licence.json. "No licence installed"
        // while a licence.json sits in the repo is almost always this: the
        // packaged app reads %APPDATA%, not the source tree. Naming the path
        // turns a confusing dead end into a one-line fix.
        const pathEl = document.getElementById('lic-vault-path');
        if (pathEl && lic.vaultPath) pathEl.textContent = lic.vaultPath;
    } catch (e) {
        editionEl.textContent = 'unavailable';
    }
}

function initLicencePanel() {
    const installBtn = document.getElementById('lic-install-btn');
    if (!installBtn) return;

    const feedback = document.getElementById('lic-feedback');
    const say = (msg, ok) => {
        feedback.textContent = msg;
        feedback.style.color = ok ? 'var(--success, #2E7D32)' : 'var(--danger, #B00020)';
    };

    installBtn.addEventListener('click', async () => {
        const raw = document.getElementById('lic-input').value.trim();
        if (!raw) return say('Paste your licence file contents first.', false);

        installBtn.disabled = true;
        say('Verifying…', true);
        try {
            const res = await fetch('/api/licence', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ licence: raw }),
            });
            const data = await res.json();

            if (res.ok && data.success) {
                say(`Installed — ${String(data.edition).toUpperCase()} edition active.`, true);
                document.getElementById('lic-input').value = '';
                await refreshLicencePanel();
            } else {
                // Name the rollback explicitly so the user knows they are not worse off.
                say(
                    `${data.reason || data.error || 'Licence rejected.'}${data.restoredTo ? ` Kept your existing ${data.restoredTo} licence.` : ''}`,
                    false,
                );
            }
        } catch (e) {
            say(`Could not install: ${e.message}`, false);
        } finally {
            installBtn.disabled = false;
        }
    });

    // File upload — read locally and drop into the textarea so the user still
    // sees exactly what is about to be installed. Nothing is uploaded anywhere;
    // activation remains entirely offline.
    const fileInput = document.getElementById('lic-file');
    fileInput?.addEventListener('change', async () => {
        const file = fileInput.files?.[0];
        if (!file) return;

        document.getElementById('lic-filename').textContent = file.name;
        try {
            const text = await file.text();
            try {
                JSON.parse(text);
            } catch {
                return say(`${file.name} is not valid JSON. Select the licence.json you were issued.`, false);
            }
            document.getElementById('lic-input').value = text;
            say(`${file.name} loaded — review it, then Install.`, true);
        } catch (e) {
            say(`Could not read ${file.name}: ${e.message}`, false);
        }
    });

    const fpBtn = document.getElementById('lic-fingerprint-btn');
    fpBtn?.addEventListener('click', async () => {
        try {
            const { fingerprint } = await (await fetch('/api/licence/fingerprint')).json();
            await navigator.clipboard.writeText(fingerprint);
            say('Machine ID copied to clipboard.', true);
        } catch (e) {
            say(`Could not read machine ID: ${e.message}`, false);
        }
    });

    refreshLicencePanel();
}

// ── Marketplace / Extensions panel ───────────────────────────────────────────

const TRUST_STYLE = {
    official: { label: 'official', colour: '#2E7D32' },
    verified: { label: 'verified', colour: '#2E6DA4' },
    community: { label: 'community', colour: '#B7791F' },
    unsigned: { label: 'unsigned', colour: '#B00020' },
};

let _pkgInspection = null;

async function refreshPackages() {
    const list = document.getElementById('pkg-list');
    if (!list) return;

    try {
        const { packages, integrity } = await (await fetch('/api/packages')).json();

        // Drift is shown unprompted. A package modified after approval is exactly
        // the case the user must not have to go looking for.
        const banner = document.getElementById('pkg-integrity-banner');
        if (integrity?.drifted?.length) {
            banner.textContent =
                `WARNING ${integrity.drifted.length} extension(s) changed since installation and will not load: ` +
                integrity.drifted.map((d) => d.name).join(', ') +
                '. Reinstall to approve the new contents.';
            banner.style.display = '';
        } else {
            banner.style.display = 'none';
        }

        if (!packages.length) {
            list.innerHTML =
                '<div class="config-item"><span class="config-item-value" style="opacity:0.7">No extensions installed.</span></div>';
            return;
        }

        list.innerHTML = packages
            .map((p) => {
                const t = TRUST_STYLE[p.trustLevel] || TRUST_STYLE.unsigned;
                const caps = p.grantedCapabilities?.length ? p.grantedCapabilities.join(', ') : 'none';
                return `
            <div class="config-item" style="align-items:flex-start">
                <span class="config-item-label">
                    ${escapeHtml(p.name)} <span style="opacity:0.6">v${escapeHtml(p.version)}</span>
                </span>
                <span class="config-item-value">
                    <span style="color:${t.colour};font-weight: var(--weight-semibold)">${t.label}</span>
                    ${p.signedBy ? ` <span style="opacity:0.6">· ${escapeHtml(p.signedBy)}</span>` : ''}
                    <br><span style="opacity:0.75;font-size: var(--text-sm)">${escapeHtml(p.description || '')}</span>
                    <br><span style="opacity:0.6;font-size: var(--text-sm)">Capabilities: ${escapeHtml(caps)}</span>
                    <br>
                    <button class="action-btn pkg-toggle" data-name="${escapeHtml(p.name)}" data-enabled="${p.enabled}"
 style="margin-top:6px;font-size: var(--text-xs)">${p.enabled ? 'Disable' : 'Enable'}</button>
                    <button class="action-btn pkg-remove" data-name="${escapeHtml(p.name)}"
 style="margin-top:6px;font-size: var(--text-xs)">Remove</button>
                </span>
            </div>`;
            })
            .join('');

        list.querySelectorAll('.pkg-toggle').forEach((b) =>
            b.addEventListener('click', async () => {
                await fetch(`/api/packages/${encodeURIComponent(b.dataset.name)}/enabled`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: b.dataset.enabled !== 'true' }),
                });
                refreshPackages();
            }),
        );

        list.querySelectorAll('.pkg-remove').forEach((b) =>
            b.addEventListener('click', async () => {
                if (!confirm(`Remove '${b.dataset.name}'? Its files and capability grants are deleted.`))
                    return;
                await fetch(`/api/packages/${encodeURIComponent(b.dataset.name)}`, { method: 'DELETE' });
                refreshPackages();
            }),
        );
    } catch (e) {
        list.innerHTML = `<div class="config-item"><span class="config-item-value" style="opacity:0.7">Could not load extensions: ${escapeHtml(e.message)}</span></div>`;
    }
}

function escapeHtml(s) {
    return String(s ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
}

function initPackagesPanel() {
    const inspectBtn = document.getElementById('pkg-inspect-btn');
    if (!inspectBtn) return;

    const feedback = document.getElementById('pkg-feedback');
    const consent = document.getElementById('pkg-consent');
    const say = (msg, ok) => {
        feedback.textContent = msg;
        feedback.style.color = ok ? 'var(--success, #2E7D32)' : 'var(--danger, #B00020)';
    };

    inspectBtn.addEventListener('click', async () => {
        const sourceDir = document.getElementById('pkg-source').value.trim();
        if (!sourceDir) return say('Enter the package folder path.', false);

        say('Inspecting…', true);
        try {
            const res = await fetch('/api/packages/inspect', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sourceDir }),
            });
            const data = await res.json();

            if (!data.ok) {
                consent.style.display = 'none';
                return say(data.error + (data.errors ? ` — ${data.errors.join('; ')}` : ''), false);
            }

            _pkgInspection = { ...data, sourceDir };
            say('', true);
            document.getElementById('pkg-consent-summary').textContent = data.summary;

            // Capabilities are individually de-selectable: a user may grant FEWER
            // than requested. Granting more is impossible by construction.
            const declared = data.manifest.capabilities || [];
            document.getElementById('pkg-consent-caps').innerHTML = declared.length
                ? '<div style="font-size: var(--text-sm);opacity:0.8;margin-bottom:6px">Grant these capabilities:</div>' +
                  declared
                      .map(
                          (c) => `
                    <label style="display:block;font-size: var(--text-sm);margin:3px 0">
                        <input type="checkbox" class="pkg-cap" value="${escapeHtml(c)}" checked>
                        <code>${escapeHtml(c)}</code>
                        ${data.highRisk.includes(c) ? ' <span style="color:#B00020">high risk</span>' : ''}
                    </label>`,
                      )
                      .join('')
                : '<div style="font-size: var(--text-sm);opacity:0.7">This package requests no capabilities.</div>';

            document.getElementById('pkg-allow-unsigned').checked = false;
            document.getElementById('pkg-allow-unsigned').parentElement.style.display =
                data.trust.level === 'unsigned' ? '' : 'none';
            consent.style.display = '';
        } catch (e) {
            say(`Inspection failed: ${e.message}`, false);
        }
    });

    document.getElementById('pkg-install-btn')?.addEventListener('click', async () => {
        if (!_pkgInspection) return;
        const grantCapabilities = [...document.querySelectorAll('.pkg-cap:checked')].map((i) => i.value);
        const allowUnsigned = document.getElementById('pkg-allow-unsigned').checked;

        say('Installing…', true);
        try {
            const res = await fetch('/api/packages/install', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    sourceDir: _pkgInspection.sourceDir,
                    grantCapabilities,
                    allowUnsigned,
                }),
            });
            const data = await res.json();
            if (data.installed) {
                say(`Installed ${data.package.name} v${data.package.version}.`, true);
                consent.style.display = 'none';
                document.getElementById('pkg-source').value = '';
                _pkgInspection = null;
                refreshPackages();
            } else {
                say(data.error || 'Install refused.', false);
            }
        } catch (e) {
            say(`Install failed: ${e.message}`, false);
        }
    });

    document.getElementById('pkg-cancel-btn')?.addEventListener('click', () => {
        consent.style.display = 'none';
        _pkgInspection = null;
        say('', true);
    });

    refreshPackages();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        initCairnApp();
        initLicencePanel();
        initPackagesPanel();
    });
} else {
    initCairnApp();
    initLicencePanel();
    initPackagesPanel();
}
