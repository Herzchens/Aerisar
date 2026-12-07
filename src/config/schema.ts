import { createAerisarError, type AerisarError } from '../contracts/errors.ts';
import { assertSafeJsonStructure, isPlainObject } from '../contracts/ipc.ts';
import { err, ok, type Result } from '../contracts/result.ts';
import {
  PERFORMANCE_MODES,
  PRIVACY_MODES,
  STARTUP_MODES,
  WORKLOAD_PROFILES,
  type PerformanceMode,
  type PresetSelection,
  type PrivacyMode,
  type StartupMode,
  type WorkloadProfile,
} from './modes.ts';

export const CONFIG_SCHEMA_VERSION = 1;

export type TweakOverrideChoice = 'inherit' | 'enabled' | 'disabled';

export interface AerisarConfigV1 {
  readonly schemaVersion: 1;
  readonly selectedPreset: PresetSelection;
  readonly workloadProfile: WorkloadProfile;
  readonly startupMode: StartupMode;
  readonly privacyMode: PrivacyMode;
  readonly typingPrivacy: boolean;
  readonly safeMode: boolean;
  readonly allowExperimental: boolean;
  readonly ramAltmanUnlocked: boolean;
  readonly tweakOverrides: Readonly<Record<string, TweakOverrideChoice>>;
}

export const DEFAULT_CONFIG_V1: AerisarConfigV1 = {
  schemaVersion: CONFIG_SCHEMA_VERSION,
  selectedPreset: 'stock',
  workloadProfile: 'adaptive',
  startupMode: 'standard',
  privacyMode: 'standard',
  typingPrivacy: false,
  safeMode: false,
  allowExperimental: false,
  ramAltmanUnlocked: false,
  tweakOverrides: {},
};

const PERFORMANCE_MODE_MAP: ReadonlyMap<string, PerformanceMode> = new Map(
  PERFORMANCE_MODES.map((m) => [m, m]),
);
const WORKLOAD_MAP: ReadonlyMap<string, WorkloadProfile> = new Map(
  WORKLOAD_PROFILES.map((w) => [w, w]),
);
const STARTUP_MAP: ReadonlyMap<string, StartupMode> = new Map(STARTUP_MODES.map((s) => [s, s]));
const PRIVACY_MAP: ReadonlyMap<string, PrivacyMode> = new Map(PRIVACY_MODES.map((p) => [p, p]));
const OVERRIDE_MAP: ReadonlyMap<string, TweakOverrideChoice> = new Map([
  ['inherit', 'inherit'],
  ['enabled', 'enabled'],
  ['disabled', 'disabled'],
]);

const TWEAK_ID_PATTERN = /^[A-Z][A-Z0-9-]{1,31}$/;

const KNOWN_CONFIG_V1_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'selectedPreset',
  'workloadProfile',
  'startupMode',
  'privacyMode',
  'typingPrivacy',
  'safeMode',
  'allowExperimental',
  'ramAltmanUnlocked',
  'tweakOverrides',
]);

function validateBooleanField(
  obj: Record<string, unknown>,
  fieldName: string,
  fallback: boolean,
): Result<boolean, AerisarError> {
  const raw = obj[fieldName];
  if (raw === undefined) {
    return ok(fallback);
  }
  if (typeof raw !== 'boolean') {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', `Field "${fieldName}" must be a boolean`, {
        metadata: { fieldName, actualType: typeof raw },
      }),
    );
  }
  return ok(raw);
}

function validateEnumField<T extends string>(
  obj: Record<string, unknown>,
  fieldName: string,
  lookup: ReadonlyMap<string, T>,
  fallback: T,
): Result<T, AerisarError> {
  const raw = obj[fieldName];
  if (raw === undefined) {
    return ok(fallback);
  }
  if (typeof raw !== 'string') {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', `Field "${fieldName}" must be a string`, {
        metadata: { fieldName, actualType: typeof raw },
      }),
    );
  }
  const matched = lookup.get(raw);
  if (matched === undefined) {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', `Unsupported value for "${fieldName}"`, {
        metadata: { fieldName, value: raw.slice(0, 64) },
      }),
    );
  }
  return ok(matched);
}

