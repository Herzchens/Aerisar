# Implementation status

"Tested" means automated tests with stand-in Electron objects, fixtures or file copies.
One limited run in a real client is recorded below; everything else has not been run in Discord.

## Run in a real client

Discord 1.0.9271 (Electron 44.11.5, Windows) with Vencord, at commit `83666e0`, following
[live-validation.md](live-validation.md):

- Safe Mode start and normal start with the Stock preset: the client started and logged in, the
  settings window and process sampling worked, OPT-001 stayed disabled.
- Uninstall: every file under `resources` matched its earlier hash and none was added.
- Later runs: OPT-001 reported `applied` when enabled; Vencord, QuestUI and OrionQuests stayed
  enabled; joining and leaving voice worked with the microphone muted; another user's live stream
  rendered and kept moving for a few minutes with GPU compositing on.
- Not tested: tray entry (no Discord tray icon was visible on that machine), audio in either
  direction, camera, outgoing screen share, notifications, what the plugins actually do, memory or
  CPU against stock, OPT-001 behavior or performance (the account had no meaningful presence load).

It exposed three defects: a second launch was counted as an unrecovered startup, the exported
diagnostics report was almost entirely redacted, and GPU compositing was read before Chromium
published it. A rerun at `9dce838` in the same client showed all three fixed: the crash-loop state
was unchanged by a second launch, the report kept process measurements with no redacted keys, GPU
compositing read "yes", and uninstall was again byte-identical.
Electron 44 reports no `webgl2` status, so WebGL2 shows as not reported.

## Checked in isolated Electron 44.9.3 (Windows)

`pnpm run test:electron` with `AERISAR_ELECTRON` set to a locally provided executable (not run in CI).
A stand-in stock app and a locally served page showed: delegation, preload registration before
stock's `ready` callback, OPT-001 applied under a CSP with `unsafe-eval` and the hook removed,
settings IPC from the packaged page, tray entry, Quick Start write, process metrics, Safe Mode on
an unlisted host and one injected initialization failure. The allocation sampler, bundled apart
from the client, was driven through both modes, external debugger detach, navigation, renderer
crash, window destruction, a debugger owned by someone else and unresolved protocol commands.
None of this covers Discord's own page, CSP, tray or desktop core, nor Vencord.

## Implemented and tested

- Stock delegation from Aerisar's `app.asar`; topology detection; transactional install, uninstall and recovery.
- Atomic configuration, policy resolution, Safe Mode (flag, environment, setting, unsupported host, crash loop).
- Local settings window (Overview, Performance with the tweak inspector, Memory, Graphics,
  Startup & Updates, Privacy, Compatibility, Diagnostics, Recovery, About), compact Control Center
  and tray menu.
- Six-position performance selector, preview/apply/cancel, workload profile selection, RAM Altman gesture.
- Installer refusal while Discord is running; Quick Start restoration on uninstall.
- Redacted local diagnostics export, on-demand process metrics and per-process-generation growth
  between samples. Processes whose start time is unknown are never compared.
- Quick Start refuses a link at any ancestor of its paths (including a redirected profile), a
  missing configuration root and any target that is not a Discord `settings.json` (`unsafe-path`).
  Ownership is bound to the configuration root of the current run: a marker naming another file is
  kept and nothing is written (`restore-failed`). A link created between the check and the write is
  not defended against.
- Offline retaining-path analysis: `node scripts/retainers.mjs <file.heapsnapshot>` on a snapshot
  you captured yourself. Aerisar never captures one. It gives one shortest strong path to the
  largest instance of each type and self sizes, not dominator retained sizes; files over 500 MiB
  are refused. Identifier-like class and property names appear in the output, so review it before
  sharing.
- Limits of that analysis: it covers the V8 heap only, not GPU, media or native-module memory;
  capturing a snapshot pauses the renderer and forces a collection, so it perturbs what it measures;
  `WeakMap` entries appear as internal edges and can be reported as if they held strongly. The
  maintainer's historical snapshot of about 522 MiB cannot be processed: it exceeds Node's maximum
  string length (about 512 MiB), so raising the cap would not help. A streaming reader is deferred.

## Experimental (opt-in, effect on a real client unmeasured)

- **OPT-001**: batch copy-on-write for `NowPlayingStore`. Needs "Allow experimental tweaks".
- **Quick Start**: sets the stock splash screen's update-check deadline. No gain is expected when
  update checks succeed.

## Blocked

- **Allocation sampling in the client**: voice, streaming and other protected activities cannot be
  established as inactive, so the sampler is not wired in. Its lifecycle is bounded by deadlines,
  except that Electron's synchronous `attach()` cannot be timed out. It would report allocation
  sites still holding memory, or all sampled allocations as a churn indicator; neither is a
  retaining path.
- **Privacy request filtering**: Electron keeps one `webRequest` listener and cannot report existing
  ones, so safe composition cannot be established. Aerisar leaves requests alone. Vencord NoTrack
  is only reported.
- **Automatic re-installation after a host update**: a new host version is untested by definition,
  and the transaction engine cannot run to completion during quit. Run the installer again.
- **Skip Updater**: stock offers no safe switch. It requires replacing more of the bootstrap and a new ADR.
- **Settings category inside Discord's own settings**: no verified, stable injection contract.
  The local window and tray are used instead.

## Deferred, not implemented

- Typing-indicator privacy, and any behavior that distinguishes Strict from Enhanced.
- ETF handling (OPT-003), OPT-004, OPT-005, message-cache governance.
- Governor actions. The governor only classifies activity; only audible playback is detected.
- Verified performance tweaks. Presets above Stock currently enable only local diagnostics, so
  workload profiles and RAM Altman change no client behavior.
- The memory and governor stage is not complete.
