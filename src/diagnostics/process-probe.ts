import { memoryUsage, pid } from 'node:process';
import type { DiagnosticRole, ProcessMetricSample } from './metrics.ts';

export interface CurrentProcessMemory {
  readonly sample: ProcessMetricSample;
  readonly heapTotalBytes: number;
  readonly externalBytes: number;
  readonly arrayBufferBytes: number;
}

// Read the current process only. RSS is not private commit or private working set.
// ArrayBuffers may overlap external memory and must not be summed with it.
export function sampleCurrentProcess(
  generation: number,
  role: DiagnosticRole,
  nowMs = Date.now(),
): CurrentProcessMemory {
  if (
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0
  ) {
    throw new RangeError('Invalid process sample identity');
  }
  const measured = memoryUsage();
  return {
    sample: {
      pid,
      generation,
      role,
      timestampMs: nowMs,
      cpuPercent: null,
      workingSetBytes: measured.rss,
      privateBytes: null,
      jsHeapUsedBytes: measured.heapUsed,
    },
    heapTotalBytes: measured.heapTotal,
    externalBytes: measured.external,
    arrayBufferBytes: measured.arrayBuffers,
  };
}
