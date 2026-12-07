import { PERFORMANCE_MODES } from '../config/modes.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import {
  HOST_TOPOLOGY_KINDS,
  PROTECTED_ACTIVITIES,
  SUPPORTED_PLATFORMS,
} from '../contracts/runtime.ts';
import type { TweakDefinition, TweakExecutionContext } from './types.ts';

function noopBaseline(ctx: TweakExecutionContext): ReturnType<TweakDefinition['apply']> {
  if (!ctx.dryRun) {
    ctx.logger.debug('registry', 'Executed baseline contract');
  }
  return ok(undefined);
}

function unavailableHandler(id: string): TweakDefinition['apply'] {
  return () =>
    err(
      createAerisarError(
        'TWEAK_UNAVAILABLE',
        `Tweak "${id}" is not implemented for execution in Phase 1`,
      ),
    );
}

export interface Phase1TweakHooks {
  readonly onCoreActivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onCoreDeactivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onBootActivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onBootDeactivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onGpuActivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onGpuDeactivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onPrivacyActivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onPrivacyDeactivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onDiagnosticsActivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
  readonly onDiagnosticsDeactivate?: (ctx: TweakExecutionContext) => Result<void, AerisarError>;
}

const KNOWN_SAFE_TOPOLOGIES = HOST_TOPOLOGY_KINDS.filter((t) => t !== 'unknown');

