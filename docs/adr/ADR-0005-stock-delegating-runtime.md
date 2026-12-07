# ADR-0005: Stock-delegating runtime and explicit live installation

- **Status:** Proposed (maintainer review)
- **Date:** 2026-12-07

## Context

ADR-0002 and ADR-0004 kept the artifact fixture-only and rejected every live Discord path.
A usable artifact needs a runtime and a way for its owner to install it.

## Decision

1. Aerisar replaces one archive and delegates to the preserved stock archive. It does not
   reimplement the stock bootstrap or updater.
2. Transaction functions take `allowLiveHost`, default `false`. Only the CLI flag `--allow-live`
   sets it. Release directory and state path guards are unchanged.
3. Optional behavior hooks stock: tray template wrapping and one preload. Aerisar does not hook
   `webRequest` or modify other host versions.
4. Settings live in a local window instead of Discord's settings screen.

## Consequences

- Skip Updater cannot be offered.
- The live-path guard can now be overridden by an explicit flag. This relaxes ADR-0004.
- Automated development and CI still operate only on fixtures.
