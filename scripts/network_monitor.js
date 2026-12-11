const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const VAULT_DIR = path.join(__dirname, '../vault');
const STATE_FILE = path.join(VAULT_DIR, 'network_state.json');
const DASHBOARD_FILE = path.join(VAULT_DIR, 'network_dashboard.md');

if (!fs.existsSync(VAULT_DIR)) {
    fs.mkdirSync(VAULT_DIR, { recursive: true });
}

let knownDevices = {};

if (fs.existsSync(STATE_FILE)) {
    try {
        knownDevices = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {
        console.error('Failed to parse network_state.json', e.message);
    }
}

function getArpTable() {
    try {
        const output = execSync('arp -a').toString();
        const devices = [];
        const lines = output.split('\n');

        lines.forEach((line) => {
            const match = line.match(/([0-9\.]+)\s+([0-9a-f\-]+)\s+(dynamic|static)/i);
            if (match && match[1] !== '255.255.255.255') {
                devices.push({
                    ip: match[1],
                    mac: match[2].toLowerCase(),
                    type: match[3].toLowerCase(),
                });
            }
        });

        return devices.filter((d) => {
            const firstOctet = parseInt(d.ip.split('.')[0]);
            return firstOctet >= 1 && firstOctet <= 223;
        });
    } catch (e) {
        console.error('Failed to run arp -a:', e.message);
        return [];
    }
}

function formatDuration(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${hours}h ${minutes}m ${seconds}s`;
}

function updateDashboard() {
    let md = '# Real-Time Network Security Dashboard\n\n';
    md += `*Last Updated: ${new Date().toISOString()}*\n\n`;
    md += '| IP Address | MAC Address | Status | Last Seen | Total Duration |\n';
    md += '|---|---|---|---|---|\n';

    const sorted = Object.values(knownDevices).sort((a, b) => {
        if (a.status !== b.status) return a.status === 'online' ? -1 : 1;
        return b.lastSeen - a.lastSeen;
    });

    sorted.forEach((dev) => {
        const statusIcon = dev.status === 'online' ? ' Online' : ' Offline';
        const lastSeenStr = new Date(dev.lastSeen).toLocaleTimeString();
        let currentDuration = dev.totalDurationMs;
        if (dev.status === 'online') {
            currentDuration += Date.now() - dev.sessionStart;
        }
        md += `| ${dev.ip} | \`${dev.mac}\` | ${statusIcon} | ${lastSeenStr} | ${formatDuration(currentDuration)} |\n`;
    });

    fs.writeFileSync(DASHBOARD_FILE, md, 'utf8');
}

function scan() {
    const currentDevices = getArpTable();
    const currentTime = Date.now();
    const currentMacs = new Set(currentDevices.map((d) => d.mac));

    currentDevices.forEach((device) => {
        if (!knownDevices[device.mac]) {
            console.log(`[ALERT] New unknown device joined: IP ${device.ip}, MAC ${device.mac}`);
            knownDevices[device.mac] = {
                ip: device.ip,
                mac: device.mac,
                firstSeen: currentTime,
                lastSeen: currentTime,
                sessionStart: currentTime,
                status: 'online',
                totalDurationMs: 0,
            };
        } else {
            const dev = knownDevices[device.mac];
            if (dev.status === 'offline') {
                console.log(`[ALERT] Known device reconnected: IP ${device.ip}, MAC ${device.mac}`);
                dev.status = 'online';
                dev.sessionStart = currentTime;
            }
            dev.lastSeen = currentTime;
            if (dev.ip !== device.ip) dev.ip = device.ip;
        }
    });

    Object.keys(knownDevices).forEach((mac) => {
        if (!currentMacs.has(mac)) {
            const dev = knownDevices[mac];
            if (dev.status === 'online') {
                console.log(`[ALERT] Device disconnected: IP ${dev.ip}, MAC ${mac}`);
                dev.status = 'offline';
                dev.totalDurationMs += currentTime - dev.sessionStart;
            }
        }
    });

    fs.writeFileSync(STATE_FILE, JSON.stringify(knownDevices, null, 2));
    updateDashboard();
}

console.log('Starting Network Security Monitor Daemon...');
scan();
setInterval(scan, 10000);
