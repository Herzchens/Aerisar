import { PERFORMANCE_MODES, PRIVACY_MODES, STARTUP_MODES, WORKLOAD_PROFILES } from '../config/modes.ts';
import type { ConfigStore } from '../config/store.ts';
import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import type { SettingsController, SettingsSnapshot } from './controller.ts';

export interface TrustedSettingsSender {
  readonly windowId: number;
  readonly frameUrl: string;
  readonly isMainFrame: boolean;
}

export interface LocalSettingsIdentity {
  readonly windowId: number;
  readonly exactUrl: string;
}

function match<T extends string>(choices: readonly T[], value: unknown): T | undefined {
  return choices.find((choice) => choice === value);
}

// The Electron adapter must construct sender identity from the actual event, never the
// renderer payload. Only an explicitly registered local settings window is authorized.
export class LocalSettingsBridge {
  readonly #controller: SettingsController;
  readonly #store: ConfigStore;
  readonly #identity: LocalSettingsIdentity;

  constructor(controller: SettingsController, store: ConfigStore, identity: LocalSettingsIdentity) {
    if (
      !Number.isSafeInteger(identity.windowId) ||
      identity.windowId <= 0 ||
      identity.exactUrl !== 'aerisar://settings/index.html'
    ) {
      throw new TypeError('Invalid local settings identity');
    }
    this.#controller = controller;
    this.#store = store;
    this.#identity = { ...identity };
  }

  dispatch(sender: TrustedSettingsSender, raw: unknown): Result<SettingsSnapshot, AerisarError> {
    if (
      !sender.isMainFrame ||
      sender.windowId !== this.#identity.windowId ||
      sender.frameUrl !== this.#identity.exactUrl
    ) {
      return err(createAerisarError('IPC_BOUNDARY_REJECTED', 'Untrusted local settings sender'));
    }
    const safe = assertSafeJsonStructure(raw);
    if (!safe.ok) {
      return safe;
    }
    if (!isPlainObject(raw) || typeof raw['action'] !== 'string') {
      return err(createAerisarError('INVALID_INPUT', 'Invalid local settings action'));
    }
    const action = raw['action'];
    const expectedKeys: readonly string[] =
      action === 'snapshot' ? ['action', 'query']
      : action === 'override' ? ['action', 'id', 'value']
      : ['select', 'begin-drag', 'move-drag', 'end-drag', 'startup', 'privacy', 'workload', 'experimental', 'typing-privacy', 'safe-mode'].includes(action)
        ? ['action', 'value']
        : ['action'];
    if (Object.keys(raw).some((key) => !expectedKeys.includes(key))) {
      return err(createAerisarError('INVALID_INPUT', 'Unexpected settings action field'));
    }
    const invalid = (): Result<never, AerisarError> =>
      err(createAerisarError('INVALID_INPUT', 'Invalid settings action or value'));
    const value = raw['value'];
    switch (action) {
      case 'snapshot': {
        if (raw['query'] !== undefined && (typeof raw['query'] !== 'string' || raw['query'].length > 128)) {
          return invalid();
        }
        return ok(this.#controller.snapshot(typeof raw['query'] === 'string' ? raw['query'] : ''));
      }
      case 'select': {
        const preset = value === 'ram-altman' ? value : match(PERFORMANCE_MODES, value);
        if (preset === undefined) return invalid();
        const result = this.#controller.selectPreset(preset);
        if (!result.ok) return result;
        break;
      }
      case 'begin-drag':
      case 'move-drag':
      case 'end-drag': {
        const detent = match(PERFORMANCE_MODES, value);
        if (detent === undefined) return invalid();
        const result = action === 'begin-drag'
          ? this.#controller.beginPresetDrag(detent)
          : action === 'move-drag'
            ? this.#controller.movePresetDrag(detent)
            : this.#controller.endPresetDrag(detent);
        if (!result.ok) return result;
        break;
      }
      case 'cancel-drag':
        this.#controller.cancelPresetDrag();
        break;
      case 'leave-selector':
        this.#controller.leavePresetSelector();
        break;
      case 'override': {
        const id = raw['id'];
        const choice = match(['inherit', 'enabled', 'disabled'] as const, value);
        if (typeof id !== 'string' || choice === undefined) return invalid();
        const result = this.#controller.setOverride(id, choice);
        if (!result.ok) return result;
        break;
      }
      case 'startup': {
        const startupMode = match(STARTUP_MODES, value);
        if (startupMode === undefined) return invalid();
        const result = this.#store.updateDraft({ startupMode });
        if (!result.ok) return result;
        break;
      }
      case 'privacy': {
        const privacyMode = match(PRIVACY_MODES, value);
        if (privacyMode === undefined) return invalid();
        const result = this.#store.updateDraft({ privacyMode });
        if (!result.ok) return result;
        break;
      }
      case 'workload': {
        const workloadProfile = match(WORKLOAD_PROFILES, value);
        if (workloadProfile === undefined) return invalid();
        const result = this.#store.updateDraft({ workloadProfile });
        if (!result.ok) return result;
        break;
      }
      case 'experimental':
      case 'typing-privacy':
      case 'safe-mode': {
        if (typeof value !== 'boolean') return invalid();
        const patch = action === 'experimental'
          ? { allowExperimental: value }
          : action === 'typing-privacy'
            ? { typingPrivacy: value }
            : { safeMode: value };
        const result = this.#store.updateDraft(patch);
        if (!result.ok) return result;
        break;
      }
      case 'reset-preset': {
        const result = this.#controller.resetPreset();
        if (!result.ok) return result;
        break;
      }
      case 'reset-ram-altman': {
        const result = this.#controller.resetRamAltman();
        if (!result.ok) return result;
        break;
      }
      case 'apply': {
        const result = this.#controller.apply();
        if (!result.ok) return result;
        break;
      }
      case 'cancel':
        this.#controller.cancel();
        break;
      default:
        return invalid();
    }
    // Never send resolver definitions or functions across IPC.
    return ok(this.#controller.snapshot());
  }
}
