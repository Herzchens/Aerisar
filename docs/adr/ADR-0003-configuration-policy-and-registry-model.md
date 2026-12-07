# ADR-0003: Configuration Schema, Preset Policy Precedence, and Typed Tweak Registry

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Aerisar exposes layered controls—Safe Mode, a six-detent performance slider (`Stock` through `Extreme`), a hidden memory-first `RAM Altman` preset, workload profiles, startup/privacy modes, and per-tweak overrides—while enforcing strict safety invariants:

- Experimental and research-only items must never activate silently, even at `Extreme` or `RAM Altman`.
- Protected client activities (voice, streaming, video, media, notifications, Gateway heartbeat, QuestUI/OrionQuests) must never be degraded.
- UI controls (Settings and Control Center popup) must share a single authoritative configuration store with draft/preview/apply/cancel semantics so dragging sliders never applies partial state.

## Decision

1. Maintain a single authoritative `ConfigStore` (`CONFIG_SCHEMA_VERSION = 1`) with explicit boundary validation (rejecting prototype-pollution keys, invalid enums, and unlocking inconsistencies) and safe fallback to `DEFAULT_CONFIG_V1`.
2. Model policy resolution (`resolvePolicy`) as a pure, deterministic function over `(config, registry, runtimeCapabilities, protectedActivities)` using strict precedence:
   1. **Safe Mode** forces all optional tweaks disabled (`disabled-safe-mode`).
   2. **Evidence Maturity & Capability Gate**: `not-implemented` and `research` items, or items failing platform/host/capability checks, cannot activate regardless of preset or override.
   3. **Experimental Gate**: `experimental` items require explicit `allowExperimental: true`.
   4. **Protected Activity Guard**: active protected workloads block tweaks marked sensitive to them.
   5. **Prerequisite & Conflict Resolution**: unsatisfied prerequisites or active conflicts block activation fail-closed.
   6. **Explicit Per-Tweak Overrides**: `disabled` always prevents activation; `enabled` activates only if gates 1–5 pass.
   7. **Selected Preset & Workload Policy**: activates eligible verified items matching the preset/workload.
3. Implement the `RAM Altman` unlock as a pure state machine (`RamAltmanGestureTracker`) requiring three complete deliberate user sweeps from `extreme` to `stock`, resetting on leaving the selector, pointer cancellation, invalid sequence, or programmatic hydration.
4. Separate `evidenceMaturity` (`not-implemented | research | experimental | verified-stable`) from `effectiveState` in the typed `TweakRegistry`, ensuring Phase 0 ships solely observe-only/no-op baselines and explicitly marked research/unavailable candidates.

## Consequences

- Renderer or UI inputs cannot bypass main-process/policy validation gates.
- No fabricated RAM/CPU savings or cargo-cult tweaks can sneak into presets.
- Future phases can plug real verified probes and patches into existing contract boundaries with full differential and rollback coverage.
