# Wizard walk

Walk the installer and the first-run Setup wizard on a genuinely clean Windows
machine, looking at every screen a person meets.

**This is the highest-yield test this project has.** Its first run (2026-09-18)
found a shipped blocker that ended first-run setup in 2.10.2, a silent egress
under-report and four in-product claims defects. Its second (2026-09-20, against
2.10.7) found Model Fleet stating *"Every installed model runs in graphics
memory"* directly beneath its own *"Graphics memory: not established"*.
`scripts/clean-install-test.ps1` installs with `/S`, so no screen a person sees is
verified anywhere else.

It lives here because it was lost once. The 2026-09-18 tooling sat in
`scratch/`, which is gitignored, and had to be rewritten from nothing.
`scripts/` is not in `electron-builder.json`'s `files`, so none of this ships.

## Run it

```bash
npm run build:win          # or use an existing build
npm run walk:wizard        # refuses a build that is behind the tree
npm run walk:wizard -- -AllowStale   # walk an already-released build on purpose
```

`start.ps1` renders `wizard-walk.wsb.template` into a fresh
`scratch/clean-install/<timestamp>-wizard/` and launches Windows Sandbox.
`run-in-sandbox.ps1` records the clean baseline and opens the installer **with its
UI** (no `/S`). Everything after that is driven from the host.

## Drive it

Bring the sandbox window to the front first, then:

```powershell
.\drive.ps1 -Action capture -Out <run dir>\01.png
.\drive.ps1 -Action crop -Text <run dir>\01.png -Out <run dir>\01-crop.png -X 760 -Y 360 -W 500 -H 390
.\drive.ps1 -Action click -X 1135 -Y 732
.\drive.ps1 -Action type -Text 'hello'
```

Coordinates are **client** coordinates: read them straight off a capture.

## Three things that cost time to learn

**`PrintWindow`, not `CopyFromScreen`.** The sandbox renders through DirectX and
`CopyFromScreen` returns a stale frame: three captures minutes apart hashed
identically while the guest was live. Every capture prints its clock time and
content hash together so a stale frame is visible rather than inferred.

**A correct screenshot is not evidence a click will land.** `PrintWindow` renders
a window even when another covers it, and `ClientToScreen` maps correctly
regardless of focus, so the screenshots were live and right while the sandbox sat
behind the operator's browser. Two clicks meant for the installer landed in
Chrome. `drive.ps1` now checks `WindowFromPoint` against the sandbox handle and
**refuses** a click it would not deliver to the sandbox.

**Clicking and typing need different guards.** A click does not require the
sandbox to be the foreground window: clicking a visible, unfocused window is how
a person focuses it, and `WindowFromPoint` already proves nothing else can
receive it. Keystrokes go to the foreground window wherever the mouse is, so
`type` and `key` refuse unless the sandbox is foreground. Windows blocks
`SetForegroundWindow` from a background process, even with `AttachThreadInput`,
and it is right to: ask the operator to click the sandbox rather than fight them
for their own desktop.

**A click that seems to do nothing: read `probe.txt` before calling it a
defect.** On the 2.10.13 walk the final Launch button seemed to need two clicks.
Re-walked the same build with the guest probe: one click, and a new CAIRN
process appeared 1.5 s later (the relaunch delay), main interface two seconds
after that. `run-in-sandbox.ps1` writes `C:\out\probe.txt` (in the run
directory): the guest's foreground window, CAIRN's process start times and the
guest's pointer, one line per change. A relaunch is a new start time whatever the
capture shows, and a pointer that is not where the host clicked means the input
was lost in delivery, not in the page. Also: a static screen hashes identically
across captures, so identical hashes alone do not mean a stale frame. The main
interface repaints every second, so after a successful launch they change.

**The host has ONE cursor, and the operator may be using it.** On the 2.10.14 walk
the very first click (Install) did nothing, and the probe showed why: the guest
pointer swept across the desktop to the right edge while the click was sent, and
the guest's foreground became `Program Manager` — the click landed on the
desktop. `mouse_event` presses wherever the cursor IS. `drive.ps1` now reads the
cursor back before pressing and refuses if it has moved ("Someone else is moving
the mouse. Nothing was clicked."), and after releasing it exits 3 if the cursor
moved during the click. It refused once more on the same walk, correctly. The
2.10.13 "second click" was probably the same thing; nothing recorded it then.
Ask the operator to leave the mouse alone for the walk, or expect refusals.
Guest coordinates are client coordinates less the 32 px sandbox title bar.

## The sandbox is not a baseline

**It has no internet access and no GPU** (the operator, 2026-09-28), and 8 GB of
memory. So model downloads fail, Ollama is missing, the accelerator reads "None",
the hardware grade is Tier C, and the CPU may report no name. Those describe the
sandbox. They are never findings about CAIRN's capability or performance, and
never a picture of what a user's machine will show. Use a walk for what each
screen **says**, and whether a flow **completes**, under exactly those conditions.
Performance is measured on the host with `validation/` in the distribution repo.

**Every assessment or conclusion drawn from a walk states these limits**
(the operator, 2026-09-29: "this is not representative of actual systems running
CAIRN. Ensure this is known and managed in any assessments/conclusions"). That
means the handover section, the release notes, a claims-register row and any
report that cites a walk, not only this file. `start.ps1` prints them and
`run-in-sandbox.ps1` writes them at the top of `log.txt`, so the evidence carries
its own conditions.

| A walk CAN establish | A walk CANNOT establish |
| --- | --- |
| What each screen says, and whether screens agree with each other | Anything about a machine with internet access or a GPU |
| Whether install, first-run setup and launch complete | Whether model downloads work, or how fast |
| The offline / no-Ollama / no-GPU branches, which it always takes | The online, Ollama-present or GPU branches, which it never takes |
| That a fix renders in the installed build | Performance, capability, or hardware detection on real hardware |

The branches in the right-hand column are the ones most users take. Nothing in
this project exercises them on a clean machine yet; say so rather than let a
walk's pass stand in for them.

## Check on every walk

Each of these was a finding once.

- Does setup complete with the **name field left blank**?
- Does the hardware strip show real values, or `null`?
- In Offline Mode, does step 4 claim Gemini did the work?
- Does any screen state an absolute the register would refuse, or contradict
  another screen's measurement? `check:ui` gates strings against `docs/CLAIMS.md`.
  **Nothing gates one panel against another**, and that is where the 2.10.7 walk
  found its defect.
