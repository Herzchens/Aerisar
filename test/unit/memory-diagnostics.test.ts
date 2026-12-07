import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_PROTECTED_ACTIVITIES,
  type ProtectedActivityState,
} from '../../src/contracts/runtime.ts';
import { DiagnosticsCollector } from '../../src/diagnostics/collector.ts';
import {
  createAllocationSampler,
  summarizeGrowth,
  type SamplingMode,
  type SamplingTarget,
} from '../../src/diagnostics/memory.ts';

const MB = 1024 * 1024;
const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 2 });
const settle = () => new Promise((resolve) => setImmediate(resolve));

const inactive = Object.fromEntries(
  Object.keys(DEFAULT_PROTECTED_ACTIVITIES).map((name) => [name, 'inactive']),
) as unknown as ProtectedActivityState;

const goodProfile = {
  head: {
    callFrame: frame('(root)', ''),
    selfSize: 0,
    children: [
      {
        callFrame: frame('grow', 'https://discord.com/assets/web.abc.js?token=secret'),
        selfSize: 3 * MB,
        children: [{ callFrame: frame('leaf', ''), selfSize: MB, children: [] }],
      },
    ],
  },
};

function fakeTarget(
  options: { attached?: boolean; fail?: string; hang?: string; profile?: unknown } = {},
) {
  const commands: { method: string; params?: Record<string, unknown> | undefined }[] = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const on = (event: string, listener: (...args: unknown[]) => void) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
  };
  const off = (event: string, listener: (...args: unknown[]) => void) => {
    listeners.get(event)?.delete(listener);
  };
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) {
      listener(...args);
    }
  };
  const state = { attached: options.attached ?? false, detaches: 0 };
  const target: SamplingTarget = {
    isDestroyed: () => false,
    on,
    removeListener: off,
    debugger: {
      isAttached: () => state.attached,
      attach: () => {
        state.attached = true;
      },
      detach: () => {
        state.attached = false;
        state.detaches += 1;
      },
      on,
      removeListener: off,
      sendCommand: (method, params) => {
        commands.push({ method, params });
        if (method === options.hang) {
          return new Promise(() => {});
        }
        if (method === options.fail) {
          return Promise.reject(new Error('cdp'));
        }
        return Promise.resolve(
          method === 'HeapProfiler.stopSampling' ? { profile: options.profile ?? goodProfile } : {},
        );
      },
    },
  };
  const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
  return { target, commands, state, emit, count };
}

