# Controlled live validation

Status: stages 1, 2 and 7 have been run once, partially for stage 2; results are in
[status.md](status.md). Each run needs the maintainer's explicit authorization
naming the target installation and the stages covered.

## Preconditions

- Target: a `resources` directory the maintainer names. A copied client may still share
  `%APPDATA%\discord` and `%APPDATA%\Aerisar\<channel>` with the daily one; confirm which
  configuration it uses and back both up.
- Host version is in the supported list (currently 1.0.9271). Otherwise only Stage 1 is meaningful.
- Discord fully quit before any install or uninstall. The maintainer quits and starts it.
- Quick Start off, startup mode Standard, "Allow experimental tweaks" off, no tweak overrides.
- Artifact built from a recorded commit with `pnpm run check`; note its SHA-256.

Record hashes of everything in the target before changing it:

```powershell
Get-ChildItem -Recurse -File $resources | Get-FileHash -Algorithm SHA256 | Export-Csv "$env:TEMP\aerisar-before.csv" -NoTypeInformation
```

## Abort conditions

Stop and go to Stage 7 on: failure to start or log in, a crash or renderer reload loop, broken
voice, video, streaming, notifications or reconnection, lost hardware acceleration, or a plugin
that worked at baseline and no longer does.

## Stages

Run in order. Record pass, fail or not tested; never infer a pass.

| Stage            | Setup                                          | Check                                                                                     |
| ---------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 0 Stock baseline | No Aerisar                                     | Every check in stages 3 to 5, plus idle and in-call process memory and CPU                |
| 1 Safe Mode      | Install, start with `--aerisar-safe-mode`      | Starts, logs in, Overview lists the reason, no preload, Discord `settings.json` unchanged |
| 2 Stock preset   | Normal start, Stock preset                     | Same behavior as stage 0, tray entry and settings window work, OPT-001 `disabled`         |
| 3 Plugins        | Vencord layout (`_app.asar`), QuestUI, Orion   | Plugins load and act as at baseline; installer `status` reports the combined layout       |
| 4 Graphics       | Stage 2 setup                                  | `gpu_compositing` and `webgl2` match baseline; hardware acceleration still on             |
| 5 Media          | Stage 2 setup                                  | Voice, camera, screen share both ways, video playback, notifications, 30 minutes in tray  |
| 6 OPT-001 A/B    | Only after 1 to 5 pass; enable only this tweak | Status `applied`; activity and "now playing" UI match stock; measurements below           |
| 7 Recovery       | Uninstall                                      | Hashes equal the "before" record; Discord starts as stock                                 |

## OPT-001 measurement

Alternate A (disabled) and B (enabled) at least five times each, restarting between runs, on the
same host, account, open channel and duration. Report median and spread of renderer CPU time, heap
used and working set. If the spread covers the difference, the result is "no measured effect". Do
not claim an improvement from the Node microbenchmark.

## Recovery check

```powershell
node scripts/aerisar.mjs uninstall --resources $resources --allow-live
```

```powershell
Compare-Object (Import-Csv "$env:TEMP\aerisar-before.csv") (Get-ChildItem -Recurse -File $resources | Get-FileHash -Algorithm SHA256) -Property Path, Hash
```

No output means every file matches byte for byte and none was added or removed. Aerisar's own
state under `%APPDATA%\Aerisar` is outside this comparison and remains.
