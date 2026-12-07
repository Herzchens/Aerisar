import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { isPlainObject } from '../contracts/ipc.ts';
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
    return this.#lastSaved === null ? null : structuredClone(this.#lastSaved);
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
  readonly listenerErrors: readonly AerisarError[];
}

export class ConfigStore {
  #committed: AerisarConfigV1;
  #draft: AerisarConfigV1;
  #hasDraft = false;
  readonly #persistence: ConfigPersistenceAdapter | undefined;
  readonly #onListenerError: ((cause: unknown) => void) | undefined;
  readonly #listeners = new Set<ConfigListener>();

  private constructor(
    initial: AerisarConfigV1,
    persistence?: ConfigPersistenceAdapter,
    onListenerError?: (cause: unknown) => void,
  ) {
    this.#committed = structuredClone(initial);
    this.#draft = structuredClone(initial);
    this.#persistence = persistence;
    this.#onListenerError = onListenerError;
  }

  static fromUnknown(
    raw: unknown,
    persistence?: ConfigPersistenceAdapter,
    onListenerError?: (cause: unknown) => void,
  ): {
    readonly store: ConfigStore;
    readonly usedFallback: boolean;
    readonly error?: AerisarError;
  } {
    const parsed = parseConfigWithFallback(raw);
    const store = new ConfigStore(parsed.config, persistence, onListenerError);
    if (parsed.validationError !== undefined) {
      return { store, usedFallback: true, error: parsed.validationError };
    }
    return { store, usedFallback: parsed.usedFallback };
  }

  static createDefault(
    persistence?: ConfigPersistenceAdapter,
    onListenerError?: (cause: unknown) => void,
  ): ConfigStore {
    return new ConfigStore(DEFAULT_CONFIG_V1, persistence, onListenerError);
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
    if (!isPlainObject(patch)) {
      return err(
        createAerisarError('SCHEMA_VALIDATION_FAILED', 'Config draft patch must be a plain object'),
      );
    }

    if (Object.hasOwn(patch, 'schemaVersion')) {
      return err(
        createAerisarError(
          'SCHEMA_VALIDATION_FAILED',
          'Config draft patch cannot overwrite schemaVersion',
        ),
      );
    }

    const candidate: Record<string, unknown> = {
      ...this.#draft,
      ...patch,
      schemaVersion: this.#committed.schemaVersion,
    };

    if (patch.tweakOverrides !== undefined) {
      candidate['tweakOverrides'] = isPlainObject(patch.tweakOverrides)
        ? { ...patch.tweakOverrides }
        : patch.tweakOverrides;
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

    const listenerErrors: AerisarError[] = [];
    for (const listener of this.#listeners) {
      try {
        listener(this.getCommitted());
      } catch (cause: unknown) {
        listenerErrors.push(
          createAerisarError('INVALID_INPUT', 'Config subscriber threw during notification', {
            cause,
          }),
        );
        if (this.#onListenerError !== undefined) {
          try {
            this.#onListenerError(cause);
          } catch (callbackCause: unknown) {
            listenerErrors.push(
              createAerisarError('INVALID_INPUT', 'Config listener error callback threw', {
                cause: callbackCause,
              }),
            );
          }
        }
      }
    }

    return ok({ config: this.getCommitted(), resolution, listenerErrors });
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