export const PHASE0_BUILTIN_TWEAKS: readonly TweakDefinition[] = [
  {
    id: 'CORE-000',
    category: 'compatibility-recovery',
    title: 'Stock-equivalent bootstrap contract',
    description:
      'Preserves official Electron and Discord desktop core behavior; fails closed on unknown topology.',
    maturity: 'verified-stable',
    baselineStockEquivalent: true,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    structuralFingerprintNote: 'Phase 0 observe-only baseline; live bootstrap deferred to Phase 1.',
    prerequisites: [],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: false,
    defaultPresets: [...PERFORMANCE_MODES, 'ram-altman'],
    memoryFirstEligible: false,
    rollbackNote: 'Always safe; reverts immediately to unmodified stock startup.',
    expectedEffect: 'Zero behavior change; establishes topology safety boundary.',
    apply: noopBaseline,
    revert: noopBaseline,
  },
  {
    id: 'BOOT-001',
    category: 'startup-updates',
    title: 'Standard startup and updater path',
    description:
      'Maintains native Discord startup and host update checks without skipping integrity or repair steps.',
    maturity: 'verified-stable',
    baselineStockEquivalent: true,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: true,
    defaultPresets: [...PERFORMANCE_MODES, 'ram-altman'],
    memoryFirstEligible: false,
    rollbackNote: 'Immediate fallback to stock startup sequence.',
    expectedEffect: 'Stock-equivalent startup reliability.',
    apply: noopBaseline,
    revert: noopBaseline,
  },
  {
    id: 'GPU-001',
    category: 'rendering-gpu',
    title: 'Stock GPU capability preservation',
    description:
      'Preserves stock Chromium GPU flags and hardware acceleration without forcing unsupported workarounds.',
    maturity: 'verified-stable',
    baselineStockEquivalent: true,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: true,
    defaultPresets: [...PERFORMANCE_MODES, 'ram-altman'],
    memoryFirstEligible: false,
    rollbackNote: 'No flag overrides applied; always matches stock GPUSettings.',
    expectedEffect: 'Protects WebGL2, QuestUI Ultra, and hardware video decode/encode.',
    apply: noopBaseline,
    revert: noopBaseline,
  },
  {
    id: 'PRIV-001',
    category: 'privacy',
    title: 'Zero-Aerisar-telemetry local baseline',
    description:
      'Enforces local-only redacted logging with zero outbound Aerisar telemetry while preserving stock Discord calls.',
    maturity: 'verified-stable',
    baselineStockEquivalent: true,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: false,
    defaultPresets: [...PERFORMANCE_MODES, 'ram-altman'],
    memoryFirstEligible: false,
    rollbackNote: 'Local logging can be cleared or disabled without affecting client state.',
    expectedEffect: 'Prevents sensitive token, credential, and home-path leakage in local logs.',
    apply: noopBaseline,
    revert: noopBaseline,
  },
  {
    id: 'DIAG-001',
    category: 'diagnostics',
    title: 'Bounded redacted diagnostics contract',
    description:
      'Records bounded in-memory policy and capability metadata for local inspection without raw event payloads.',
    maturity: 'verified-stable',
    baselineStockEquivalent: false,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    prerequisites: ['CORE-000', 'PRIV-001'],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: false,
    defaultPresets: ['efficiency', 'balanced', 'performance', 'extreme', 'ram-altman'],
    memoryFirstEligible: false,
    rollbackNote: 'Clears bounded diagnostic ring buffer on disable.',
    expectedEffect: 'Negligible memory overhead; enables local inspection of active policy gates.',
    apply: noopBaseline,
    revert: noopBaseline,
  },
  {
    id: 'OPT-001',
    category: 'webpack-runtime',
    title: 'NowPlayingStore batch copy-on-write',
    description:
      'Experimental candidate to reduce redundant outer map copies during presence batches while preserving exact semantics.',
    maturity: 'experimental',
    implemented: false,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    historicalModuleId: '783592',
    structuralFingerprintNote:
      'Requires structural AST/shape verification and differential equivalence pass (Phase 3); never matched by module ID alone.',
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: false,
    defaultPresets: [],
    memoryFirstEligible: false,
    rollbackNote: 'Disabled by default; falls back to original store handler.',
    expectedEffect: 'Pending Phase 3 differential tests and controlled live A/B verification.',
    apply: unavailableHandler('OPT-001'),
    revert: noopBaseline,
  },
  {
    id: 'OPT-003',
    category: 'network-gateway',
    title: 'ETF allocation investigation',
    description:
      'Research candidate evaluating GatewaySocket ETF decoder buffer allocations without modifying packet or event semantics.',
    maturity: 'not-implemented',
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    historicalModuleId: '890662',
    structuralFingerprintNote:
      'Deferred pending fresh DevTools-free allocation churn evidence (Phase 3).',
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: ['gatewayHeartbeat'],
    restartRequired: false,
    defaultPresets: [],
    memoryFirstEligible: false,
    rollbackNote: 'Not implemented; unavailable.',
    expectedEffect: 'Research tracking entry only.',
    apply: unavailableHandler('OPT-003'),
    revert: noopBaseline,
  },
  {
    id: 'OPT-004',
    category: 'memory-cache',
    title: 'Native message cache attribution',
    description:
      'Planned read-only diagnostics attributing ChannelMessages registry cardinality and retained ownership prior to any eviction design.',
    maturity: 'research',
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    historicalModuleId: '755364',
    structuralFingerprintNote: 'Read-only attribution planned in Phase 4; no cache eviction.',
    prerequisites: ['CORE-000', 'DIAG-001'],
    conflictsWith: [],
    protectedByActivities: [],
    restartRequired: false,
    defaultPresets: [],
    memoryFirstEligible: false,
    rollbackNote: 'Read-only research entry; cannot mutate client state.',
    expectedEffect: 'Diagnostics attribution only once implemented in Phase 4.',
    apply: unavailableHandler('OPT-004'),
    revert: noopBaseline,
  },
  {
    id: 'OPT-005',
    category: 'memory-cache',
    title: 'Media resource lifecycle audit',
    description:
      'Research candidate to release verified abandoned media/object URL resources only after lifecycle ownership ends.',
    maturity: 'research',
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: ['voice', 'stream', 'video', 'media'],
    restartRequired: false,
    defaultPresets: [],
    memoryFirstEligible: false,
    rollbackNote: 'Research entry; inactive until lifecycle tests pass.',
    expectedEffect: 'Pending Phase 4 lifecycle evidence.',
    apply: unavailableHandler('OPT-005'),
    revert: noopBaseline,
  },
  {
    id: 'SCHED-001',
    category: 'background-scheduling',
    title: 'Selective idle work deferral',
    description:
      'Research candidate to defer verified nonessential background work only when no protected activity is active.',
    maturity: 'research',
    supportedPlatforms: SUPPORTED_PLATFORMS,
    supportedTopologies: KNOWN_SAFE_TOPOLOGIES,
    prerequisites: ['CORE-000'],
    conflictsWith: [],
    protectedByActivities: PROTECTED_ACTIVITIES,
    restartRequired: false,
    defaultPresets: [],
    memoryFirstEligible: false,
    rollbackNote: 'Immediate foreground/activity restoration.',
    expectedEffect: 'Pending Phase 4 tray-idle CPU measurement.',
    apply: unavailableHandler('SCHED-001'),
    revert: noopBaseline,
  },
] as const;

