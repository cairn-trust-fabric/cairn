; CAIRN Trust Fabric — NSIS installer customisation
; Custom DLL plugins deliberately omitted (System.dll 0xc0000005 access violations).

;
; WARN ABOUT AN INSTALL THIS ONE CANNOT REPLACE
;
; Until 2.5.0 the NSIS installer was `perMachine: false` with `oneClick: false`,
; which — per electron-builder's own documentation — SHOWS THE INSTALL MODE PAGE
; and lets the operator choose all-users or just-me. NSIS upgrade detection is
; scope-specific: an install in the other hive is invisible to it. So choosing a
; different scope from last time did not upgrade, it installed alongside.
;
; Measured on the author's machine on 2026-08-22, which is how this was found:
;
;   Add/Remove Programs          binary actually present
;   ---------------------------  ------------------------------------------
;   CAIRN Trust Fabric 2.0.0     2.3.2 in C:\Program Files  (stale name!)
;   CAIRN Trust Fabric 2.3.2.0   the MSI, same location
;   CAIRN Trust Fabric 2.4.1     2.4.1 in %LOCALAPPDATA%
;
; Two Start-menu entries with the IDENTICAL name, one launching 2.3.2 and one
; launching 2.4.1, and a desktop shortcut pointing at the older of the two. All
; three sharing one vault — the same hash-chained ledger and memory database.
;
; 2.5.0 forces `perMachine: true`, so the scope can no longer drift. That fixes
; every future upgrade and cannot retroactively adopt a per-user install left by
; an earlier release. Hence this: say so, name the uninstaller, and let the
; operator remove it. Warn rather than remove — silently uninstalling another
; copy of the product is not a decision an installer should take by itself.
;
!macro customInstall
  Push $R0
  Push $R1

  ; The same GUID is used in both hives; only the hive differs. Read the
  ; per-user one directly, because with INSTALL_MODE_PER_ALL_USERS defined the
  ; $hasPerUserInstallation variable does not exist.
  ReadRegStr $R0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayName"
  ReadRegStr $R1 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"

  ${If} $R0 != ""
    ; /SD IDOK is NOT optional. A silent install (`/S`) is how this is deployed by
    ; Group Policy and Intune — docs/user/ENTERPRISE_DEPLOYMENT_GUIDE.md documents
    ; exactly that — and NSIS DISPLAYS a MessageBox that carries no /SD default
    ; even under /S. Without it this dialog would hang an unattended enterprise
    ; rollout on a warning nobody is there to dismiss: a message added to help the
    ; operator, blocking the one install where no operator is present.
    ; The existing customUnInstall macro below gets this right with /SD IDNO.
    ; NOTE THE POSITION OF /SD. NSIS is `MessageBox mb_options text [/SD ret] ...`
    ; — the default comes AFTER the string. Writing it before, which reads more
    ; naturally, makes NSIS treat the message text as a jump label and fails the
    ; build with `could not resolve label "A previous CAIRN was..."`. The
    ; customUnInstall macro below has always had it in the right place.
    MessageBox MB_OK|MB_ICONEXCLAMATION \
      "A previous CAIRN was installed for your user account only:$\r$\n$\r$\n\
    $R0$\r$\n$\r$\n\
CAIRN now installs for all users, so that copy CANNOT be upgraded in place and \
will remain on this machine. Two entries with the same name will appear in the \
Start menu until you remove it.$\r$\n$\r$\n\
Remove it from Settings > Apps, or run:$\r$\n\
    $R1$\r$\n$\r$\n\
Your data is NOT affected — the vault is shared and is left untouched." \
      /SD IDOK
  ${EndIf}

  Pop $R1
  Pop $R0

  ;
  ; TASKBAR/SHELL ICON CACHE, BUSTED ON EVERY INSTALL
  ;
  ; The icon shipped in the .exe resource and the one loadAssetImage reads at
  ; runtime (src/desktop/main.js) have both been correct since 2.5.0's AUMID
  ; identity fix, guarded by tests/desktop_icons.test.js and
  ; tests/windows_app_identity.test.js -- and the taskbar kept showing
  ; Electron's default icon anyway, on machines that had an older, buggy build
  ; pinned before that fix shipped. Windows Explorer caches the small
  ; (16/32/48px) icon bitmaps it draws for the taskbar and Alt-Tab, and does
  ; not reliably notice the file underneath was replaced by an upgrade -- so a
  ; provably correct binary can sit under a stale cached glyph indefinitely,
  ; with nothing in CAIRN's own code able to detect or fix it from inside the
  ; running app.
  ;
  ; `ie4uinit.exe -ClearIconCache` is the standard, Microsoft-shipped shell
  ; utility for exactly this, present on every Windows 10/11 install. This is
  ; NOT the System::Call plugin ruled out at the top of this file for
  ; 0xc0000005 access violations -- it launches an existing signed system
  ; binary via NSIS's ordinary Exec, so that failure mode does not apply here.
  ; Fire-and-forget (Exec, not ExecWait): nothing downstream depends on it
  ; finishing, and a silent unattended install (Group Policy / Intune --
  ; docs/user/ENTERPRISE_DEPLOYMENT_GUIDE.md) must never be able to hang on it.
  ;
  ; This clears the cache for the account the installer runs as. A install
  ; pushed as SYSTEM while a different user is logged in cannot reach that
  ; user's Explorer cache this way -- there is no per-machine fix for a
  ; per-user shell cache short of the System.dll broadcast this file already
  ; found unsafe. The common case -- an operator running the installer
  ; themselves, interactively, elevated via UAC -- is fully covered.
  ;
  Exec '"$SYSDIR\ie4uinit.exe" -ClearIconCache'
!macroend

;
; FULL UNINSTALL (user request: %APPDATA% survived removal)
;
; Electron's default uninstaller removes the program files and leaves userData
; behind. That is the right DEFAULT — it preserves the vault (memory, knowledge,
; audit ledger, licence) across an upgrade or reinstall, and silently destroying
; a user's accumulated knowledge base would be far worse than leaving a folder.
;
; But it must be a CHOICE, and previously there wasn't one: the data was
; unremovable except by knowing where %APPDATA% is. So ask.
;
; Defaults to NO. Uninstall prompts are clicked through quickly, and the
; destructive option should never be the accidental one.
;
!macro customUnInstall
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
      "Also delete all CAIRN data?$\r$\n$\r$\n\
This permanently removes:$\r$\n\
  •  Memory and knowledge vault$\r$\n\
  •  Decision ledger and audit history$\r$\n\
  •  Stored secrets and connector settings$\r$\n\
  •  Your licence file$\r$\n$\r$\n\
Choose No to keep your data for a future reinstall." \
      /SD IDNO IDNO KeepUserData

    ; Both the current and legacy vault locations — the app resolves either.
    RMDir /r "$APPDATA\cairn-trust-fabric"
    RMDir /r "$APPDATA\CAIRN Trust Fabric"
    RMDir /r "$LOCALAPPDATA\cairn-trust-fabric"
    DetailPrint "CAIRN user data removed."

    KeepUserData:
  ${endIf}
!macroend
