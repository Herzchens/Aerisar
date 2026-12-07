// Memory observability. Three different measurements, never to be conflated:
// - allocation sites still holding memory: sampled allocations alive when sampling stops;
// - allocation sites overall (churn indicator): sampled allocations including collected ones;
// - retaining paths (why an object is alive): not measured here, see `retainers.ts`.
// No forced GC, no heap snapshot capture, no object contents.
import { PROTECTED_ACTIVITIES, type ProtectedActivityState } from '../contracts/runtime.ts';
import type { DiagnosticsSnapshot, MetricField } from './collector.ts';

export interface ProcessGrowth {
  readonly role: string;
  readonly processGeneration: string;
  readonly samples: number;
  readonly spanMs: number;
  readonly workingSetDeltaBytes: number | null;
  readonly privateDeltaBytes: number | null;
  readonly heapUsedDeltaBytes: number | null;
}

function delta(first: MetricField, last: MetricField): number | null {
  return first.available && last.available ? last.value - first.value : null;
}

/** First-to-latest change per process generation; recycled PIDs are never compared. */
export function summarizeGrowth(snapshots: readonly DiagnosticsSnapshot[]): ProcessGrowth[] {
  const seen = new Map<string, { at: number; entry: DiagnosticsSnapshot['processes'][number] }[]>();
  for (const snapshot of snapshots) {
    for (const entry of snapshot.processes) {
      // Without a start time a recycled PID is indistinguishable: never compare it.
      if (entry.processGeneration.endsWith(':unknown')) {
        continue;
      }
      const list = seen.get(entry.processGeneration) ?? [];
      list.push({ at: snapshot.monotonicMs, entry });
      seen.set(entry.processGeneration, list);
    }
  }
  return [...seen].flatMap(([processGeneration, list]) => {
    const first = list[0];
    const last = list.at(-1);
    if (first === undefined || last === undefined || list.length < 2) {
      return [];
    }
    const { memory: before } = first.entry;
    const { memory: after } = last.entry;
    return [
      {
        role: last.entry.role,
        processGeneration,
        samples: list.length,
        spanMs: last.at - first.at,
        workingSetDeltaBytes: delta(before.workingSetBytes, after.workingSetBytes),
        privateDeltaBytes: delta(before.privateCommitBytes, after.privateCommitBytes),
        heapUsedDeltaBytes: delta(before.heapUsedBytes, after.heapUsedBytes),
      },
    ];
  });
}

type Listener = (...args: unknown[]) => void;

interface Emitter {
  on(event: string, listener: Listener): void;
  removeListener(event: string, listener: Listener): void;
}

