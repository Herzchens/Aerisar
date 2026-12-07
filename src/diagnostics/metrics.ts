export type DiagnosticRole = 'main' | 'renderer' | 'gpu' | 'utility' | 'unknown';

export interface ProcessMetricSample {
  readonly pid: number;
  readonly generation: number;
  readonly role: DiagnosticRole;
  readonly timestampMs: number;
  readonly cpuPercent: number | null;
  readonly workingSetBytes: number | null;
  readonly privateBytes: number | null;
  readonly jsHeapUsedBytes: number | null;
}

const ROLES: readonly DiagnosticRole[] = ['main', 'renderer', 'gpu', 'utility', 'unknown'];

function nonnegative(value: number | null): boolean {
  return value === null || (Number.isFinite(value) && value >= 0);
}

export class ProcessMetricBuffer {
  readonly #capacity: number;
  readonly #samples: (ProcessMetricSample | undefined)[];
  #cursor = 0;
  #size = 0;

  constructor(capacity = 256) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4096) {
      throw new RangeError('Invalid diagnostics capacity');
    }
    this.#capacity = capacity;
    this.#samples = Array.from<ProcessMetricSample | undefined>({ length: capacity });
  }

  record(sample: ProcessMetricSample): boolean {
    if (
      !Number.isSafeInteger(sample.pid) ||
      sample.pid <= 0 ||
      !Number.isSafeInteger(sample.generation) ||
      sample.generation < 0 ||
      !Number.isSafeInteger(sample.timestampMs) ||
      sample.timestampMs < 0 ||
      !ROLES.includes(sample.role) ||
      !nonnegative(sample.cpuPercent) ||
      !nonnegative(sample.workingSetBytes) ||
      !nonnegative(sample.privateBytes) ||
      !nonnegative(sample.jsHeapUsedBytes)
    ) {
      return false;
    }
    // Explicit numeric allowlist: never retain arbitrary fields supplied by a collector.
    this.#samples[this.#cursor] = {
      pid: sample.pid,
      generation: sample.generation,
      role: sample.role,
      timestampMs: sample.timestampMs,
      cpuPercent: sample.cpuPercent,
      workingSetBytes: sample.workingSetBytes,
      privateBytes: sample.privateBytes,
      jsHeapUsedBytes: sample.jsHeapUsedBytes,
    };
    this.#cursor = (this.#cursor + 1) % this.#capacity;
    this.#size = Math.min(this.#capacity, this.#size + 1);
    return true;
  }

  snapshot(): readonly ProcessMetricSample[] {
    const result: ProcessMetricSample[] = [];
    for (let i = 0; i < this.#size; i += 1) {
      const sample = this.#samples[(this.#cursor - this.#size + i + this.#capacity) % this.#capacity];
      if (sample !== undefined) {
        result.push({ ...sample });
      }
    }
    return result;
  }

  clear(): void {
    this.#samples.fill(undefined);
    this.#cursor = 0;
    this.#size = 0;
  }
}

// A delta never crosses process generations, roles, or non-monotonic timestamps.
export function privateBytesDelta(
  previous: ProcessMetricSample,
  next: ProcessMetricSample,
): number | null {
  if (
    previous.pid !== next.pid ||
    previous.generation !== next.generation ||
    previous.role !== next.role ||
    previous.timestampMs >= next.timestampMs ||
    previous.privateBytes === null ||
    next.privateBytes === null
  ) {
    return null;
  }
  return next.privateBytes - previous.privateBytes;
}