function manualClock() {
  const timers: { callback: () => void; delayMs: number; live: boolean }[] = [];
  return {
    schedule: (callback: () => void, delayMs: number) => {
      const timer = { callback, delayMs, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    fire: (delayMs: number) => {
      for (const timer of timers.filter((entry) => entry.live && entry.delayMs === delayMs)) {
        timer.live = false;
        timer.callback();
      }
    },
    live: () => timers.filter((entry) => entry.live).length,
  };
}

function sampler(
  fake: ReturnType<typeof fakeTarget> | null,
  extra: { activities?: () => ProtectedActivityState } = {},
) {
  const clock = manualClock();
  const instance = createAllocationSampler({
    target: () => fake?.target ?? null,
    activities: extra.activities ?? (() => inactive),
    schedule: clock.schedule,
    limits: { samplingMs: 1000, commandMs: 100, deadlineMs: 5000, activityPollMs: 10 },
  });
  return { ...instance, clock };
}

describe('Retained memory growth', () => {
  it('compares only samples of the same process generation', async () => {
    let call = 0;
    const collector = new DiagnosticsCollector({
      bindings: {
        process: { pid: 1 },
        app: {
          getAppMetrics: () => {
            call += 1;
            return [
              {
                pid: 2,
                type: 'Tab',
                creationTime: 10,
                memory: { workingSetSize: 1000 * call, privateBytes: 500 * call },
              },
              // A recycled pid with a new creation time is a different process.
              { pid: 3, type: 'Tab', creationTime: call, memory: { workingSetSize: 1 } },
            ];
          },
        },
      },
    });
    await collector.collectSnapshot();
    await collector.collectSnapshot();
    const growth = summarizeGrowth(collector.exportSnapshots());
    const child = growth.find((entry) => entry.processGeneration === '2:10');
    assert.equal(child?.samples, 2);
    assert.equal(child?.workingSetDeltaBytes, 1000 * 1024);
    assert.equal(child?.privateDeltaBytes, 500 * 1024);
    assert.equal(child?.heapUsedDeltaBytes, null);
    assert.ok(!growth.some((entry) => entry.processGeneration.startsWith('3:')));
  });

  it('never compares processes whose identity is unknown', async () => {
    let call = 0;
    const collector = new DiagnosticsCollector({
      bindings: {
        process: { pid: 1 },
        app: {
          getAppMetrics: () => {
            call += 1;
            return [{ pid: 4, type: 'Tab', memory: { workingSetSize: 1000 * call } }];
          },
        },
      },
    });
    await collector.collectSnapshot();
    await collector.collectSnapshot();
    const growth = summarizeGrowth(collector.exportSnapshots());
    assert.ok(!growth.some((entry) => entry.processGeneration.startsWith('4:')));
  });
});

describe('Allocation sampling lifecycle', () => {
  it('moves through one lifecycle and returns the same result for repeated stops', async () => {
    const fake = fakeTarget();
    const run = sampler(fake);
    assert.equal(run.state(), 'idle');
    const starting = run.start();
    assert.equal(run.state(), 'starting');
    assert.equal(await run.start(), 'busy');
    assert.equal(await starting, 'started');
    assert.equal(run.state(), 'sampling');
    const first = run.stop();
    assert.equal(run.state(), 'stopping');
    assert.equal(await run.start(), 'busy');
    const [a, b] = await Promise.all([first, run.stop()]);
    assert.equal(a, b);
    assert.equal(await run.stop(), a);
    assert.equal(a?.status, 'complete');
    assert.equal(run.state(), 'idle');
    assert.equal(fake.state.detaches, 1);
    assert.equal(fake.count(), 0);
    assert.equal(run.clock.live(), 0);
  });

  it('fails closed unless every protected activity is known to be inactive', async () => {
    for (const activities of [
      DEFAULT_PROTECTED_ACTIVITIES,
      { ...inactive, voice: 'unknown' as const },
      { ...inactive, media: 'active' as const },
      // A probe that omits an activity has not established anything about it.
      {} as ProtectedActivityState,
      Object.fromEntries(
        Object.entries(inactive).filter(([name]) => name !== 'orionQuests'),
      ) as unknown as ProtectedActivityState,
    ]) {
      const fake = fakeTarget();
      assert.equal(
        await sampler(fake, { activities: () => activities }).start(),
        'blocked-activity',
      );
      assert.equal(fake.state.attached, false);
    }
  });

  it('aborts when an activity starts during sampling', async () => {
    const fake = fakeTarget();
    let current = inactive;
    const run = sampler(fake, { activities: () => current });
    await run.start();
    current = { ...inactive, voice: 'active' };
    run.clock.fire(10);
    await settle();
    assert.deepEqual(await run.stop(), { status: 'aborted', reason: 'activity' });
    assert.equal(fake.state.attached, false);
  });

  it('never detaches a debugger it does not own', async () => {
    const foreign = fakeTarget({ attached: true });
    assert.equal(await sampler(foreign).start(), 'unavailable');
    assert.equal(foreign.state.detaches, 0);

    const taken = fakeTarget();
    const run = sampler(taken);
    await run.start();
    // Someone else detaches us and attaches their own client.
    taken.emit('detach', {}, 'replaced');
    await settle();
    assert.deepEqual(await run.stop(), { status: 'aborted', reason: 'debugger-detached' });
    assert.equal(taken.state.detaches, 0);
    assert.equal(run.state(), 'idle');
  });

  it('aborts on navigation, renderer loss and window destruction', async () => {
    for (const [event, args, reason] of [
      ['did-start-navigation', [{ isMainFrame: true, isSameDocument: false }], 'navigation'],
      ['render-process-gone', [{}], 'renderer-gone'],
      ['destroyed', [], 'window-destroyed'],
    ] as const) {
      const fake = fakeTarget();
      const run = sampler(fake);
      await run.start();
      fake.emit(event, ...args);
      await settle();
      assert.deepEqual(await run.stop(), { status: 'aborted', reason }, event);
      assert.equal(fake.count(), 0, event);
    }
    const fake = fakeTarget();
    const run = sampler(fake);
    await run.start();
    fake.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    assert.equal(run.state(), 'sampling');
  });

  it('bounds commands that never resolve, while starting and while stopping', async () => {
    for (const hang of ['HeapProfiler.startSampling', 'HeapProfiler.stopSampling']) {
      for (const delay of [100, 5000]) {
        const fake = fakeTarget({ hang });
        const run = sampler(fake);
        const starting = run.start();
        await settle();
        const stopping = hang === 'HeapProfiler.stopSampling' ? run.stop() : null;
        run.clock.fire(delay);
        assert.equal(await starting, stopping === null ? 'failed' : 'started', hang);
        const outcome = await (stopping ?? run.stop());
        assert.equal(outcome?.status, 'aborted', `${hang} ${delay}`);
        assert.equal(run.state(), 'idle');
        assert.equal(fake.state.attached, false);
        assert.equal(run.clock.live(), 0);
      }
    }
  });

  it('stops by itself at the sampling limit', async () => {
    const fake = fakeTarget();
    const run = sampler(fake);
    await run.start();
    run.clock.fire(1000);
    await settle();
    assert.equal((await run.stop())?.status, 'complete');
    assert.equal(fake.state.attached, false);
  });
});

async function collect(profile: unknown, mode: SamplingMode = 'retained') {
  const fake = fakeTarget({ profile });
  const run = sampler(fake);
  await run.start(mode);
  return { outcome: await run.stop(), fake };
}

describe('Allocation profile handling', () => {
  it('labels what was measured and never claims retaining paths', async () => {
    for (const [mode, collected, kind] of [
      ['retained', false, 'sampled-allocations-still-held'],
      ['allocated', true, 'all-sampled-allocations'],
    ] as const) {
      const { outcome, fake } = await collect(goodProfile, mode);
      assert.ok(outcome?.status === 'complete');
      assert.equal(outcome.report.kind, kind);
      assert.equal(outcome.report.retainingPaths, 'not-measured');
      assert.equal(outcome.report.sampledBytes, 4 * MB);
      assert.equal(outcome.report.truncated, false);
      assert.deepEqual(outcome.report.sites[0], { site: 'grow web.abc.js:3', bytes: 3 * MB });
      const start = fake.commands.find((c) => c.method === 'HeapProfiler.startSampling');
      assert.equal(start?.params?.['includeObjectsCollectedByMajorGC'], collected);
      assert.ok(!fake.commands.some((c) => /collectGarbage|takeHeapSnapshot/.test(c.method)));
    }
  });

  it('rejects a malformed profile', async () => {
    for (const profile of [null, {}, { head: 5 }]) {
      const { outcome } = await collect(profile === null ? 'x' : profile);
      assert.deepEqual(outcome, { status: 'aborted', reason: 'invalid-profile' });
    }
  });

  it('sanitizes labels, skips bad values and reports truncation', async () => {
    const hostile = {
      callFrame: {
        functionName: `u123456789012345678\n<img src=x> ${'a'.repeat(500)}`,
        url: 'file:///C:/Users/sample/secret-9999999999.js',
        lineNumber: -4,
      },
      selfSize: 10,
      children: [],
    };
    const wide = Array.from({ length: 60_000 }, () => ({ selfSize: 1, children: [] }));
    const { outcome } = await collect({
      head: {
        selfSize: Number.NaN,
        children: [hostile, null, { selfSize: -1 }, ...wide],
      },
    });
    assert.ok(outcome?.status === 'complete');
    const { report } = outcome;
    assert.equal(report.truncated, true);
    assert.ok(report.invalidNodes >= 3);
    assert.ok(report.sites.every(({ site }) => site.length <= 170));
    assert.doesNotMatch(JSON.stringify(report), /123456789012345678|9999999999|<|Users/);
  });
});