export interface DebuggerLike extends Emitter {
  isAttached(): boolean;
  attach(): void;
  detach(): void;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface SamplingTarget extends Emitter {
  readonly debugger?: DebuggerLike;
  isDestroyed?(): boolean;
}

export type SamplingMode = 'retained' | 'allocated';
export type SamplingState = 'idle' | 'starting' | 'sampling' | 'stopping';
export type SamplingStart = 'started' | 'busy' | 'blocked-activity' | 'unavailable' | 'failed';
export type AbortReason =
  | 'activity'
  | 'debugger-detached'
  | 'navigation'
  | 'renderer-gone'
  | 'window-destroyed'
  | 'command-timeout'
  | 'command-failed'
  | 'deadline'
  | 'stopped-while-starting'
  | 'invalid-profile';

export interface AllocationReport {
  readonly kind: 'sampled-allocations-still-held' | 'all-sampled-allocations';
  readonly retainingPaths: 'not-measured';
  readonly durationMs: number;
  /** Sampled estimate, not an exact byte count. */
  readonly sampledBytes: number;
  readonly sites: readonly { readonly site: string; readonly bytes: number }[];
  readonly omittedSites: number;
  /** True when the profile exceeded the processing bounds. */
  readonly truncated: boolean;
  readonly invalidNodes: number;
}

export type SamplingOutcome =
  | { readonly status: 'complete'; readonly report: AllocationReport }
  | { readonly status: 'aborted'; readonly reason: AbortReason };

export interface SamplingLimits {
  readonly samplingMs: number;
  readonly commandMs: number;
  /** Covers attach to detach, whatever state the session is in. */
  readonly deadlineMs: number;
  readonly activityPollMs: number;
}

const DEFAULT_LIMITS: SamplingLimits = {
  samplingMs: 120_000,
  commandMs: 10_000,
  deadlineMs: 150_000,
  activityPollMs: 1000,
};
const SAMPLING_INTERVAL_BYTES = 32_768;
const MAX_NODES = 50_000;
const MAX_SITES = 5000;
const TOP_SITES = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Labels come from the page: keep a short, inert subset and drop identifier-like runs.
function label(value: unknown): string {
  return typeof value === 'string'
    ? value
        .slice(0, 200)
        .replace(/[^A-Za-z0-9_$. ()[\]-]/g, '_')
        .replace(/\d{6,}|[A-Za-z0-9_-]{32,}/g, '#')
        .slice(0, 80)
    : '';
}

function siteOf(callFrame: unknown): string {
  const frame = isRecord(callFrame) ? callFrame : {};
  const url = typeof frame['url'] === 'string' ? frame['url'] : '';
  // Keep the script's file name only; full URLs and paths can carry identifiers.
  const file = label(url.split(/[?#]/)[0]?.split(/[/\\]/).at(-1));
  const line = frame['lineNumber'];
  const location =
    file === ''
      ? '(native)'
      : `${file}:${typeof line === 'number' && Number.isSafeInteger(line) && line >= 0 ? line + 1 : 0}`;
  return `${label(frame['functionName']) || '(anonymous)'} ${location}`;
}

function summarize(head: unknown, mode: SamplingMode, durationMs: number): AllocationReport | null {
  if (!isRecord(head) || !Array.isArray(head['children'])) {
    return null;
  }
  const sites = new Map<string, number>();
  const pending: unknown[] = [head];
  let sampledBytes = 0;
  let invalidNodes = 0;
  let truncated = false;
  let accepted = 1;
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isRecord(node)) {
      invalidNodes += 1;
      continue;
    }
    const children = Array.isArray(node['children']) ? node['children'] : [];
    for (const child of children) {
      if (accepted >= MAX_NODES) {
        truncated = true;
        break;
      }
      pending.push(child);
      accepted += 1;
    }
    const bytes = node['selfSize'];
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      invalidNodes += 1;
      continue;
    }
    if (bytes === 0) {
      continue;
    }
    sampledBytes += bytes;
    const site = siteOf(node['callFrame']);
    if (sites.has(site) || sites.size < MAX_SITES) {
      sites.set(site, (sites.get(site) ?? 0) + bytes);
    } else {
      truncated = true;
    }
  }
  return {
    kind: mode === 'retained' ? 'sampled-allocations-still-held' : 'all-sampled-allocations',
    retainingPaths: 'not-measured',
    durationMs,
    sampledBytes,
    sites: [...sites]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, TOP_SITES)
      .map(([site, bytes]) => ({ site, bytes })),
    omittedSites: Math.max(0, sites.size - TOP_SITES),
    truncated,
    invalidNodes,
  };
}

function scheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

interface Session {
  readonly debug: DebuggerLike;
  readonly mode: SamplingMode;
  readonly startedAt: number;
  readonly done: Promise<SamplingOutcome>;
  readonly resolve: (outcome: SamplingOutcome) => void;
  readonly cleanups: (() => void)[];
  /** True only between our successful attach and the loss of that attachment. */
  owned: boolean;
  ended: boolean;
}

