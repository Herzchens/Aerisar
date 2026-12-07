# Aerisar

**Lightweight by design. Reliable by default.**

Aerisar is an independently developed performance, resource optimization, privacy, and reliability engine for the official Discord Desktop client, inspired by [OpenAsar](https://github.com/GooseMod/OpenAsar).

> [!WARNING]
> **Alpha, not yet run inside Discord.** The runtime has only been exercised by automated tests
> against stand-in Electron objects and copies of installation archives. Nothing has been released.
> See [implementation status](docs/status.md) before installing.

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
- `pnpm run build` — bundle the main, preload and settings UI files into `dist/bundle/`
- `pnpm run test` — execute unit, integration, fault-injection, and security tests using `node --test`
- `pnpm run package:fixture` — build and verify `dist/release/app.asar`, `manifest.json`, and `SHA256SUMS.txt`

## Documentation

- [Implementation status](docs/status.md) — implemented, experimental, blocked and deferred
- [Installation, recovery and troubleshooting](docs/installation.md)
- [Compatibility and failure behavior](docs/compatibility.md)
- [Runtime architecture](docs/architecture/runtime.md) and [foundation modules](docs/architecture/phase-0-foundation.md)
- [Release channels](docs/release-policy.md) and [benchmark methodology](docs/benchmarks.md)
- [ADRs](docs/adr/)
- [AGENTS.md](AGENTS.md), [CREDITS.md](CREDITS.md), [NOTICE](NOTICE)

## License

Licensed under [AGPL-3.0-only](LICENSE).

Copyright (c) 2026 Itztli Herzchen (Herzchens)
