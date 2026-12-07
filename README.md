# Aerisar

**Lightweight by design. Reliable by default.**

Aerisar is an independently developed performance, resource optimization, privacy, and reliability engine for the official Discord Desktop client, inspired by [OpenAsar](https://github.com/GooseMod/OpenAsar).

> [!WARNING]
> **Offline development checkpoint — not installable**
> Aerisar includes the engineering foundation and unverified offline compatibility, diagnostics, settings and optimization implementation. Native Discord integration and release verification remain pending. **Do not install the ASAR fixture into a live Discord client.**

## Design Principles

- **Preserve the official runtime**: Keeps Discord's official Electron/Chromium binary, native modules, voice/streaming, notifications, QuestUI/OrionQuests, and hardware acceleration intact.
- **Fail closed, stock-equivalent fallback**: Unknown installation topologies, unverified experiments, or failing capability probes fall back cleanly to stock behavior.
- **No Cargo-Cult Tweaks**: Rejects periodic forced GC, `EmptyWorkingSet` trimming, indiscriminate cache purges, arbitrary heap limits, and blanket telemetry-domain blocking.
- **Zero Aerisar Telemetry**: All diagnostics stay local, bounded, and redacted.

## Toolchain and Prerequisites

- **Node.js**: `24.x` (pinned in [`.node-version`](.node-version))
- **Package Manager**: `pnpm@12.26.0` (with frozen lockfile in CI)
- **Compiler & Bundler**: `typescript@7.0.2` (`tsc --noEmit` native typecheck) + `esbuild@0.28.2` (CJS bundle target for embedded Electron)
- **Lint & Format**: `oxlint@1.96.0` + `oxfmt@0.81.0`
- **Packaging**: `@electron/asar@4.3.4`

## Quick Start (Local Development & Fixtures)

```powershell
pnpm install --frozen-lockfile
pnpm run check
```

Individual commands:

- `pnpm run format:check` — verify formatting with `oxfmt`
- `pnpm run lint` — run strict static checks with `oxlint`
- `pnpm run typecheck` — run strict TypeScript 7.0.2 checking (`tsc --noEmit`)
- `pnpm run verify:hygiene` — validate dependency pinning, action SHA pins, and repository hygiene
- `pnpm run build` — bundle the Phase 0 no-op CJS bootstrap fixture via `esbuild` into `dist/bundle/`
- `pnpm run test` — execute unit, integration, and security tests using `node --test`
- `pnpm run package:fixture` — build and verify the isolated `dist/release/app.asar`, `manifest.json`, and `SHA256SUMS.txt`

## Documentation

- [AGENTS.md](AGENTS.md) — repository engineering rules
- [Phase 0 Architecture](docs/architecture/phase-0-foundation.md)
- [Implementation checkpoint](docs/architecture/implementation-status.md)
- [ADRs](docs/adr/) — toolchain, ASAR packaging boundary, and config/policy resolution decisions
- [CREDITS.md](CREDITS.md) and [NOTICE](NOTICE) — attributions and non-affiliation notice

## License

Licensed under [AGPL-3.0-only](LICENSE).

Copyright (c) 2026 Itztli Herzchen (Herzchens)
