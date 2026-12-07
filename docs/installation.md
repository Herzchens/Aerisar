# Installation, recovery and troubleshooting

No release is published. Build from source and treat any real installation as a test by the maintainer.

## Build

```powershell
pnpm install --frozen-lockfile
pnpm run check
```

The artifact, `manifest.json` and `SHA256SUMS.txt` are written to `dist/release/`.

## Install

Quit Discord completely, including the tray icon. With `--allow-live` the installer refuses while a Discord process is running; it does not stop it for you.
Replace `<version>` with the installed host directory, then inspect before changing anything:

```powershell
node scripts/aerisar.mjs status --resources "$env:LOCALAPPDATA\Discord\app-<version>\resources"
```

```powershell
node scripts/aerisar.mjs install --resources "$env:LOCALAPPDATA\Discord\app-<version>\resources" --allow-live
```

Without `--allow-live` the tool refuses real Discord directories.

| Starting layout | Replaced archive                                  | Stock preserved as   |
| --------------- | ------------------------------------------------- | -------------------- |
| Stock           | `app.asar`                                        | `aerisar-stock.asar` |
| Vencord         | `_app.asar` (the wrapper `app.asar` is untouched) | `aerisar-stock.asar` |

Migration from OpenAsar is accepted only when a valid stock backup exists. Unknown layouts,
including BetterDiscord, are refused.

## Uninstall and recover

Both work even if Aerisar cannot load.

```powershell
node scripts/aerisar.mjs uninstall --resources "$env:LOCALAPPDATA\Discord\app-<version>\resources" --allow-live
```

```powershell
node scripts/aerisar.mjs recover --resources "$env:LOCALAPPDATA\Discord\app-<version>\resources" --allow-live
```

Manual fallback: copy `aerisar-stock.asar` over the replaced archive, or reinstall Discord.

Uninstall removes the Quick Start key if Aerisar still owns it; if that fails it exits with code 3 and
says so. This also happens when `DISCORD_USER_DATA_DIR` differs from when the key was written. Without `--allow-live` it never reads or writes your configuration directory (`--app-data`
selects a directory inside a fixture). Manual restoration does not: remove
`DESKTOP_TTI_UPDATE_CHECK_DEADLINE_MS` from Discord's `settings.json`.

## Using it

- Tray icon, **Aerisar** submenu: settings, Control Center, performance mode, Safe Mode, restart.
- Command line: `--aerisar-settings`, `--aerisar-safe-mode`; environment `AERISAR_SAFE_MODE=1`.
- State: `%APPDATA%\Aerisar\<channel>\` (`config.json`, crash-loop state, `diagnostics\`).

## Troubleshooting

| Symptom                                                | Check                                                                                                            |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Safe Mode is on                                        | Overview lists each reason. For a latched crash loop use the button on the Recovery page; it applies on restart. |
| OPT-001 shows `awaiting-renderer` or `compile-blocked` | The patch did not apply; the client runs stock code.                                                             |
| OPT-001 never reports `applied`                        | The module no longer matches the expected structure. This is the intended refusal.                               |
| No Aerisar tray entry                                  | Start with `--aerisar-settings`.                                                                                 |
| Aerisar disappeared after a Discord update             | Run `status` on the new version directory, then `install`.                                                       |
| Aerisar or Vencord missing after repairing the other   | Run `status`, then `install` again.                                                                              |
