# ADR-0004: Phase 1 Bootstrap Delegation, Transaction Journal, and Read-Only Diagnostics

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Phase 1 advances Aerisar from an observe-only scaffold to an executable runtime and compatibility layer that can inspect official Discord installation topologies offline, stage and replace target ASAR archives transactionally, guard against crash loops, persist versioned user configuration, and collect read-only process/heap diagnostics—without ever mutating live Discord installations during automated development or redistributing proprietary Discord code.

Key technical findings from inspecting official Discord Stable `1.0.9271` (Electron `44.9.3`–`44.11.5`) and Vencord's loader contract:

1. **Vencord dual-ASAR layout**: Vencord places a thin wrapper in `resources/app.asar` (`package.json` `main: "index.js"`, loading Vencord `patcher.js`) and moves stock Discord to `resources/_app.asar` (`main: "bundle.js"`). Overwriting `resources/app.asar` indiscriminately breaks Vencord; Aerisar must target `_app.asar` when Vencord is present and `app.asar` for standalone stock Discord.
2. **Electron `.asar` virtual filesystem & delegation**: Electron intercepts paths ending in `.asar`. Storing the preserved stock archive as `aerisar-stock.asar` (ending in `.asar`) allows Electron's native module loader to mount and require `aerisar-stock.asar/bundle.js` directly without unpacking proprietary bundles. Furthermore, Electron's main-process `ready` lifecycle expects synchronous entry execution on the first tick.
3. **Zero external runtime dependencies in `app.asar`**: Bundling `@electron/asar` pulls ESM `import.meta.url` and `glob`/`minimatch` into the CJS ASAR entry. Reading ASAR Pickle headers directly in pure Node (using `original-fs` when inside Electron) avoids bundling external dependencies inside `app.asar`.

## Decision

1. **Pure-Node ASAR Index Reader (`src/compatibility/asar-reader.ts`)**: Parse Chromium Pickle headers (`readAsarIndex` / `readAsarIndexSync`) with strict bounds, depth, entry-count, traversal, and prototype-pollution validation using `original-fs` in Electron and `node:fs` in Node.
2. **Fail-Closed Topology Recognition (`src/compatibility/topology.ts`)**: Explicitly distinguish `stock`, `vencord`, `aerisar`, `combined`, `openasar-migration`, and `unknown`. Refuse `unknown`, BetterDiscord markers, Vencord wrappers missing `_app.asar`, OpenAsar migrations lacking a valid stock backup, and unvalidated macOS ShipIt layouts.
3. **Same-Filesystem Transactional Installer & Independent Recovery (`src/compatibility/transactions.ts`)**:
   - Stage all replacement archives inside `<resourcesDir>/.aerisar-tx/`, acquire an exclusive PID/timestamp lockfile (`install.lock`), preserve original permissions, and distinguish `stock-baseline` (`aerisar-stock.asar`), `pre-install`, `last-known-good`, and `journal.json` phases.
   - Verify post-swap SHA-256 and ASAR structure; automatically roll back on failure.
   - Provide `recoverPendingTransaction` and `uninstallAerisar` independent of Aerisar loading, plus `reconcileHostUpdate` for Discord host updates and Vencord persistence races.
4. **Synchronous Electron First-Tick Delegation + Async Runtime (`src/bootstrap/electron-main.ts`, `phase1-bootstrap.ts`)**:
   - Guard against recursive delegation (`RECURSIVE_DELEGATION_REJECTED`) whenever a candidate stock target classifies as Aerisar/Vencord or aliases the running archive.
   - Provide `CrashLoopGuard` latching Safe Mode after repeated incomplete startups without creating restart loops, requiring explicit manual or stability-verified recovery.
   - Persist `ConfigStore` atomically to `<stateDir>/config.json` (`FileConfigPersistence`) and synchronize committed policy changes live to `TweakRegistry` via `PolicyExecutionCoordinator`.
5. **Read-Only Bounded Diagnostics (`src/diagnostics/`)**:
   - Probe Electron and Node APIs honestly (`app.getAppMetrics`, `process.getProcessMemoryInfo`, `process.getHeapStatistics`, `process.getBlinkMemoryInfo`, `process.memoryUsage`, `process.resourceUsage`, opt-in CDP/MemoryInfra).
   - Attribute processes independently by `pid` and `processGeneration` (converting Electron KiB fields to bytes), preserve explicit `unavailable` labels without fabricating native memory deltas, bound snapshots in a ring buffer, track diagnostic self-overhead, and redact all exported reports.

## Consequences

- `app.asar` (`dist/bundle/index.cjs`) executes standalone without `node_modules` and without `@electron/asar` runtime coupling.
- Both Vencord+Aerisar installation orders converge cleanly to `combined` topology and support independent uninstall.
- Live Discord directories remain strictly protected by `assertNotLiveDiscordPath` across packaging, transactions, persistence, and state guards.
