import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import type { DiscordProcessRole } from '../contracts/runtime.ts';
import {
  probeDiagnosticCapabilities,
  type DiagnosticCapabilitiesReport,
  type DiagnosticsRuntimeBindings,
  type ElectronAppMetricSample,
  type ElectronBlinkMemoryInfo,
  type ElectronProcessMemoryInfo,
} from './probes.ts';

export type MetricUnit = 'bytes' | 'microseconds' | 'percent' | 'ms';

export type MetricField<T extends number = number> =
  | {
      readonly available: true;
      readonly value: T;
      readonly unit: MetricUnit;
      readonly scope: string;
    }
  | {
      readonly available: false;
      readonly unit: MetricUnit;
      readonly scope: string;
      readonly reason: string;
    };

export interface ProcessDiagnosticSample {
  readonly pid: number;
  readonly ppid: number | null;
  readonly role: DiscordProcessRole;
  readonly processGeneration: string;
  readonly utilityKind: string | null;
  readonly isCurrentProcess: boolean;
  readonly memory: {
    readonly rssBytes: MetricField;
    readonly workingSetBytes: MetricField;
    readonly privateCommitBytes: MetricField;
    readonly sharedBytes: MetricField;
    readonly heapUsedBytes: MetricField;
    readonly heapTotalBytes: MetricField;
    readonly heapPhysicalBytes: MetricField;
    readonly heapAvailableBytes: MetricField;
    readonly heapSizeLimitBytes: MetricField;
    readonly mallocedMemoryBytes: MetricField;
    readonly externalBuffersBytes: MetricField;
    readonly arrayBuffersBytes: MetricField;
    readonly blinkAllocatedBytes: MetricField;
    readonly gpuMemoryBytes: MetricField;
  };
  readonly cpu: {
    readonly userCpuUs: MetricField;
    readonly systemCpuUs: MetricField;
    readonly percentCpuUsage: MetricField;
  };
}

export interface DiagnosticsSnapshot {
  readonly seq: number;
  readonly capturedAt: string;
  readonly monotonicMs: number;
  readonly collectionDurationMs: number;
  readonly capabilities: DiagnosticCapabilitiesReport;
  readonly processes: readonly ProcessDiagnosticSample[];
  readonly notes: readonly string[];
}

export interface DiagnosticsOverheadReport {
  readonly sampleCount: number;
  readonly lastDurationMs: number;
  readonly medianDurationMs: number;
  readonly p95DurationMs: number;
  readonly maxDurationMs: number;
  readonly totalDurationMs: number;
  readonly budgetMs: number;
  readonly budgetExceededCount: number;
  readonly ringCapacity: number;
  readonly ringCount: number;
  readonly estimatedBufferBytes: number;
}

export interface DiagnosticsCollectorOptions {
  readonly capacity?: number;
  readonly overheadBudgetMs?: number;
  readonly bindings?: DiagnosticsRuntimeBindings;
  readonly now?: () => Date;
  readonly monotonicNow?: () => number;
}

const DEFAULT_CAPACITY = 64;
const MIN_CAPACITY = 8;
const MAX_CAPACITY = 512;
const DEFAULT_OVERHEAD_BUDGET_MS = 5;

function availableMetric(value: number, unit: MetricUnit, scope: string): MetricField {
  return {
    available: true,
    value: Number.isFinite(value) ? value : 0,
    unit,
    scope,
  };
}

function unavailableMetric(unit: MetricUnit, scope: string, reason: string): MetricField {
  return {
    available: false,
    unit,
    scope,
    reason,
  };
}

function mapElectronMetricRole(sample: ElectronAppMetricSample): {
  readonly role: DiscordProcessRole;
  readonly utilityKind: string | null;
} {
  const rawType = sample.type.toLowerCase();
  const rawName = (sample.name ?? '').toLowerCase();
  if (rawName.includes('crashpad')) {
    return { role: 'crashpad-handler', utilityKind: null };
  }
  if (rawType === 'browser') {
    return { role: 'browser', utilityKind: null };
  }
  if (rawType === 'tab' || rawType === 'renderer') {
    return { role: 'renderer', utilityKind: null };
  }
  if (rawType === 'gpu' || rawType === 'gpu-process') {
    return { role: 'gpu-process', utilityKind: null };
  }
  if (rawType === 'utility') {
    if (rawName.includes('network')) return { role: 'utility', utilityKind: 'network' };
    if (rawName.includes('audio')) return { role: 'utility', utilityKind: 'audio' };
    if (rawName.includes('storage')) return { role: 'utility', utilityKind: 'storage' };
    if (rawName.includes('tracing')) return { role: 'utility', utilityKind: 'tracing' };
    return { role: 'utility', utilityKind: 'other' };
  }
  return { role: 'unknown', utilityKind: null };
}

function computePercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? 0;
}

export class DiagnosticsCollector {
  readonly #capacity: number;
  readonly #overheadBudgetMs: number;
  readonly #bindings: DiagnosticsRuntimeBindings;
  readonly #now: () => Date;
  readonly #monotonicNow: () => number;
  readonly #buffer: (DiagnosticsSnapshot | undefined)[];
  readonly #durationsMs: number[] = [];
  #head = 0;
  #count = 0;
  #seq = 0;
  #totalDurationMs = 0;
  #maxDurationMs = 0;
  #lastDurationMs = 0;
  #budgetExceededCount = 0;
  #detailedTracingEnabled: boolean;
  readonly #processStartTag: string;

  constructor(options: DiagnosticsCollectorOptions = {}) {
    const reqCap = options.capacity ?? DEFAULT_CAPACITY;
    this.#capacity = Math.max(MIN_CAPACITY, Math.min(MAX_CAPACITY, Math.trunc(reqCap)));
    this.#overheadBudgetMs = options.overheadBudgetMs ?? DEFAULT_OVERHEAD_BUDGET_MS;
    this.#bindings = options.bindings ?? {};
    this.#now = options.now ?? (() => new Date());
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.#buffer = Array.from<DiagnosticsSnapshot | undefined>({ length: this.#capacity });
    this.#detailedTracingEnabled = this.#bindings.detailedTracingEnabled ?? false;
    const pid = this.#bindings.process?.pid ?? process.pid;
    const uptimeOrigin = Math.trunc(Date.now() - process.uptime() * 1000);
    this.#processStartTag = `${pid}:${uptimeOrigin}`;
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#count;
  }

  get detailedTracingEnabled(): boolean {
    return this.#detailedTracingEnabled;
  }

  setDetailedTracingEnabled(enabled: boolean): void {
    this.#detailedTracingEnabled = enabled;
  }

  getCapabilities(): DiagnosticCapabilitiesReport {
    return probeDiagnosticCapabilities({
      ...this.#bindings,
      detailedTracingEnabled: this.#detailedTracingEnabled,
    });
  }

