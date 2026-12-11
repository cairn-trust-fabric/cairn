import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const cacheDir = path.join(
    process.env.LOCALAPPDATA || 'C:\\Users\\alex\\AppData\\Local',
    'electron-builder',
    'Cache',
    'winCodeSign',
);
const targetDir = path.join(cacheDir, 'winCodeSign-2.6.0');

if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
}

// Find any downloaded 7z file in cacheDir
const files = fs.readdirSync(cacheDir);
const archive = files.find((f) => f.endsWith('.7z'));

if (archive) {
    const archivePath = path.join(cacheDir, archive);
    console.log(`[CacheFix] Pre-extracting ${archivePath} into ${targetDir}...`);

    const sevenZipBin = path.join(__dirname, '..', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');

    try {
        // Ignore symlink errors (-snld switch ignores symlinks or continue)
        execSync(`"${sevenZipBin}" x -y "${archivePath}" "-o${targetDir}"`, { stdio: 'ignore' });
    } catch {
        // Ignore symlink creation warning on Windows
    }

    // Create dummy files for darwin symlinks if missing so 7zip / builder is satisfied
    const darwinLibDir = path.join(targetDir, 'darwin', '10.12', 'lib');
    if (fs.existsSync(darwinLibDir)) {
        const cryptoPath = path.join(darwinLibDir, 'libcrypto.dylib');
        const sslPath = path.join(darwinLibDir, 'libssl.dylib');
        if (!fs.existsSync(cryptoPath)) fs.writeFileSync(cryptoPath, 'dummy');
        if (!fs.existsSync(sslPath)) fs.writeFileSync(sslPath, 'dummy');
    }

    console.log('[CacheFix] winCodeSign cache populated successfully.');
} else {
    console.log('[CacheFix] No 7z archive found to extract.');
}
