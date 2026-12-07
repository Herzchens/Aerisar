# ADR-0002: ASAR Packaging Boundary and Stock-Equivalent Phase 0 Bootstrap

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Aerisar distributes as an OpenAsar-style `app.asar` replacement executed inside the official Discord Desktop Electron runtime. At the same time:

- End-user installations must not require Node.js or `pnpm` on the host machine.
- Proprietary Discord bundles, private user data, and development-only handoff artifacts must never be included in repository commits or packaged archives.
- Phase 0 must verify the packaging, checksum, manifest, and no-op bootstrap contract purely in isolated fixtures without modifying any live Discord installation.

## Decision

1. Bundle the runtime entry (`src/bootstrap/fixture-entry.ts`) with `esbuild` into a self-contained CommonJS file (`dist/bundle/index.cjs`) targeting the embedded Electron Node runtime, with zero external `node_modules` dependencies inside `app.asar`.
2. Package `app.asar` using `@electron/asar` `createPackageFromStreams` with lexicographically sorted POSIX archive paths and fixed `0o644` file mode metadata so archive layout is deterministic across Windows and Linux build hosts.
3. Enforce a strict allowlist during staging (`package.json`, `index.js`, `LICENSE`, `NOTICE`, `CREDITS.md`, `aerisar-manifest.json`), rejecting path traversal, symlinks, `node_modules`, private files, and unrecognized extensions.
4. Emit companion integrity artifacts (`manifest.json` and `SHA256SUMS.txt`) alongside `app.asar` in `dist/release/` and verify extraction + hash integrity in automated integration tests.
5. Keep the Phase 0 bootstrap entry strictly observe-only and stock-equivalent: no Electron binary patching, no live Discord filesystem mutation, and no runtime Webpack/host monkey-patching.

## Consequences

- Releases and CI fixtures are verifiable end-to-end without touching live Discord directories.
- Cross-OS builds avoid POSIX/Windows permission bit drift in ASAR headers.
- Subsequent phases (Phase 1 bootstrap delegation and installation transactions) build on a tested packaging and integrity boundary.