export function createAllocationSampler(options: {
  readonly target: () => SamplingTarget | null;
  /** Every activity must be known to be inactive; unknown blocks sampling. */
  readonly activities: () => ProtectedActivityState;
  readonly limits?: SamplingLimits;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}): {
  state: () => SamplingState;
  start: (mode?: SamplingMode) => Promise<SamplingStart>;
  stop: () => Promise<SamplingOutcome | null>;
} {
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? scheduleTimeout;
  const limits = options.limits ?? DEFAULT_LIMITS;
  let state: SamplingState = 'idle';
  let session: Session | null = null;

  const idle = (): boolean => {
    try {
      const current = options.activities();
      return PROTECTED_ACTIVITIES.every((name) => current[name] === 'inactive');
    } catch {
      return false;
    }
  };

  // The single exit: releases timers and listeners, then the debugger if it is still ours.
  const end = (current: Session, outcome: SamplingOutcome): void => {
    if (current.ended) {
      return;
    }
    current.ended = true;
    for (const cleanup of current.cleanups) {
      try {
        cleanup();
      } catch {
        // A destroyed window can refuse listener removal.
      }
    }
    if (current.owned) {
      current.owned = false;
      try {
        current.debug.detach();
      } catch {
        // Already gone with its window.
      }
    }
    state = 'idle';
    current.resolve(outcome);
  };
  const abort = (current: Session, reason: AbortReason): void => {
    end(current, { status: 'aborted', reason });
  };

  const command = async (
    current: Session,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    const cancel = schedule(() => abort(current, 'command-timeout'), limits.commandMs);
    try {
      return await Promise.race([current.debug.sendCommand(method, params), current.done]);
    } finally {
      cancel();
    }
  };

  const watch = (current: Session, target: SamplingTarget): void => {
    const listen = (emitter: Emitter, event: string, listener: Listener): void => {
      emitter.on(event, listener);
      current.cleanups.push(() => emitter.removeListener(event, listener));
    };
    listen(current.debug, 'detach', () => {
      current.owned = false;
      abort(current, 'debugger-detached');
    });
    listen(target, 'did-start-navigation', (details) => {
      if (isRecord(details) && details['isMainFrame'] === true && !details['isSameDocument']) {
        abort(current, 'navigation');
      }
    });
    listen(target, 'render-process-gone', () => abort(current, 'renderer-gone'));
    listen(target, 'destroyed', () => abort(current, 'window-destroyed'));
    current.cleanups.push(schedule(() => abort(current, 'deadline'), limits.deadlineMs));

    let cancelPoll: (() => void) | undefined;
    const poll = (): void => {
      cancelPoll = schedule(() => {
        if (idle()) {
          poll();
        } else {
          abort(current, 'activity');
        }
      }, limits.activityPollMs);
    };
    poll();
    current.cleanups.push(() => cancelPoll?.());
  };

  const finish = async (current: Session): Promise<void> => {
    try {
      const result = await command(current, 'HeapProfiler.stopSampling');
      const profile = isRecord(result) ? result['profile'] : null;
      const report = summarize(
        isRecord(profile) ? profile['head'] : null,
        current.mode,
        now() - current.startedAt,
      );
      if (report === null) {
        abort(current, 'invalid-profile');
      } else {
        end(current, { status: 'complete', report });
      }
    } catch {
      abort(current, 'command-failed');
    }
  };

  const stop = (): Promise<SamplingOutcome | null> => {
    const current = session;
    if (current === null) {
      return Promise.resolve(null);
    }
    if (state === 'starting') {
      abort(current, 'stopped-while-starting');
    } else if (state === 'sampling') {
      state = 'stopping';
      void finish(current);
    }
    // Repeated calls, including after completion, observe the same outcome.
    return current.done;
  };

  const start = async (mode: SamplingMode = 'retained'): Promise<SamplingStart> => {
    if (state !== 'idle') {
      return 'busy';
    }
    const target = options.target();
    const debug = target?.debugger;
    // A debugger someone else attached is never taken over.
    if (target === null || debug === undefined || target.isDestroyed?.() || debug.isAttached()) {
      return 'unavailable';
    }
    if (!idle()) {
      return 'blocked-activity';
    }
    const { promise, resolve } = Promise.withResolvers<SamplingOutcome>();
    const current: Session = {
      debug,
      mode,
      startedAt: now(),
      done: promise,
      resolve,
      cleanups: [],
      owned: false,
      ended: false,
    };
    session = current;
    state = 'starting';
    try {
      debug.attach();
      current.owned = true;
      watch(current, target);
      const collected = mode === 'allocated';
      await command(current, 'HeapProfiler.startSampling', {
        samplingInterval: SAMPLING_INTERVAL_BYTES,
        includeObjectsCollectedByMajorGC: collected,
        includeObjectsCollectedByMinorGC: collected,
      });
    } catch {
      abort(current, 'command-failed');
    }
    if (current.ended) {
      return 'failed';
    }
    state = 'sampling';
    current.cleanups.push(schedule(() => void stop(), limits.samplingMs));
    return 'started';
  };

  return { state: () => state, start, stop };
}
