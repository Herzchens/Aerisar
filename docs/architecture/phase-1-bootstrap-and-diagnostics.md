# Phase 1 Architecture: Bootstrap, Compatibility, Transactions, and Diagnostics

Phase 1 adds offline topology classification, compatibility probing, same-filesystem transactional install/rollback/uninstall, crash-loop safe mode, disk-backed configuration synchronization, synchronous Electron first-tick delegation, and bounded read-only diagnostics.

## New and Extended Modules

- `src/compatibility/`
  - `path-guards.ts` — Shared live-Discord path protection, canonical directory resolution, and symlink/junction traversal rejection.
  - `asar-reader.ts` — Zero-dependency sync/async ASAR Pickle header parser and bounded entry extractor (`original-fs` aware).
  - `release-verifier.ts` — Pure-Node verification of `app.asar`, `manifest.json`, and `SHA256SUMS.txt`.
  - `topology.ts` — Recognition of `stock`, `vencord`, `aerisar`, `combined`, `openasar-migration`, and `unknown` layouts, `build_info.json`, `bootstrap/manifest.json`, and backup status.
  - `probe.ts` — Semver range checking (`satisfiesElectronRange`), offline/runtime `desktopCore.startup` contract probes, and GPU capability probing (`probeRuntimeCapabilities`).
  - `transactions.ts` — Exclusive lockfile, same-filesystem staging in `.aerisar-tx/`, explicit backup roles (`stock-baseline`, `pre-install`, `last-known-good`), journaled atomic swap, post-install verification, rollback, `recoverPendingTransaction`, `uninstallAerisar`, and `reconcileHostUpdate`.
  - `crash-loop.ts` — `CrashLoopGuard` tracking incomplete startups within a bounded time window, latching Safe Mode without restart loops, and requiring explicit recovery.
- `src/config/`
  - `persistence.ts` — Atomic `FileConfigPersistence` (`openSync`/`fsyncSync`/`renameSync`) with symlink checks and fallback to stock defaults.
  - `coordinator.ts` — `PolicyExecutionCoordinator` wiring `ConfigStore` commits, forced Safe Mode, protected activity changes, and restart-required tracking directly to `TweakRegistry`.
- `src/diagnostics/`
  - `probes.ts` — Capability probes for Electron/Node memory, CPU, heap, and opt-in tracing APIs.
  - `collector.ts` — Bounded `DiagnosticsCollector` ring buffer with per-PID/generation role attribution, explicit units/unavailability markers, and self-overhead measurements.
  - `exporter.ts` — Structural local export (`exportSanitizedDiagnosticsReport`) passed through `redactValue` and verified free of tokens and personal home paths.
- `src/bootstrap/`
  - `delegation.ts` — Stock ASAR target validation, recursive-delegation guard, `app.setAppPath`, and entry loading.
  - `electron-main.ts` — Synchronous first-tick Electron main-process bootstrap (`runElectronMainBootstrap`) preserving `'ready'` registration timing.
  - `phase1-bootstrap.ts` — Full async Phase 1 runtime initialization (`bootPhase1`) integrating probes, crash-loop Safe Mode, config hydration, `ConfigStore`↔`TweakRegistry` coordination, diagnostics, and optional delegation.
  - `fixture-entry.ts` — Exports Phase 0 and Phase 1 runtime APIs and auto-boots only when loaded directly as Electron's main browser process entrypoint.
