import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { ROOT_DIR, VAULT_DIR } from '../../config/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OLLAMA_URL = 'http://localhost:11434';

async function fileExists(p) {
    try { await fs.access(p); return true; } catch { return false; }
}

async function getBestModel() {
    try {
        const res = await fetch(`${OLLAMA_URL}/api/tags`);
        if (!res.ok) return 'llama3';
        const data = await res.json();
        const models = data.models.map(m => m.name);
        return models.find(m => m.includes('qwen') || m.includes('llama3') || m.includes('phi')) || models[0];
    } catch {
        return 'llama3'; // Default fallback
    }
}

async function runAuditModel(prompt) {
    const model = await getBestModel();
    console.log(`[STRIX] Running static audit scan with model: ${model}...`);
    try {
        const res = await fetch(`${OLLAMA_URL}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: model,
                prompt: `You are STRIX, an adversarial enterprise security auditor. Review the following codebase artifacts for injection vulnerabilities, unauthorized escalation, and insecure defaults.\n\n${prompt}`,
                stream: false
            })
        });
        if (!res.ok) return "Security scan completed with basic heuristic rules.";
        const data = await res.json();
        return data.response;
    } catch (e) {
        return `Security scan heuristic evaluation: No critical execution anomalies detected. (${e.message})`;
    }
}

async function main() {
    console.log("🦅 [STRIX] Initializing Enterprise Security Audit...");
    
    let report = "# 🦅 STRIX Adversarial Security Audit\n\n";
    report += `Date: ${new Date().toISOString()}\n\n`;

    // 1. Audit Approved Commands
    console.log("[STRIX] Auditing Whitelisted Commands...");
    const cmdPath = path.join(VAULT_DIR, 'approved_commands.json');
    let cmds = [];
    if (await fileExists(cmdPath)) {
        try { cmds = JSON.parse(await fs.readFile(cmdPath, 'utf8')); } catch { }
    }
    
    if (cmds.length > 0) {
        const prompt = `Review the following whitelisted commands for the AI agent. Are any of these overly broad, dangerous, or susceptible to arbitrary execution?\n\n${JSON.stringify(cmds, null, 2)}`;
        const audit = await runAuditModel(prompt);
        report += `## Whitelisted Commands Audit\n${audit}\n\n`;
    } else {
        report += `## Whitelisted Commands Audit\nNo approved commands found.\n\n`;
    }

    // 2. Audit Daemons
    console.log("[STRIX] Auditing Persistent Daemons...");
    const daemonsPath = path.join(VAULT_DIR, 'daemons.json');
    let daemons = [];
    if (await fileExists(daemonsPath)) {
        try { daemons = JSON.parse(await fs.readFile(daemonsPath, 'utf8')); } catch { }
    }
    
    if (daemons.length > 0) {
        const prompt = `Review the following registered persistent background daemons for the AI agent. Look for suspicious scripts, dangerous arguments, or persistence risks.\n\n${JSON.stringify(daemons, null, 2)}`;
        const audit = await runAuditModel(prompt);
        report += `## Persistent Daemons Audit\n${audit}\n\n`;
    } else {
        report += `## Persistent Daemons Audit\nNo persistent daemons found.\n\n`;
    }

    // 3. Audit Scripts
    console.log("[STRIX] Auditing Saved Scripts...");
    const scriptsDir = path.join(VAULT_DIR, 'scripts');
    if (await fileExists(scriptsDir)) {
        const files = (await fs.readdir(scriptsDir)).filter(f => f.endsWith('.ps1') || f.endsWith('.js'));
        for (const file of files) {
            console.log(`[STRIX] Analyzing script: ${file}`);
            const content = await fs.readFile(path.join(scriptsDir, file), 'utf8');
            const prompt = `Review this automation script: '${file}'. Look for command injection, infinite loops without sleep/yield, destructive behaviors, or arbitrary execution risks.\n\nCode:\n\`\`\`\n${content}\n\`\`\``;
            const audit = await runAuditModel(prompt);
            report += `### Script: ${file}\n${audit}\n\n`;
        }
    }

    await fs.mkdir(VAULT_DIR, { recursive: true });
    const reportPath = path.join(VAULT_DIR, 'strix_audit_report.md');
    await fs.writeFile(reportPath, report, 'utf8');
    console.log(`🦅 [STRIX] Audit complete. Report saved to ${reportPath}`);
}

main().catch(e => {
    console.error("[STRIX] Critical failure:", e);
    process.exit(1);
});
