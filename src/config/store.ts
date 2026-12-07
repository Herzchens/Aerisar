import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type ProtectedActivityState,
  type RuntimeCapabilities,
} from '../contracts/runtime.ts';
import type { TweakRegistry } from '../registry/registry.ts';
import type { PerformanceMode } from './modes.ts';
import { resolvePolicy, type PolicyResolutionResult } from './resolver.ts';
import {
  DEFAULT_CONFIG_V1,
  parseConfigWithFallback,
  validateAndParseConfig,
  type AerisarConfigV1,
} from './schema.ts';

export interface ConfigPersistenceAdapter {
  save: (config: AerisarConfigV1) => Result<void, AerisarError>;
}

export class InMemoryConfigPersistence implements ConfigPersistenceAdapter {
  #lastSaved: AerisarConfigV1 | null = null;

  getLastSaved(): AerisarConfigV1 | null {
    return this.#lastSaved;
  }

  save(config: AerisarConfigV1): Result<void, AerisarError> {
    this.#lastSaved = structuredClone(config);
    return ok(undefined);
  }
}

export type ConfigListener = (config: AerisarConfigV1) => void;

export type ConfigDraftPatch = Partial<Omit<AerisarConfigV1, 'schemaVersion'>>;

export interface AppliedConfigResult {
  readonly config: AerisarConfigV1;
  readonly resolution: PolicyResolutionResult;
}

export class ConfigStore {
  #committed: AerisarConfigV1;
  #draft: AerisarConfigV1;
  #hasDraft = false;
  readonly #persistence: ConfigPersistenceAdapter | undefined;
  readonly #listeners = new Set<ConfigListener>();

  private constructor(initial: AerisarConfigV1, persistence?: ConfigPersistenceAdapter) {
    this.#committed = structuredClone(initial);
    this.#draft = structuredClone(initial);
    this.#persistence = persistence;
  }

  static fromUnknown(
    raw: unknown,
    persistence?: ConfigPersistenceAdapter,
  ): {
    readonly store: ConfigStore;
    readonly usedFallback: boolean;
    readonly error?: AerisarError;
  } {
    const parsed = parseConfigWithFallback(raw);
    const store = new ConfigStore(parsed.config, persistence);
    if (parsed.validationError !== undefined) {
      return { store, usedFallback: true, error: parsed.validationError };
    }
    return { store, usedFallback: parsed.usedFallback };
  }

  static createDefault(persistence?: ConfigPersistenceAdapter): ConfigStore {
    return new ConfigStore(DEFAULT_CONFIG_V1, persistence);
  }

  getCommitted(): AerisarConfigV1 {
    return structuredClone(this.#committed);
  }

  getDraft(): AerisarConfigV1 {
    return structuredClone(this.#draft);
  }

  hasPendingDraft(): boolean {
    return this.#hasDraft;
  }

  subscribe(listener: ConfigListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  updateDraft(patch: ConfigDraftPatch): Result<AerisarConfigV1, AerisarError> {
    const candidate: Record<string, unknown> = {
      ...this.#draft,
      ...patch,
      schemaVersion: this.#committed.schemaVersion,
    };

    if (patch.tweakOverrides !== undefined) {
      candidate['tweakOverrides'] = { ...patch.tweakOverrides };
    }

    const validated = validateAndParseConfig(candidate);
    if (!validated.ok) {
      return validated;
    }

    this.#draft = validated.value;
    this.#hasDraft = true;
    return ok(this.getDraft());
  }

  previewDraft(
    registry: TweakRegistry,
    capabilities: RuntimeCapabilities,
    protectedActivities: ProtectedActivityState = DEFAULT_PROTECTED_ACTIVITIES,
  ): PolicyResolutionResult {
    return resolvePolicy(this.#draft, registry, capabilities, protectedActivities);
  }

  applyDraft(
    registry: TweakRegistry,
    capabilities: RuntimeCapabilities,
    protectedActivities: ProtectedActivityState = DEFAULT_PROTECTED_ACTIVITIES,
  ): Result<AppliedConfigResult, AerisarError> {
    const validated = validateAndParseConfig(this.#draft);
    if (!validated.ok) {
      return validated;
    }

    if (this.#persistence !== undefined) {
      const saved = this.#persistence.save(validated.value);
      if (!saved.ok) {
        return err(
          createAerisarError('IO_FAILED', 'Failed to persist configuration changes', {
            cause: saved.error.message,
          }),
        );
      }
    }

    this.#committed = structuredClone(validated.value);
    this.#draft = structuredClone(validated.value);
    this.#hasDraft = false;

    const resolution = resolvePolicy(this.#committed, registry, capabilities, protectedActivities);

    const snapshot = this.getCommitted();
    for (const listener of this.#listeners) {
      listener(snapshot);
    }

    return ok({ config: snapshot, resolution });
  }

  cancelDraft(): AerisarConfigV1 {
    this.#draft = structuredClone(this.#committed);
    this.#hasDraft = false;
    return this.getDraft();
  }

  resetDraftToPreset(preset: PerformanceMode = 'stock'): Result<AerisarConfigV1, AerisarError> {
    return this.updateDraft({
      selectedPreset: preset,
      tweakOverrides: {},
      safeMode: false,
      allowExperimental: false,
    });
  }
}