  async collectSnapshot(): Promise<DiagnosticsSnapshot> {
    const startMs = this.#monotonicNow();
    const capturedAt = this.#now().toISOString();
    const capabilities = this.getCapabilities();
    const notes: string[] = [];

    const proc = this.#bindings.process;
    const currentPid = proc?.pid ?? process.pid;
    const currentPpid = proc?.ppid ?? (typeof process.ppid === 'number' ? process.ppid : null);

    let heapStats: v8.HeapInfo | null = null;
    try {
      heapStats =
        typeof proc?.getHeapStatistics === 'function'
          ? proc.getHeapStatistics()
          : v8.getHeapStatistics();
    } catch {
      heapStats = null;
    }

    let memUsage: NodeJS.MemoryUsage | null = null;
    try {
      memUsage =
        typeof proc?.memoryUsage === 'function' ? proc.memoryUsage() : process.memoryUsage();
    } catch {
      memUsage = null;
    }

    let resUsage: NodeJS.ResourceUsage | null = null;
    try {
      resUsage =
        typeof proc?.resourceUsage === 'function' ? proc.resourceUsage() : process.resourceUsage();
    } catch {
      resUsage = null;
    }

    let electronProcMem: ElectronProcessMemoryInfo | null = null;
    if (typeof proc?.getProcessMemoryInfo === 'function') {
      try {
        electronProcMem = await proc.getProcessMemoryInfo();
      } catch {
        electronProcMem = null;
      }
    }

    let blinkMem: ElectronBlinkMemoryInfo | null = null;
    if (typeof proc?.getBlinkMemoryInfo === 'function') {
      try {
        blinkMem = proc.getBlinkMemoryInfo();
      } catch {
        blinkMem = null;
      }
    }

    let appMetrics: readonly ElectronAppMetricSample[] = [];
    if (typeof this.#bindings.app?.getAppMetrics === 'function') {
      try {
        appMetrics = this.#bindings.app.getAppMetrics();
      } catch {
        appMetrics = [];
      }
    }

    const currentRole: DiscordProcessRole =
      capabilities.runtimeRole === 'electron-main'
        ? 'browser'
        : capabilities.runtimeRole === 'electron-preload'
          ? 'preload'
          : capabilities.runtimeRole === 'electron-renderer'
            ? 'renderer'
            : 'node-fixture';

    const selfMetricSample = appMetrics.find((m) => m.pid === currentPid);
    const selfGeneration =
      selfMetricSample?.creationTime !== undefined
        ? `${currentPid}:${Math.trunc(selfMetricSample.creationTime)}`
        : this.#processStartTag;

    const selfProcessEntry: ProcessDiagnosticSample = {
      pid: currentPid,
      ppid: currentPpid,
      role: currentRole,
      processGeneration: selfGeneration,
      utilityKind: null,
      isCurrentProcess: true,
      memory: {
        rssBytes:
          memUsage !== null
            ? availableMetric(memUsage.rss, 'bytes', `process:${currentRole}`)
            : unavailableMetric(
                'bytes',
                `process:${currentRole}`,
                'process.memoryUsage unavailable',
              ),
        workingSetBytes:
          selfMetricSample?.memory !== undefined
            ? availableMetric(
                selfMetricSample.memory.workingSetSize * 1024,
                'bytes',
                `process:${currentRole}`,
              )
            : electronProcMem?.residentSet !== undefined
              ? availableMetric(
                  electronProcMem.residentSet * 1024,
                  'bytes',
                  `process:${currentRole}`,
                )
              : unavailableMetric(
                  'bytes',
                  `process:${currentRole}`,
                  'OS working set metric unavailable',
                ),
        privateCommitBytes:
          selfMetricSample?.memory?.privateBytes !== undefined
            ? availableMetric(
                selfMetricSample.memory.privateBytes * 1024,
                'bytes',
                `process:${currentRole}`,
              )
            : electronProcMem !== null
              ? availableMetric(electronProcMem.private * 1024, 'bytes', `process:${currentRole}`)
              : unavailableMetric(
                  'bytes',
                  `process:${currentRole}`,
                  'Private commit bytes unavailable in plain Node',
                ),
        sharedBytes:
          electronProcMem !== null
            ? availableMetric(electronProcMem.shared * 1024, 'bytes', `process:${currentRole}`)
            : unavailableMetric(
                'bytes',
                `process:${currentRole}`,
                'Shared memory metric unavailable',
              ),
        heapUsedBytes:
          heapStats !== null
            ? availableMetric(heapStats.used_heap_size, 'bytes', `v8:${currentRole}`)
            : memUsage !== null
              ? availableMetric(memUsage.heapUsed, 'bytes', `v8:${currentRole}`)
              : unavailableMetric('bytes', `v8:${currentRole}`, 'V8 heap used unavailable'),
        heapTotalBytes:
          heapStats !== null
            ? availableMetric(heapStats.total_heap_size, 'bytes', `v8:${currentRole}`)
            : memUsage !== null
              ? availableMetric(memUsage.heapTotal, 'bytes', `v8:${currentRole}`)
              : unavailableMetric('bytes', `v8:${currentRole}`, 'V8 heap total unavailable'),
        heapPhysicalBytes:
          heapStats !== null
            ? availableMetric(heapStats.total_physical_size, 'bytes', `v8:${currentRole}`)
            : unavailableMetric('bytes', `v8:${currentRole}`, 'V8 physical heap size unavailable'),
        heapAvailableBytes:
          heapStats !== null
            ? availableMetric(heapStats.total_available_size, 'bytes', `v8:${currentRole}`)
            : unavailableMetric('bytes', `v8:${currentRole}`, 'V8 available heap size unavailable'),
        heapSizeLimitBytes:
          heapStats !== null
            ? availableMetric(heapStats.heap_size_limit, 'bytes', `v8:${currentRole}`)
            : unavailableMetric('bytes', `v8:${currentRole}`, 'V8 heap size limit unavailable'),
        mallocedMemoryBytes:
          heapStats !== null
            ? availableMetric(heapStats.malloced_memory, 'bytes', `v8:${currentRole}`)
            : unavailableMetric('bytes', `v8:${currentRole}`, 'V8 malloced memory unavailable'),
        externalBuffersBytes:
          heapStats !== null
            ? availableMetric(heapStats.external_memory, 'bytes', `v8:${currentRole}`)
            : memUsage !== null
              ? availableMetric(memUsage.external, 'bytes', `v8:${currentRole}`)
              : unavailableMetric('bytes', `v8:${currentRole}`, 'External buffer size unavailable'),
        arrayBuffersBytes:
          memUsage !== null
            ? availableMetric(memUsage.arrayBuffers, 'bytes', `v8:${currentRole}`)
            : unavailableMetric('bytes', `v8:${currentRole}`, 'ArrayBuffer size unavailable'),
        blinkAllocatedBytes:
          blinkMem !== null
            ? availableMetric(blinkMem.allocated * 1024, 'bytes', `blink:${currentRole}`)
            : unavailableMetric(
                'bytes',
                `blink:${currentRole}`,
                'Blink memory info unavailable in non-renderer',
              ),
        gpuMemoryBytes: unavailableMetric(
          'bytes',
          `gpu:${currentRole}`,
          'GPU VRAM metric unavailable in Phase 1',
        ),
      },
      cpu: {
        userCpuUs:
          resUsage !== null
            ? availableMetric(resUsage.userCPUTime, 'microseconds', `process:${currentRole}`)
            : unavailableMetric(
                'microseconds',
                `process:${currentRole}`,
                'resourceUsage unavailable',
              ),
        systemCpuUs:
          resUsage !== null
            ? availableMetric(resUsage.systemCPUTime, 'microseconds', `process:${currentRole}`)
            : unavailableMetric(
                'microseconds',
                `process:${currentRole}`,
                'resourceUsage unavailable',
              ),
        percentCpuUsage:
          selfMetricSample?.cpu?.percentCPUUsage !== undefined
            ? availableMetric(
                selfMetricSample.cpu.percentCPUUsage,
                'percent',
                `process:${currentRole}`,
              )
            : unavailableMetric(
                'percent',
                `process:${currentRole}`,
                'Electron CPU delta unavailable',
              ),
      },
    };

    const processes: ProcessDiagnosticSample[] = [selfProcessEntry];

    // Attribute child/sibling Discord processes from Electron app.getAppMetrics() separately by PID
    for (const metric of appMetrics) {
      if (metric.pid === currentPid) {
        continue;
      }
      const mapped = mapElectronMetricRole(metric);
      const generation =
        metric.creationTime !== undefined
          ? `${metric.pid}:${Math.trunc(metric.creationTime)}`
          : `${metric.pid}:unknown`;
      const scope = `process:${mapped.role}`;
      processes.push({
        pid: metric.pid,
        ppid: currentPid,
        role: mapped.role,
        processGeneration: generation,
        utilityKind: mapped.utilityKind,
        isCurrentProcess: false,
        memory: {
          rssBytes: unavailableMetric('bytes', scope, 'Remote process RSS not directly exposed'),
          workingSetBytes:
            metric.memory !== undefined
              ? availableMetric(metric.memory.workingSetSize * 1024, 'bytes', scope)
              : unavailableMetric('bytes', scope, 'ProcessMetric memory unavailable'),
          privateCommitBytes:
            metric.memory?.privateBytes !== undefined
              ? availableMetric(metric.memory.privateBytes * 1024, 'bytes', scope)
              : unavailableMetric('bytes', scope, 'Remote privateBytes unavailable'),
          sharedBytes: unavailableMetric('bytes', scope, 'Remote shared memory unavailable'),
          heapUsedBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap requires renderer IPC/opt-in probe',
          ),
          heapTotalBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap requires renderer IPC/opt-in probe',
          ),
          heapPhysicalBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap unavailable',
          ),
          heapAvailableBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap unavailable',
          ),
          heapSizeLimitBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap unavailable',
          ),
          mallocedMemoryBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap unavailable',
          ),
          externalBuffersBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap unavailable',
          ),
          arrayBuffersBytes: unavailableMetric(
            'bytes',
            `v8:${mapped.role}`,
            'Cross-process V8 heap unavailable',
          ),
          blinkAllocatedBytes: unavailableMetric(
            'bytes',
            `blink:${mapped.role}`,
            'Cross-process Blink memory unavailable',
          ),
          gpuMemoryBytes: unavailableMetric(
            'bytes',
            `gpu:${mapped.role}`,
            'GPU VRAM metric unavailable in Phase 1',
          ),
        },
        cpu: {
          userCpuUs: unavailableMetric(
            'microseconds',
            scope,
            'Remote process user CPU microseconds unavailable',
          ),
          systemCpuUs: unavailableMetric(
            'microseconds',
            scope,
            'Remote process system CPU microseconds unavailable',
          ),
          percentCpuUsage:
            metric.cpu?.percentCPUUsage !== undefined
              ? availableMetric(metric.cpu.percentCPUUsage, 'percent', scope)
              : unavailableMetric('percent', scope, 'Electron CPU percentage unavailable'),
        },
      });
    }

    if (processes.filter((p) => p.role === 'renderer').length > 1) {
      notes.push('Multiple renderer processes attributed independently by PID/generation.');
    }

    const endMs = this.#monotonicNow();
    const durationMs = Math.max(0, endMs - startMs);

    this.#seq += 1;
    this.#lastDurationMs = durationMs;
    this.#totalDurationMs += durationMs;
    if (durationMs > this.#maxDurationMs) {
      this.#maxDurationMs = durationMs;
    }
    if (durationMs > this.#overheadBudgetMs) {
      this.#budgetExceededCount += 1;
    }
    this.#durationsMs.push(durationMs);
    if (this.#durationsMs.length > this.#capacity) {
      this.#durationsMs.shift();
    }

    const snapshot: DiagnosticsSnapshot = {
      seq: this.#seq,
      capturedAt,
      monotonicMs: endMs,
      collectionDurationMs: durationMs,
      capabilities,
      processes,
      notes,
    };

    const writeIdx = (this.#head + this.#count) % this.#capacity;
    if (this.#count < this.#capacity) {
      this.#buffer[writeIdx] = snapshot;
      this.#count += 1;
    } else {
      this.#buffer[this.#head] = snapshot;
      this.#head = (this.#head + 1) % this.#capacity;
    }

    return snapshot;
  }

  exportSnapshots(): readonly DiagnosticsSnapshot[] {
    const out: DiagnosticsSnapshot[] = [];
    for (let i = 0; i < this.#count; i += 1) {
      const idx = (this.#head + i) % this.#capacity;
      const item = this.#buffer[idx];
      if (item !== undefined) {
        out.push(item);
      }
    }
    return out;
  }

  getLatestSnapshot(): DiagnosticsSnapshot | null {
    if (this.#count === 0) {
      return null;
    }
    const latestIdx = (this.#head + this.#count - 1) % this.#capacity;
    return this.#buffer[latestIdx] ?? null;
  }

  getOverheadReport(): DiagnosticsOverheadReport {
    const sorted = this.#durationsMs.toSorted((a, b) => a - b);
    const snapshots = this.exportSnapshots();
    const estimatedBufferBytes =
      snapshots.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(snapshots), 'utf8');
    return {
      sampleCount: this.#seq,
      lastDurationMs: this.#lastDurationMs,
      medianDurationMs: computePercentile(sorted, 50),
      p95DurationMs: computePercentile(sorted, 95),
      maxDurationMs: this.#maxDurationMs,
      totalDurationMs: this.#totalDurationMs,
      budgetMs: this.#overheadBudgetMs,
      budgetExceededCount: this.#budgetExceededCount,
      ringCapacity: this.#capacity,
      ringCount: this.#count,
      estimatedBufferBytes,
    };
  }

  clear(): void {
    this.#buffer.fill(undefined);
    this.#head = 0;
    this.#count = 0;
    this.#durationsMs.length = 0;
  }
}
