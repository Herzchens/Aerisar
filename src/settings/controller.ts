import {
  PERFORMANCE_DETENT_META,
  type PerformanceMode,
  type PresetSelection,
} from '../config/modes.ts';
import { RamAltmanGestureTracker } from '../config/ram-altman.ts';
import type { AerisarConfigV1, TweakOverrideChoice } from '../config/schema.ts';
import type { ConfigStore } from '../config/store.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { err, type Result } from '../contracts/result.ts';
import type { ProtectedActivityState, RuntimeCapabilities } from '../contracts/runtime.ts';
import type { TweakRegistry } from '../registry/registry.ts';
import { buildInspector, type InspectorGroup } from './inspector.ts';

export interface SettingsSnapshot {
  readonly committed: AerisarConfigV1;
  readonly draft: AerisarConfigV1;
  readonly hasPendingDraft: boolean;
  readonly presetLabel: string;
  readonly detents: typeof PERFORMANCE_DETENT_META;
  readonly ramAltmanVisible: boolean;
  readonly inspector: readonly InspectorGroup[];
  readonly runtimeChangesApplied: false;
}

// One controller/store can serve native settings and a Control Center. The controller
// is for a trusted local adapter, not a renderer IPC handler. It never invokes a tweak.
export class SettingsController {
  readonly #store: ConfigStore;
  readonly #registry: TweakRegistry;
  readonly #context: () => {
    readonly capabilities: RuntimeCapabilities;
    readonly protectedActivities: ProtectedActivityState;
  };
  #gesture: RamAltmanGestureTracker;

  constructor(
    store: ConfigStore,
    registry: TweakRegistry,
    context: () => {
      readonly capabilities: RuntimeCapabilities;
      readonly protectedActivities: ProtectedActivityState;
    },
  ) {
    this.#store = store;
    this.#registry = registry;
    this.#context = context;
    this.#gesture = new RamAltmanGestureTracker(store.getCommitted().ramAltmanUnlocked);
  }

  snapshot(query = ''): SettingsSnapshot {
    const { capabilities, protectedActivities } = this.#context();
    const preview = this.#store.previewDraft(this.#registry, capabilities, protectedActivities);
    const draft = this.#store.getDraft();
    return {
      committed: this.#store.getCommitted(),
      draft,
      hasPendingDraft: this.#store.hasPendingDraft(),
      presetLabel: preview.displayPresetLabel,
      detents: PERFORMANCE_DETENT_META,
      ramAltmanVisible: draft.ramAltmanUnlocked,
      inspector: buildInspector(preview, this.#registry, query),
      runtimeChangesApplied: false,
    };
  }

  selectPreset(preset: PresetSelection): Result<AerisarConfigV1, AerisarError> {
    this.#gesture.recordOrdinaryChange();
    return this.#store.updateDraft({ selectedPreset: preset });
  }

  beginPresetDrag(detent: PerformanceMode): Result<AerisarConfigV1, AerisarError> {
    this.#gesture.beginDrag('user', detent);
    return this.#store.updateDraft({ selectedPreset: detent });
  }

  movePresetDrag(detent: PerformanceMode): Result<AerisarConfigV1, AerisarError> {
    this.#gesture.moveDrag('user', detent);
    return this.#store.updateDraft({ selectedPreset: detent });
  }

  endPresetDrag(detent: PerformanceMode): Result<AerisarConfigV1, AerisarError> {
    const gesture = this.#gesture.endDrag('user', detent);
    return this.#store.updateDraft({
      selectedPreset: detent,
      ramAltmanUnlocked: gesture.unlocked,
    });
  }

  cancelPresetDrag(): void {
    this.#gesture.cancelDrag();
  }

  leavePresetSelector(): void {
    this.#gesture.leaveSelector();
  }

  setOverride(id: string, choice: TweakOverrideChoice): Result<AerisarConfigV1, AerisarError> {
    const def = this.#registry.get(id);
    if (def === undefined) {
      return err(createAerisarError('TWEAK_UNAVAILABLE', 'Unknown tweak'));
    }
    const row = this.snapshot(id)
      .inspector.flatMap((group) => group.rows)
      .find((item) => item.id === id);
    if (choice === 'enabled' && row?.canRequestEnable !== true) {
      return err(
        createAerisarError('TWEAK_UNAVAILABLE', 'Tweak cannot be enabled in current policy'),
      );
    }
    return this.#store.updateDraft({
      tweakOverrides: { ...this.#store.getDraft().tweakOverrides, [id]: choice },
    });
  }

  resetPreset(): Result<AerisarConfigV1, AerisarError> {
    this.#gesture.recordOrdinaryChange();
    return this.#store.updateDraft({
      selectedPreset: 'stock',
      tweakOverrides: {},
      allowExperimental: false,
    });
  }

  resetRamAltman(): Result<AerisarConfigV1, AerisarError> {
    this.#gesture.resetUnlock();
    const draft = this.#store.getDraft();
    return this.#store.updateDraft({
      ramAltmanUnlocked: false,
      selectedPreset: draft.selectedPreset === 'ram-altman' ? 'stock' : draft.selectedPreset,
    });
  }

  apply(): ReturnType<ConfigStore['applyDraft']> {
    const { capabilities, protectedActivities } = this.#context();
    const result = this.#store.applyDraft(this.#registry, capabilities, protectedActivities);
    if (result.ok) {
      this.#gesture = new RamAltmanGestureTracker(result.value.config.ramAltmanUnlocked);
    }
    return result;
  }

  cancel(): AerisarConfigV1 {
    const committed = this.#store.cancelDraft();
    this.#gesture = new RamAltmanGestureTracker(committed.ramAltmanUnlocked);
    return committed;
  }
}
