# Compatibility and failure behavior

## Matrix

| Item                                                 | State                                                    |
| ---------------------------------------------------- | -------------------------------------------------------- |
| Windows, Discord Stable `1.0.9271` (Electron 44.9.3) | Targeted; archive layout inspected on copies; not run    |
| Same host with Vencord                               | Install and uninstall tested on copied archives; not run |
| Other Windows host versions, PTB, Canary             | Aerisar starts in Safe Mode                              |
| macOS, Linux                                         | Not validated                                            |
| OpenAsar migration                                   | Fixture tests only                                       |
| BetterDiscord, unknown layouts                       | Refused by the installer                                 |

The manifest's `supportedDiscordHosts` list controls the version gate. The `supportedElectronRange`
in the manifest is broad and is not evidence of testing across that range.

## Failure behavior

| Failure                                   | Result                                                 |
| ----------------------------------------- | ------------------------------------------------------ |
| Aerisar initialization throws             | Logged; stock startup continues                        |
| Stock archive missing or invalid          | Error dialog and quit; restore the backup or reinstall |
| Unsupported host version                  | Safe Mode                                              |
| Three incomplete startups within 120 s    | Latched Safe Mode until reset by the user              |
| Invalid or corrupt configuration          | Stock defaults                                         |
| Configuration path rejected               | Safe Mode with defaults                                |
| Unreadable Discord `settings.json`        | Left untouched; failed restoration is reported         |
| Unknown release channel                   | Safe Mode; no settings file is touched                 |
| Patch fingerprint mismatch or CSP refusal | Original module runs                                   |
| Install interrupted or verification fails | Roll back, or `recover`                                |
| Discord host update                       | New version runs without Aerisar                       |
| Installer run while Discord is running    | Refused with `--allow-live`                            |

Safe Mode turns off OPT-001 and Quick Start. The settings UI and tray entry stay active.
