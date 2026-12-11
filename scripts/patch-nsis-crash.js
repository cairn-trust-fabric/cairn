/**
 * scripts/patch-nsis-crash.js
 * ----------------------------
 * Works around electron-builder issue #7921: the NSIS installer crashes with an
 * access violation before its first screen is drawn.
 *
 *     Faulting module: System.dll   Exception: 0xc0000005   Fault offset: 0x00001581
 *
 * WHERE IT COMES FROM
 * A WinDBG trace in the upstream issue resolves that offset to `System!Store+0x4a0`,
 * and the only `System::Store` call in electron-builder is in
 * templates/nsis/multiUser.nsh, inside setInstallModePerUser. It runs on a fresh
 * per-user install when HKCU has no previous InstallLocation — which is why the
 * crash appears to be random: once an install has succeeded, the registry key
 * exists and that branch is never taken again. Uninstalling with data removal puts
 * you straight back into it.
 *
 * WHY NOT THE FIX SUGGESTED UPSTREAM
 * The issue thread reports success from simply deleting the two `System::Store`
 * lines. Deleting only those is NOT safe here. Read the block:
 *
 *     StrCpy $0 "$LocalAppData\Programs"
 *     System::Store S      ; saves $0-$9 and $R0-$R9
 *     System::Call 'SHELL32::SHGetKnownFolderPath(... *p .r2)i.r1'
 *     ${If} $1 == 0
 *       System::Call '*$2(&w${NSIS_MAX_STRLEN} .s)'   ; pushes the path to the NSIS stack
 *       StrCpy $0 $1                                   ; $1 is the HRESULT, so this sets $0 to 0
 *       System::Call 'OLE32::CoTaskMemFree(p r2)'
 *     ${endif}
 *     System::Store L      ; restores $0, discarding whatever happened above
 *     StrCpy $INSTDIR "$0\${APP_FILENAME}"
 *
 * The retrieved path is pushed to the NSIS stack and never popped; `StrCpy $0 $1`
 * copies the HRESULT rather than the path; and `Store L` then restores $0 anyway.
 * The block cannot affect $INSTDIR under any outcome — it is dead code that only
 * ever crashes or does nothing.
 *
 * So removing just the Store lines would leave `StrCpy $0 $1` live, and $INSTDIR
 * would become "0\CAIRN Trust Fabric". Removing the whole block is what actually
 * preserves behaviour: $0 keeps the `$LocalAppData\Programs` fallback that every
 * successful install has always used.
 *
 * SAFETY
 * The patch matches an exact expected block. If electron-builder changes that code
 * — including fixing it properly — the match fails and this script says so loudly
 * rather than guessing at a replacement. A patch that silently adapts to source it
 * no longer recognises is worse than no patch.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'node_modules/app-builder-lib/templates/nsis/multiUser.nsh');

const MARKER = '# PATCHED by scripts/patch-nsis-crash.js (electron-builder#7921)';

/** The exact upstream block, as of electron-builder 25.1.8. */
const VULNERABLE = `      StrCpy $0 "$LocalAppData\\Programs"
      System::Store S
      # Win7 has a per-user programfiles known folder and this can be a non-default location
      System::Call 'SHELL32::SHGetKnownFolderPath(g "\${FOLDERID_UserProgramFiles}", i \${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'
      \${If} $1 == 0
        System::Call '*$2(&w\${NSIS_MAX_STRLEN} .s)'
        StrCpy $0 $1
        System::Call 'OLE32::CoTaskMemFree(p r2)'
      \${endif}
      System::Store L
      StrCpy $INSTDIR "$0\\\${APP_FILENAME}"`;

const REPLACEMENT = `      ${MARKER}
      # The SHGetKnownFolderPath block that stood here crashed System.dll
      # (0xc0000005 at System!Store+0x4a0) on a fresh per-user install, and could
      # never influence $INSTDIR in any case: it pushed the path to the NSIS stack
      # without popping it, copied the HRESULT instead of the path, then restored
      # $0 via "System::Store L". Removing it preserves the fallback every working
      # install has actually used.
      StrCpy $0 "$LocalAppData\\Programs"
      StrCpy $INSTDIR "$0\\\${APP_FILENAME}"`;

function main() {
    if (!fs.existsSync(TARGET)) {
        // Not an error: dependencies may not be installed yet, and this runs from
        // postinstall where that ordering is not guaranteed.
        console.log('[NSIS-PATCH] app-builder-lib not present; nothing to patch.');
        return;
    }

    const src = fs.readFileSync(TARGET, 'utf8');

    if (src.includes(MARKER)) {
        console.log('[NSIS-PATCH] Already applied.');
        return;
    }

    if (!src.includes(VULNERABLE)) {
        // Either upstream fixed it, or the code moved. Both mean this patch should
        // stop rather than improvise.
        const stillCalls = /System::Store\s+[SL]/.test(src);
        console.warn(
            `\n[NSIS-PATCH] Could not find the expected block in multiUser.nsh.\n` +
                `  electron-builder has changed this file. The patch has NOT been applied.\n` +
                `  ${
                    stillCalls
                        ? 'System::Store is still called, so the crash may still be present. Re-check issue #7921\n' +
                          '  and update the expected block in scripts/patch-nsis-crash.js.'
                        : 'System::Store is no longer called, which suggests upstream fixed it.\n' +
                          '  If a clean per-user install now works, delete this script and its build hooks.'
                }\n`,
        );
        return;
    }

    fs.writeFileSync(TARGET, src.replace(VULNERABLE, REPLACEMENT), 'utf8');
    console.log('[NSIS-PATCH] Applied: removed the crashing SHGetKnownFolderPath block from multiUser.nsh.');
}

main();
