export const PERFORMANCE_MODES = [
  'stock',
  'battery',
  'efficiency',
  'balanced',
  'performance',
  'extreme',
] as const;

export type PerformanceMode = (typeof PERFORMANCE_MODES)[number];

export type PresetSelection = PerformanceMode | 'ram-altman';

export type DetentTone = 'neutral' | 'green' | 'teal' | 'blue' | 'amber' | 'red';

export interface PerformanceDetentMeta {
  readonly mode: PerformanceMode;
  readonly index: number;
  readonly label: string;
  readonly tone: DetentTone;
  readonly summary: string;
}

export const PERFORMANCE_DETENT_META: readonly PerformanceDetentMeta[] = [
  {
    mode: 'stock',
    index: 0,
    label: 'Stock',
    tone: 'neutral',
    summary: 'Disables optional performance changes and preserves baseline client behavior.',
  },
  {
    mode: 'battery',
    index: 1,
    label: 'Battery',
    tone: 'green',
    summary: 'Prioritizes energy efficiency within verified non-degrading guardrails.',
  },
  {
    mode: 'efficiency',
    index: 2,
    label: 'Efficiency',
    tone: 'teal',
    summary: 'Favors performance per resource without experimental runtime patches.',
  },
  {
    mode: 'balanced',
    index: 3,
    label: 'Balanced',
    tone: 'blue',
    summary: 'Balances responsiveness and resource footprint using verified policies.',
  },
  {
    mode: 'performance',
    index: 4,
    label: 'Performance',
    tone: 'amber',
    summary: 'Favors measured responsiveness with verified low-overhead optimizations.',
  },
  {
    mode: 'extreme',
    index: 5,
    label: 'Extreme',
    tone: 'red',
    summary: 'Enables the widest verified stable optimization set; experimental remains opt-in.',
  },
] as const;

export const WORKLOAD_PROFILES = [
  'adaptive',
  'desktop',
  'gaming',
  'background',
  'always-on',
  'battery',
] as const;

export type WorkloadProfile = (typeof WORKLOAD_PROFILES)[number];

export const STARTUP_MODES = ['standard', 'quick-start', 'skip-updater'] as const;

export type StartupMode = (typeof STARTUP_MODES)[number];

export const PRIVACY_MODES = ['standard', 'enhanced', 'strict'] as const;

export type PrivacyMode = (typeof PRIVACY_MODES)[number];

export const RAM_ALTMAN_LABELS = {
  id: 'ram-altman',
  title: 'RAM Altman',
  descriptionVi: 'Tối ưu RAM tối đa (phần dư ra sẽ được gửi tới Sam Altman 🐧)',
  descriptionEn: 'Maximum RAM optimization (any spare memory will be sent to Sam Altman 🐧)',
} as const;
