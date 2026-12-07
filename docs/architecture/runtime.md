# Runtime architecture

## Boot

1. `src/main/entry.ts` locates the preserved stock archive.
2. `runtime.ts` reads host version and configuration, decides Safe Mode and installs host hooks.
3. `boot.ts` delegates synchronously to stock, keeping `app.name` and `require.main` as stock expects.

Behind Vencord, Aerisar sits in `_app.asar`, which Vencord loads as stock.

## Host integrations

- `startup.ts`: owns one key in Discord's `settings.json`, tracked by a marker file.
- No `webRequest` hook and no write to other host versions.
- `rollback.ts`: records Electron registrations; if initialization fails they are removed before
  `ready` and Aerisar's Quick Start key is withdrawn. A failed launch still counts toward the
  crash-loop guard. A failed undo step does not stop the others or delegation.
- Quick Start ownership records the exact settings file that was written.
- `ui.ts`: wraps `Menu.buildFromTemplate` for the tray; IPC is accepted only from its own windows
  at the exact packaged page URL, top frame.

## Renderer patch

The preload is registered only when OPT-001 is enabled. It runs in the main world before page
scripts, intercepts the webpack module table, chains any existing interceptor, and transforms only
a factory whose structure matches exactly. It compiles under the page's CSP and leaves the original
factory in place on any refusal. The hook is removed after a match, or on page `load` without one.

## Other modules

`src/compatibility/` (archives, topology, transactions, crash loop), `src/config/`,
`src/registry/`, `src/settings/`, `src/governor/` (observe only), `src/diagnostics/`.
