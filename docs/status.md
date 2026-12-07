# Implementation status

"Tested" means automated tests with stand-in Electron objects, fixtures or file copies.
**Aerisar has not been run inside a Discord client.**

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
- Quick Start refuses linked paths and settings targets that are not a Discord `settings.json`
  (`unsafe-path`). A link created between the check and the write is not defended against.
- Offline retaining-path analysis: `node scripts/retainers.mjs <file.heapsnapshot>` on a snapshot
  you captured yourself. Aerisar never captures one. It gives one shortest strong path to the
  largest instance of each type and self sizes, not dominator retained sizes; files over 500 MiB
  are refused. Identifier-like class and property names appear in the output, so review it before
  sharing.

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
