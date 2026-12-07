import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DiagnosticsCollector } from '../../src/diagnostics/collector.ts';
import {
  createAllocationSampler,
  summarizeGrowth,
  type SamplingTarget,
} from '../../src/diagnostics/memory.ts';

const MB = 1024 * 1024;

const frame = (functionName: string, url: string) => ({ functionName, url, lineNumber: 2 });

function fakeTarget(overrides: { audible?: boolean; attached?: boolean; fail?: string } = {}) {
  const commands: string[] = [];
  let attached = overrides.attached ?? false;
  const profile = {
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
  const target: SamplingTarget = {
    isDestroyed: () => false,
    isCurrentlyAudible: () => overrides.audible ?? false,
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
      },
      detach: () => {
        attached = false;
      },
      sendCommand: (method) => {
        commands.push(method);
        if (method === overrides.fail) {
          return Promise.reject(new Error('cdp'));
        }
        return Promise.resolve(method === 'HeapProfiler.stopSampling' ? { profile } : {});
      },
    },
  };
  return { target, commands, attached: () => attached };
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
});

describe('On-demand allocation sampling', () => {
  it('reports retained allocations by call site without URLs, then detaches', async () => {
    const fake = fakeTarget();
    const sampler = createAllocationSampler({ target: () => fake.target });
    assert.equal(await sampler.start(), 'started');
    assert.equal(await sampler.start(), 'busy');
    const report = await sampler.stop();
    assert.equal(report?.retainedBytes, 4 * MB);
    assert.deepEqual(report?.sites[0], { site: 'grow web.abc.js:3', bytes: 3 * MB });
    assert.ok(!JSON.stringify(report).includes('secret'));
    assert.equal(fake.attached(), false);
    assert.ok(!fake.commands.some((command) => /collectGarbage|takeHeapSnapshot/.test(command)));
    assert.equal(await sampler.stop(), null);
  });

  it('refuses during audible media, a foreign debugger or a missing window', async () => {
    for (const [target, expected] of [
      [fakeTarget({ audible: true }).target, 'protected'],
      [fakeTarget({ attached: true }).target, 'unavailable'],
      [null, 'unavailable'],
    ] as const) {
      const sampler = createAllocationSampler({ target: () => target });
      assert.equal(await sampler.start(), expected);
    }
  });

  it('detaches when the protocol fails and stops itself after the time limit', async () => {
    const failing = fakeTarget({ fail: 'HeapProfiler.startSampling' });
    const sampler = createAllocationSampler({ target: () => failing.target });
    assert.equal(await sampler.start(), 'unavailable');
    assert.equal(failing.attached(), false);

    const fake = fakeTarget();
    const expiry: (() => void)[] = [];
    const limited = createAllocationSampler({
      target: () => fake.target,
      schedule: (callback) => {
        expiry.push(callback);
        return () => {};
      },
    });
    await limited.start();
    expiry[0]?.();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.attached(), false);
    assert.equal((await limited.stop())?.retainedBytes, 4 * MB);
  });
});
