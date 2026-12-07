# Foundation modules

Historical Phase 0 description. The shipped entry point is described in [runtime.md](runtime.md).

Phase 0 establishes Aerisar's foundational contracts, validation boundaries, redaction logging, configuration/policy engine, minimal no-op tweak registry, and isolated ASAR packaging pipeline.

## Module Layout

- `src/contracts/`
  - `result.ts` — Explicit `Result<T, E>` discriminated union, safe `tryCatch`/`tryCatchAsync`, and exhaustive `assertNever`.
  - `errors.ts` — Structured `AerisarError` codes and sanitized error formatting.
  - `runtime.ts` — Subsystem matrix (`DEFAULT_SUBSYSTEM_MATRIX`), runtime roles, installation topology kinds, capability descriptors, and protected activity guards.
  - `ipc.ts` — Allowlisted IPC channel descriptors, sender authorization context validation, and prototype-pollution / payload boundary checks.
- `src/logging/`
  - `redactor.ts` — Deterministic recursive sanitizer stripping Discord tokens, auth headers, private keys, email addresses, personal home directory paths, sensitive keys, and overly deep/circular structures.
  - `logger.ts` — Bounded `RingBufferLogger` retaining sanitized entries in memory without external telemetry or raw payload retention.
- `src/registry/`
  - `types.ts` — Typed tweak definitions separating `EvidenceMaturity`, requested override, and `TweakEffectiveState`.
  - `builtin-tweaks.ts` — Minimal Phase 0 observe-only baselines and honest research/unavailable entries (`OPT-001`, `OPT-003`, `OPT-004`, `OPT-005`, etc.).
  - `registry.ts` — `TweakRegistry` enforcing unique IDs, prerequisite/conflict graph integrity (including cycle detection), search/filtering, and fault-isolated apply/rollback execution.
- `src/config/`
  - `schema.ts` — Versioned `AerisarConfigV1` schema, strict boundary parser, migration hook, and invalid-config fallback.
  - `ram-altman.ts` — Deterministic three-sweep (`extreme -> stock`) unlock state machine (`RamAltmanGestureTracker`).
  - `resolver.ts` — Pure policy precedence resolver (`resolvePolicy`) and derived `Custom` detection.
  - `store.ts` — Single authoritative `ConfigStore` supporting draft, preview, apply, cancel, reset-to-preset, and atomic persistence adapter hooks.
- `src/packaging/`
  - `checksums.ts` — Safe `SHA256SUMS.txt` formatting, parsing, path-traversal checks, and verification.
  - `manifest.ts` — Release `manifest.json` creation and schema validation.
  - `asar-packager.ts` — Deterministic `@electron/asar` stream-based staging, build, extraction verification, and integrity output.
- `src/bootstrap/fixture-entry.ts`
  - Standalone CJS-bundleable Phase 0 fixture entry initializing logger, config store, registry, and policy resolution in observe-only mode with zero live Discord dependency.

## Verification Pipeline

`pnpm run check` executes:

1. `oxfmt --check`
2. `oxlint` (`--deny-warnings` semantics via strict config)
3. `tsc --noEmit` (`typescript@7.0.2`)
4. `node scripts/verify-hygiene.mjs`
5. `node scripts/build.mjs` (`esbuild` CJS bundle)
6. `node --test` (unit, security, and integration tests)
7. `node scripts/package-asar.mjs` (isolated `dist/release/app.asar` + `manifest.json` + `SHA256SUMS.txt` verification)