export function createPhase1BuiltinTweaks(
  hooks: Phase1TweakHooks = {},
): readonly TweakDefinition[] {
  return PHASE0_BUILTIN_TWEAKS.map((def) => {
    if (def.id === 'OPT-001') {
      const { implemented: _unimplemented, ...shipped } = def;
      return {
        ...shipped,
        description:
          'Copies each outer NowPlayingStore map once per presence batch instead of once per activity. Not yet verified in a live client.',
        structuralFingerprintNote:
          'Matched by source structure only; any mismatch or CSP refusal keeps the original factory.',
        restartRequired: true,
        rollbackNote: 'Disable and restart; the original factory loads.',
        expectedEffect:
          'Less allocation during large presence batches (synthetic benchmarks only).',
        // The effect is boot-time renderer configuration, applied by the main runtime.
        apply: noopBaseline,
      };
    }
    if (def.id === 'CORE-000') {
      return {
        ...def,
        structuralFingerprintNote:
          'Phase 1 topology verification and stock-equivalent bootstrap delegation gate.',
        apply: (ctx) => {
          if (ctx.capabilities.topology === 'unknown') {
            return err(
              createAerisarError(
                'UNSUPPORTED_TOPOLOGY',
                'CORE-000 refused activation on unknown host topology',
              ),
            );
          }
          return hooks.onCoreActivate !== undefined ? hooks.onCoreActivate(ctx) : ok(undefined);
        },
        revert: (ctx) =>
          hooks.onCoreDeactivate !== undefined ? hooks.onCoreDeactivate(ctx) : ok(undefined),
      };
    }
    if (def.id === 'BOOT-001') {
      return {
        ...def,
        apply: (ctx) =>
          hooks.onBootActivate !== undefined ? hooks.onBootActivate(ctx) : ok(undefined),
        revert: (ctx) =>
          hooks.onBootDeactivate !== undefined ? hooks.onBootDeactivate(ctx) : ok(undefined),
      };
    }
    if (def.id === 'GPU-001') {
      return {
        ...def,
        apply: (ctx) =>
          hooks.onGpuActivate !== undefined ? hooks.onGpuActivate(ctx) : ok(undefined),
        revert: (ctx) =>
          hooks.onGpuDeactivate !== undefined ? hooks.onGpuDeactivate(ctx) : ok(undefined),
      };
    }
    if (def.id === 'PRIV-001') {
      return {
        ...def,
        apply: (ctx) =>
          hooks.onPrivacyActivate !== undefined ? hooks.onPrivacyActivate(ctx) : ok(undefined),
        revert: (ctx) =>
          hooks.onPrivacyDeactivate !== undefined ? hooks.onPrivacyDeactivate(ctx) : ok(undefined),
      };
    }
    if (def.id === 'DIAG-001') {
      return {
        ...def,
        apply: (ctx) =>
          hooks.onDiagnosticsActivate !== undefined
            ? hooks.onDiagnosticsActivate(ctx)
            : ok(undefined),
        revert: (ctx) =>
          hooks.onDiagnosticsDeactivate !== undefined
            ? hooks.onDiagnosticsDeactivate(ctx)
            : ok(undefined),
      };
    }
    return def;
  });
}
