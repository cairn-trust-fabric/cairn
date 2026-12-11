(function () {
    'use strict';

    let currentLicenceObj = null;
    let keyInfo = null;
    let isOffline = false;

    // Offline fallback edition matrix.
    //
    // ── THIS IS A COPY, AND IT HAD DRIFTED ───────────────────────────────
    // On 2026-08-23 this list — shown on the page where somebody BUYS — still
    // advertised all six entitlements that R2 had removed for gating nothing:
    // connectors.enterprise, rbac.local, airgap.activation, compliance.reporting,
    // fleet.management and observability.metrics. Twelve mentions across the tier
    // lists and the descriptions below. It also omitted `gateway.inbound`, which
    // is real and paid.
    //
    // R2 corrected the entitlement map and left every surface that describes it.
    // `tests/licence_copy_honesty.test.js` now derives the check from FEATURES, so
    // this cannot silently drift again — the build stops until it matches.
    //
    // It stays a copy rather than becoming a fetch, because its whole job is to
    // render when the server cannot be reached.
    const DEFAULT_EDITIONS = [
        {
            id: 'community',
            name: 'Community',
            features: [
                'core.chat',
                'core.memory',
                'core.tools',
                'core.governance',
                'core.ledger',
                'core.sandbox',
                'core.audit',
                'connectors.local',
                'connectors.github',
                'skills.authoring',
                'mcp.unlimited',
                'gateway.inbound',
            ],
        },
        // Developer is RETIRED as of 2026-12-11, with the move to open core: every
        // entitlement it had is now in Community. Licences already issued as
        // `developer` keep exactly what they had (RETIRED_EDITIONS).
        // Professional is RETIRED as of 2026-10-30, as Sovereign was before it: it
        // was Developer plus priority support and nothing else. Team replaces it for a
        // smaller organisation. Licences already issued as `professional` keep every
        // entitlement they had (RETIRED_EDITIONS in licenseManager.js); it is no
        // longer offered here.
        {
            id: 'team',
            name: 'Team',
            features: [
                'core.chat',
                'core.memory',
                'core.tools',
                'core.governance',
                'core.ledger',
                'core.sandbox',
                'core.audit',
                'connectors.local',
                'connectors.github',
                'skills.authoring',
                'mcp.unlimited',
                'gateway.inbound',
                'audit.export',
                'policy.distribution',
            ],
        },
        {
            id: 'enterprise',
            name: 'Enterprise',
            features: [
                'core.chat',
                'core.memory',
                'core.tools',
                'core.governance',
                'core.ledger',
                'core.sandbox',
                'core.audit',
                'connectors.local',
                'connectors.github',
                'skills.authoring',
                'mcp.unlimited',
                'gateway.inbound',
                'audit.export',
                'policy.distribution',
                'support.priority',
            ],
        },
        {
            id: 'partner',
            name: 'Partner',
            features: [
                'core.chat',
                'core.memory',
                'core.tools',
                'core.governance',
                'core.ledger',
                'core.sandbox',
                'core.audit',
                'connectors.local',
                'connectors.github',
                'skills.authoring',
                'mcp.unlimited',
                'gateway.inbound',
                'audit.export',
                'policy.distribution',
                'support.priority',
                'service.managed',
            ],
        },
        // Sovereign is RETIRED as of 2026-08-23 and is deliberately absent: its
        // only two differentiators were removed as false, leaving it identical to
        // Enterprise. Licences already issued as `sovereign` keep every
        // entitlement they had — see RETIRED_EDITIONS in licenseManager.js — but
        // it is no longer offered to anyone new.
        { id: 'oem', name: 'OEM', features: ['*'] },
    ];

    // DOM Elements
    const tabBtns = document.querySelectorAll('.tab-btn');
    const tabPanels = document.querySelectorAll('.tab-panel');

    const keyStatusBadge = document.getElementById('key-status-badge');
    const keyStatusText = document.getElementById('key-status-text');
    const offlineAlert = document.getElementById('offline-alert');

    const licenseForm = document.getElementById('license-form');
    const editionSelect = document.getElementById('edition-select');
    const licenseeInput = document.getElementById('licensee-input');
    const seatsInput = document.getElementById('seats-input');
    const expiryTypeSelect = document.getElementById('expiry-type');
    const customExpiryGroup = document.getElementById('custom-expiry-group');
    const expiryDateInput = document.getElementById('expiry-date-input');
    const nodelockInput = document.getElementById('nodelock-input');
    const btnUseLocalFp = document.getElementById('btn-use-local-fp');

    const jsonPreview = document.getElementById('json-preview');
    const btnCopyJson = document.getElementById('btn-copy-json');
    const btnDownloadJson = document.getElementById('btn-download-json');
    const mintedBadge = document.getElementById('minted-badge');
    const licenseInspectionBox = document.getElementById('license-inspection-box');
    const inspectionDetails = document.getElementById('inspection-details');

    const privkeyStatusVal = document.getElementById('privkey-status-val');
    const pubkeyFpVal = document.getElementById('pubkey-fp-val');
    const pubkeyPathVal = document.getElementById('pubkey-path-val');
    const backupCountVal = document.getElementById('backup-count-val');
    const backupsListContainer = document.getElementById('backups-list-container');

    const btnOpenRotateModal = document.getElementById('btn-open-rotate-modal');
    const rotateModal = document.getElementById('rotate-modal');
    const btnCancelRotate = document.getElementById('btn-cancel-rotate');
    const btnConfirmRotate = document.getElementById('btn-confirm-rotate');
    const rotateTagInput = document.getElementById('rotate-tag-input');

    const matrixTableBody = document.getElementById('matrix-table-body');
    const verifyForm = document.getElementById('verify-form');
    const verifyJsonInput = document.getElementById('verify-json-input');
    const verifyResultBox = document.getElementById('verify-result-box');

    // Init
    document.addEventListener('DOMContentLoaded', () => {
        setupTabs();
        loadSystemInfo();
        setupFormHandlers();
        setupRotationHandlers();
        setupVerifierHandler();
    });

    function setupTabs() {
        tabBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                const targetTab = btn.getAttribute('data-tab');
                tabBtns.forEach((b) => b.classList.remove('active'));
                tabPanels.forEach((p) => p.classList.remove('active'));
                btn.classList.add('active');
                document.getElementById(targetTab)?.classList.add('active');
            });
        });
    }

    async function loadSystemInfo() {
        try {
            const res = await fetch('/api/licensing/info');
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            keyInfo = data;
            isOffline = false;

            if (offlineAlert) offlineAlert.style.display = 'none';
            updateKeyBadge(data.keyStatus);
            updateKeyStatusCard(data.keyStatus);
            renderMatrix(data.editions);
            renderBackups(data.keyStatus.backups);
        } catch (err) {
            console.warn('Licensing API offline or static view mode:', err.message);
            isOffline = true;
            if (offlineAlert) offlineAlert.style.display = 'block';

            keyStatusText.textContent = 'Server Unreachable (Offline Mode)';
            keyStatusBadge.className = 'key-status-badge warning';

            privkeyStatusVal.textContent = 'Server Offline';
            pubkeyFpVal.textContent = 'N/A';
            backupCountVal.textContent = '0';

            renderMatrix(DEFAULT_EDITIONS);
            if (backupsListContainer) {
                backupsListContainer.innerHTML = `
                    <div style="text-align: center; color: var(--text-muted); padding: 2rem;">
 Server is currently offline. Start the CAIRN server (<code style="font-family: var(--font-mono);">npm start</code>) to manage active server keypairs and backups.
                    </div>
                `;
            }
        }
    }

    function updateKeyBadge(status) {
        if (status.hasPrivateKey && status.hasPublicKey) {
            keyStatusText.textContent = `Issuer Key Active (${status.publicKeyFingerprint})`;
            keyStatusBadge.className = 'key-status-badge';
        } else {
            keyStatusText.textContent = 'Issuer Private Key Missing!';
            keyStatusBadge.className = 'key-status-badge warning';
        }
    }

    function updateKeyStatusCard(status) {
        privkeyStatusVal.textContent = status.hasPrivateKey
            ? 'Ready / Present'
            : 'Missing (Generate keypair to issue)';
        privkeyStatusVal.style.color = status.hasPrivateKey ? 'var(--accent-green)' : 'var(--accent-amber)';

        pubkeyFpVal.textContent = status.publicKeyFingerprint || 'None';
        pubkeyPathVal.textContent = status.publicKeyPath || 'config/licence-public.pem';
        backupCountVal.textContent = status.backupCount || '0';
    }

    function renderMatrix(editions) {
        if (!matrixTableBody || !editions) return;
        matrixTableBody.innerHTML = editions
            .map((ed) => {
                const featureTags = ed.features
                    .map(
                        (f) =>
                            `<span class="badge ${f === '*' ? 'badge-purple' : 'badge-cyan'}" style="margin: 2px;">${f}</span>`,
                    )
                    .join(' ');
                return `
                <tr>
                    <td style="font-weight: 700; font-size: 0.95rem; text-transform: capitalize;">${ed.name}</td>
                    <td>${featureTags}</td>
                    <td style="color: var(--text-secondary); font-size: 0.85rem;">
                        ${getEditionDescription(ed.id)}
                    </td>
                </tr>
            `;
            })
            .join('');
    }

    function getEditionDescription(id) {
        // Each line must name only entitlements the tier actually holds. The
        // previous set named six that had been removed for gating nothing, on the
        // page where money changes hands.
        const descriptions = {
            community: 'Core features: chat, memory, tools, governance, sandbox, audit. Never gated.',
            developer:
                'Adds the GitHub connector, skills authoring, unlimited MCP servers and the inbound gateway.',
            professional:
                'Retired 2026-10-30. Existing licences keep every entitlement: Developer plus priority support.',
            team: 'Everything in Developer, plus signed audit export and signed corporate policy distribution across your machines.',
            enterprise: 'Everything in Team, plus priority support.',
            partner:
                'Everything in Enterprise, plus the right to run CAIRN for clients as a managed service.',
            sovereign:
                'Retired 2026-08-23. Existing licences keep every entitlement; equivalent to Enterprise.',
            oem: 'Unrestricted wildcard entitlement for hardware/all features.',
        };
        return descriptions[id] || 'Commercial entitlement tier.';
    }

    function renderBackups(backups) {
        if (!backupsListContainer) return;
        if (!backups || backups.length === 0) {
            backupsListContainer.innerHTML = `
                <div style="text-align: center; color: var(--text-muted); padding: 2rem;">
 No archived key backups found. Rotating keys will automatically create a backup.
                </div>
            `;
            return;
        }

        backupsListContainer.innerHTML = backups
            .map(
                (b) => `
            <div class="key-detail-row">
                <div>
                    <div style="font-weight: 600; font-size: 0.9rem;">${b.name}</div>
                    <div style="font-size: 0.75rem; color: var(--text-muted);">
 Fingerprint: <code style="font-family: var(--font-mono);">${b.publicKeyFingerprint || 'Unknown'}</code>
                    </div>
                </div>
                <div>
                    <button class="btn btn-secondary btn-sm btn-restore-key" data-backup="${b.name}">
 Restore This Key
                    </button>
                </div>
            </div>
        `,
            )
            .join('');

        document.querySelectorAll('.btn-restore-key').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const backupName = btn.getAttribute('data-backup');
                if (
                    confirm(
                        `Restore keypair from "${backupName}"? This will overwrite the current active issuer key.`,
                    )
                ) {
                    await restoreBackup(backupName);
                }
            });
        });
    }

    function setupFormHandlers() {
        expiryTypeSelect.addEventListener('change', () => {
            if (expiryTypeSelect.value === 'custom') {
                customExpiryGroup.style.display = 'block';
            } else {
                customExpiryGroup.style.display = 'none';
            }
        });

        btnUseLocalFp.addEventListener('click', async () => {
            try {
                btnUseLocalFp.textContent = 'Fetching...';
                const res = await fetch('/api/licensing/fingerprint');
                const data = await res.json();
                if (data.fingerprint) {
                    nodelockInput.value = data.fingerprint;
                }
            } catch (err) {
                alert('Server unreachable. Please type host fingerprint manually or start CAIRN server.');
            } finally {
                btnUseLocalFp.textContent = 'This Machine';
            }
        });

        licenseForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            await generateLicense();
        });

        btnCopyJson.addEventListener('click', () => {
            if (!currentLicenceObj) return;
            navigator.clipboard.writeText(JSON.stringify(currentLicenceObj, null, 2));
            btnCopyJson.textContent = 'Copied!';
            setTimeout(() => {
                btnCopyJson.textContent = 'Copy';
            }, 2000);
        });

        btnDownloadJson.addEventListener('click', () => {
            if (!currentLicenceObj) return;
            const blob = new Blob([JSON.stringify(currentLicenceObj, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'licence.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        });
    }

    async function generateLicense() {
        const edition = editionSelect.value;
        const licensee = licenseeInput.value.trim();
        const seats = Number(seatsInput.value);
        const nodeLock = nodelockInput.value.trim() || null;

        let expiresAt = null;
        const expType = expiryTypeSelect.value;
        const now = new Date();

        if (expType === '1year') {
            const nextYear = new Date(now);
            nextYear.setFullYear(now.getFullYear() + 1);
            expiresAt = nextYear.toISOString();
        } else if (expType === '30days') {
            const next30 = new Date(now);
            next30.setDate(now.getDate() + 30);
            expiresAt = next30.toISOString();
        } else if (expType === 'custom') {
            const customVal = expiryDateInput.value;
            if (customVal) expiresAt = new Date(customVal).toISOString();
        }

        try {
            const res = await fetch('/api/licensing/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    edition,
                    licensee,
                    seats,
                    issuedAt: now.toISOString(),
                    expiresAt,
                    nodeLock,
                }),
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Generation failed');

            currentLicenceObj = data.licence;
            jsonPreview.textContent = JSON.stringify(data.licence, null, 2);
            mintedBadge.style.display = 'inline-block';

            if (data.inspection) {
                licenseInspectionBox.style.display = 'block';
                const insp = data.inspection;
                const featuresList = insp.features
                    .map((f) => `<span class="badge badge-cyan" style="margin: 2px;">${f}</span>`)
                    .join(' ');

                inspectionDetails.innerHTML = `
                    <div style="margin-bottom: 0.5rem;">
                        <strong>Status:</strong> 
                        <span class="badge ${insp.valid ? 'badge-green' : 'badge-red'}">${insp.valid ? 'VALID' : 'INVALID'}</span>
                        <span class="badge badge-purple">Ed25519 Verified</span>
                    </div>
                    <div><strong>Edition:</strong> ${insp.payload.edition}</div>
                    <div><strong>Seats:</strong> ${insp.payload.seats}</div>
                    <div><strong>Expires:</strong> ${insp.payload.expiresAt || 'Perpetual (No Expiry)'}</div>
                    <div style="margin-top: 0.5rem;"><strong>Granted Capabilities:</strong></div>
                    <div style="margin-top: 0.25rem;">${featuresList}</div>
                `;
            }
        } catch (err) {
            alert('Cannot mint license: ' + err.message + '\nEnsure CAIRN server is running (npm start).');
        }
    }

    function setupRotationHandlers() {
        btnOpenRotateModal.addEventListener('click', () => {
            if (isOffline) {
                alert(
                    'Cannot rotate keys while backend server is offline. Please start CAIRN server (npm start).',
                );
                return;
            }
            rotateTagInput.value = '';
            rotateModal.classList.add('active');
        });

        btnCancelRotate.addEventListener('click', () => {
            rotateModal.classList.remove('active');
        });

        btnConfirmRotate.addEventListener('click', async () => {
            try {
                btnConfirmRotate.disabled = true;
                btnConfirmRotate.textContent = 'Rotating...';

                const backupTag = rotateTagInput.value.trim();
                const res = await fetch('/api/licensing/rotate-keys', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ backupTag }),
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Rotation failed');

                rotateModal.classList.remove('active');
                alert(
                    `Keypair rotated successfully!\nNew Public Key Fingerprint: ${data.publicKeyFingerprint}\nPrevious key backed up to: ${data.backupName}`,
                );
                await loadSystemInfo();
            } catch (err) {
                alert('Rotation Error: ' + err.message);
            } finally {
                btnConfirmRotate.disabled = false;
                btnConfirmRotate.textContent = 'Confirm & Rotate';
            }
        });
    }

    async function restoreBackup(backupName) {
        try {
            const res = await fetch('/api/licensing/restore-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ backupName }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Restore failed');

            alert(
                `Keypair restored from backup "${backupName}". Active fingerprint: ${data.publicKeyFingerprint}`,
            );
            await loadSystemInfo();
        } catch (err) {
            alert('Restore Error: ' + err.message);
        }
    }

    function setupVerifierHandler() {
        verifyForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const raw = verifyJsonInput.value.trim();
            if (!raw) return;

            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch {
                verifyResultBox.innerHTML = `
                    <div style="color: var(--accent-red); font-weight: 600;">Invalid JSON format</div>
                `;
                return;
            }

            try {
                const res = await fetch('/api/licensing/verify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ licence: parsed }),
                });

                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Verification failed');

                renderVerificationResult(data);
            } catch (err) {
                renderOfflineVerificationResult(parsed, err.message);
            }
        });
    }

    function renderVerificationResult(insp) {
        const isValid = insp.valid;
        const isVerified = insp.signatureVerified;
        const features = insp.features || [];
        const payload = insp.payload || {};

        const featureTags = features
            .map(
                (f) =>
                    `<span class="badge ${f === '*' ? 'badge-purple' : 'badge-cyan'}" style="margin: 2px;">${f}</span>`,
            )
            .join(' ');

        verifyResultBox.innerHTML = `
            <div style="margin-bottom: 1rem;">
                <div style="display: flex; gap: 0.5rem; margin-bottom: 0.75rem; flex-wrap: wrap;">
                    <span class="badge ${isValid ? 'badge-green' : 'badge-red'}" style="font-size: 0.85rem;">
                        ${isValid ? 'OK VALID LICENCE' : 'FAIL INVALID / EXPIRED'}
                    </span>
                    <span class="badge ${isVerified ? 'badge-purple' : 'badge-red'}" style="font-size: 0.85rem;">
                        ${isVerified ? 'OK Ed25519 SIGNATURE MATCH' : 'FAIL BAD SIGNATURE'}
                    </span>
                </div>
                ${insp.reason ? `<div style="color: var(--accent-amber); font-size: 0.85rem; margin-bottom: 0.75rem;">Reason: ${insp.reason}</div>` : ''}
            </div>

            <div class="key-detail-row">
                <span class="key-detail-label">Edition</span>
                <span class="key-detail-value" style="text-transform: capitalize;">${payload.edition || 'Unknown'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Licensee</span>
                <span class="key-detail-value">${payload.licensee || 'N/A'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Seats</span>
                <span class="key-detail-value">${payload.seats ?? 'N/A'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Issued At</span>
                <span class="key-detail-value" style="font-size: 0.8rem;">${payload.issuedAt || 'N/A'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Expires At</span>
                <span class="key-detail-value" style="font-size: 0.8rem;">${payload.expiresAt || 'Perpetual (No Expiry)'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Node Locking</span>
                <span class="key-detail-value" style="font-size: 0.8rem;">${payload.nodeLock || 'Not Node-Locked'}</span>
            </div>

            <div style="margin-top: 1.25rem;">
                <div style="font-weight: 600; font-size: 0.85rem; color: var(--text-secondary); margin-bottom: 0.5rem;">
 Entitled Capabilities (${features.length}):
                </div>
                <div>${featureTags}</div>
            </div>
        `;
    }

    function renderOfflineVerificationResult(payload, errMsg) {
        const edInfo = DEFAULT_EDITIONS.find((e) => e.id === String(payload.edition).toLowerCase());
        const features = edInfo ? edInfo.features : [];
        const featureTags = features
            .map(
                (f) =>
                    `<span class="badge ${f === '*' ? 'badge-purple' : 'badge-cyan'}" style="margin: 2px;">${f}</span>`,
            )
            .join(' ');

        verifyResultBox.innerHTML = `
            <div style="margin-bottom: 1rem;">
                <div style="color: var(--accent-amber); font-size: 0.85rem; margin-bottom: 0.75rem;">
 WARNING Offline Inspection (Server verification unreachable: ${errMsg})
                </div>
            </div>

            <div class="key-detail-row">
                <span class="key-detail-label">Edition</span>
                <span class="key-detail-value" style="text-transform: capitalize;">${payload.edition || 'Unknown'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Licensee</span>
                <span class="key-detail-value">${payload.licensee || 'N/A'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Seats</span>
                <span class="key-detail-value">${payload.seats ?? 'N/A'}</span>
            </div>
            <div class="key-detail-row">
                <span class="key-detail-label">Expires At</span>
                <span class="key-detail-value" style="font-size: 0.8rem;">${payload.expiresAt || 'Perpetual (No Expiry)'}</span>
            </div>

            <div style="margin-top: 1.25rem;">
                <div style="font-weight: 600; font-size: 0.85rem; color: var(--text-secondary); margin-bottom: 0.5rem;">
 Expected Entitlements:
                </div>
                <div>${featureTags}</div>
            </div>
        `;
    }
})();