export function validateAndParseConfig(raw: unknown): Result<AerisarConfigV1, AerisarError> {
  const safeJson = assertSafeJsonStructure(raw);
  if (!safeJson.ok) {
    return safeJson;
  }

  if (!isPlainObject(raw)) {
    return err(
      createAerisarError('SCHEMA_VALIDATION_FAILED', 'Configuration root must be a plain object'),
    );
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_CONFIG_V1_KEYS.has(key)) {
      return err(
        createAerisarError('SCHEMA_VALIDATION_FAILED', `Unknown configuration field "${key}"`, {
          metadata: { fieldName: key.slice(0, 64) },
        }),
      );
    }
  }

  const schemaVersion = raw['schemaVersion'];
  if (schemaVersion !== CONFIG_SCHEMA_VERSION) {
    return err(
      createAerisarError(
        'CONFIG_MIGRATION_FAILED',
        `Unsupported configuration schemaVersion: ${String(schemaVersion)}`,
        {
          metadata: {
            expected: CONFIG_SCHEMA_VERSION,
            actual: typeof schemaVersion === 'number' ? schemaVersion : String(schemaVersion),
          },
        },
      ),
    );
  }

  const ramAltmanUnlockedRes = validateBooleanField(raw, 'ramAltmanUnlocked', false);
  if (!ramAltmanUnlockedRes.ok) {
    return ramAltmanUnlockedRes;
  }

  let selectedPreset: PresetSelection = DEFAULT_CONFIG_V1.selectedPreset;
  const rawPreset = raw['selectedPreset'];
  if (rawPreset !== undefined) {
    if (typeof rawPreset !== 'string') {
      return err(
        createAerisarError('SCHEMA_VALIDATION_FAILED', 'Field "selectedPreset" must be a string'),
      );
    }
    if (rawPreset === 'ram-altman') {
      if (!ramAltmanUnlockedRes.value) {
        return err(
          createAerisarError(
            'SCHEMA_VALIDATION_FAILED',
            'Cannot select "ram-altman" preset before it is unlocked',
          ),
        );
      }
      selectedPreset = 'ram-altman';
    } else {
      const matchedPreset = PERFORMANCE_MODE_MAP.get(rawPreset);
      if (matchedPreset === undefined) {
        return err(
          createAerisarError('SCHEMA_VALIDATION_FAILED', 'Unsupported "selectedPreset" value', {
            metadata: { value: rawPreset.slice(0, 64) },
          }),
        );
      }
      selectedPreset = matchedPreset;
    }
  }

  const workloadRes = validateEnumField(
    raw,
    'workloadProfile',
    WORKLOAD_MAP,
    DEFAULT_CONFIG_V1.workloadProfile,
  );
  if (!workloadRes.ok) {
    return workloadRes;
  }

  const startupRes = validateEnumField(
    raw,
    'startupMode',
    STARTUP_MAP,
    DEFAULT_CONFIG_V1.startupMode,
  );
  if (!startupRes.ok) {
    return startupRes;
  }

  const privacyRes = validateEnumField(
    raw,
    'privacyMode',
    PRIVACY_MAP,
    DEFAULT_CONFIG_V1.privacyMode,
  );
  if (!privacyRes.ok) {
    return privacyRes;
  }

  const typingPrivacyRes = validateBooleanField(raw, 'typingPrivacy', false);
  if (!typingPrivacyRes.ok) {
    return typingPrivacyRes;
  }

  const safeModeRes = validateBooleanField(raw, 'safeMode', false);
  if (!safeModeRes.ok) {
    return safeModeRes;
  }

  const allowExperimentalRes = validateBooleanField(raw, 'allowExperimental', false);
  if (!allowExperimentalRes.ok) {
    return allowExperimentalRes;
  }

  const parsedOverrides: Record<string, TweakOverrideChoice> = {};
  const rawOverrides = raw['tweakOverrides'];
  if (rawOverrides !== undefined) {
    if (!isPlainObject(rawOverrides)) {
      return err(
        createAerisarError(
          'SCHEMA_VALIDATION_FAILED',
          'Field "tweakOverrides" must be a plain object',
        ),
      );
    }
    for (const [tweakId, choice] of Object.entries(rawOverrides)) {
      if (!TWEAK_ID_PATTERN.test(tweakId)) {
        return err(
          createAerisarError('SCHEMA_VALIDATION_FAILED', 'Invalid tweak ID in "tweakOverrides"', {
            metadata: { tweakId: tweakId.slice(0, 48) },
          }),
        );
      }
      if (typeof choice !== 'string') {
        return err(
          createAerisarError('SCHEMA_VALIDATION_FAILED', 'Override choice must be a string', {
            metadata: { tweakId },
          }),
        );
      }
      const mappedChoice = OVERRIDE_MAP.get(choice);
      if (mappedChoice === undefined) {
        return err(
          createAerisarError('SCHEMA_VALIDATION_FAILED', 'Unsupported override choice', {
            metadata: { tweakId, choice: choice.slice(0, 32) },
          }),
        );
      }
      if (mappedChoice !== 'inherit') {
        parsedOverrides[tweakId] = mappedChoice;
      }
    }
  }

  return ok({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    selectedPreset,
    workloadProfile: workloadRes.value,
    startupMode: startupRes.value,
    privacyMode: privacyRes.value,
    typingPrivacy: typingPrivacyRes.value,
    safeMode: safeModeRes.value,
    allowExperimental: allowExperimentalRes.value,
    ramAltmanUnlocked: ramAltmanUnlockedRes.value,
    tweakOverrides: parsedOverrides,
  });
}

export interface ConfigFallbackResult {
  readonly config: AerisarConfigV1;
  readonly usedFallback: boolean;
  readonly validationError?: AerisarError;
}

export function parseConfigWithFallback(raw: unknown): ConfigFallbackResult {
  const parsed = validateAndParseConfig(raw);
  if (parsed.ok) {
    return { config: parsed.value, usedFallback: false };
  }
  return {
    config: DEFAULT_CONFIG_V1,
    usedFallback: true,
    validationError: parsed.error,
  };
}
