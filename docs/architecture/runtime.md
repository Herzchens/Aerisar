# Runtime architecture

## Boot

1. `src/main/entry.ts` locates the preserved stock archive.
2. `runtime.ts` reads host version and configuration, decides Safe Mode and installs host hooks.
3. `boot.ts` delegates synchronously to stock, keeping `app.name` and `require.main` as stock expects.

Behind Vencord, Aerisar sits in `_app.asar`, which Vencord loads as stock.

## Host integrations

- `startup.ts`: owns one key in Discord's `settings.json`, tracked by a marker file.
- `privacy.ts`: composes with the desktop core's single `webRequest.onBeforeRequest` listener.
- `persist.ts`: on quit, preserves stock and then installs into a newer host version.
- `ui.ts`: wraps `Menu.buildFromTemplate` for the tray; IPC is accepted only from its own windows
  at the exact packaged page URL, top frame.

## Renderer patch

The preload is registered only when OPT-001 is enabled. It runs in the main world before page
scripts, intercepts the webpack module table, chains any existing interceptor, and transforms only
a factory whose structure matches exactly. It compiles under the page's CSP and leaves the original
factory in place on any refusal.

## Other modules

`src/compatibility/` (archives, topology, transactions, crash loop), `src/config/`,
`src/registry/`, `src/settings/`, `src/governor/` (observe only), `src/diagnostics/`.
