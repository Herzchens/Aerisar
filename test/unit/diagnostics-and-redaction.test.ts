import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DiagnosticsCollector } from '../../src/diagnostics/collector.ts';
import {
  exportSanitizedDiagnosticsReport,
  verifyExportContainsNoSensitivePatterns,
} from '../../src/diagnostics/exporter.ts';
import { probeDiagnosticCapabilities } from '../../src/diagnostics/probes.ts';
import { RingBufferLogger } from '../../src/logging/logger.ts';
import { REDACTED_MARKER } from '../../src/logging/redactor.ts';

describe('Diagnostics Engine: probes, role attribution, ring buffer, overhead, and redaction', () => {
  it('probes Node/Electron API availability accurately without enabling detailed tracing by default', () => {
    const nodeCap = probeDiagnosticCapabilities();
    assert.equal(nodeCap.runtimeRole, 'node-fixture');
    assert.equal(nodeCap.appGetAppMetrics.available, false);
    assert.equal(nodeCap.processGetBlinkMemoryInfo.available, false);
    assert.equal(nodeCap.processGetHeapStatistics.available, true);
    assert.equal(nodeCap.processMemoryUsage.available, true);
    assert.equal(nodeCap.processResourceUsage.available, true);
    assert.equal(nodeCap.cdpMemory.available, false);
    assert.equal(nodeCap.chromiumMemoryInfra.available, false);
    assert.equal(nodeCap.detailedTracingEnabled, false);

    const optInCap = probeDiagnosticCapabilities({
      runtimeRole: 'electron-main',
      detailedTracingEnabled: true,
      app: { getAppMetrics: () => [] },
      process: {
        getProcessMemoryInfo: async () => ({ private: 1024, shared: 256, residentSet: 2048 }),
        getBlinkMemoryInfo: () => ({ allocated: 512, total: 1024 }),
      },
      cdpMemoryAdapter: {
        available: true,
        sampleDomCounters: async () => ({ nodes: 100 }),
      },
      contentTracing: {
        getCategories: async () => ['v8', 'blink'],
      },
    });
    assert.equal(optInCap.runtimeRole, 'electron-main');
    assert.equal(optInCap.appGetAppMetrics.available, true);
    assert.equal(optInCap.processGetProcessMemoryInfo.available, true);
    assert.equal(optInCap.processGetBlinkMemoryInfo.available, true);
    assert.equal(optInCap.cdpMemory.available, true);
    assert.equal(optInCap.chromiumMemoryInfra.available, true);
  });

  it('attributes distinct Discord processes by PID/generation, converts KiB->bytes, and labels unavailable metrics', async () => {
    const collector = new DiagnosticsCollector({
      capacity: 12,
      overheadBudgetMs: 10,
      bindings: {
        runtimeRole: 'electron-main',
        app: {
          getAppMetrics: () => [
            {
              pid: 1000,
              type: 'Browser',
              creationTime: 1_700_000_000_000,
              cpu: { percentCPUUsage: 4.2 },
              memory: { workingSetSize: 100_000, privateBytes: 80_000 }, // KiB
            },
            {
              pid: 1001,
              type: 'Tab',
              creationTime: 1_700_000_001_000,
              cpu: { percentCPUUsage: 12.5 },
              memory: { workingSetSize: 500_000, privateBytes: 420_000 },
            },
            {
              pid: 1002,
              type: 'Tab',
              creationTime: 1_700_000_002_000,
              cpu: { percentCPUUsage: 1.5 },
              memory: { workingSetSize: 120_000, privateBytes: 90_000 },
            },
            {
              pid: 1003,
              type: 'GPU',
              creationTime: 1_700_000_000_500,
              cpu: { percentCPUUsage: 2.1 },
              memory: { workingSetSize: 200_000, privateBytes: 150_000 },
            },
            {
              pid: 1004,
              type: 'Utility',
              name: 'Network Service',
              creationTime: 1_700_000_000_700,
              memory: { workingSetSize: 50_000 },
            },
            {
              pid: 1005,
              type: 'Utility',
              name: 'Crashpad',
              creationTime: 1_700_000_000_100,
              memory: { workingSetSize: 10_000 },
            },
          ],
        },
        process: {
          pid: 1000,
          ppid: 500,
          getProcessMemoryInfo: async () => ({
            private: 80_000,
            shared: 20_000,
            residentSet: 100_000,
          }),
        },
      },
    });

    const snap = await collector.collectSnapshot();
    assert.equal(snap.processes.length, 6);

    const browser = snap.processes.find((p) => p.pid === 1000);
    assert.equal(browser?.role, 'browser');
    assert.equal(browser?.processGeneration, '1000:1700000000000');
    assert.equal(browser?.memory.workingSetBytes.available, true);
    if (browser?.memory.workingSetBytes.available) {
      assert.equal(browser.memory.workingSetBytes.value, 100_000 * 1024);
      assert.equal(browser.memory.workingSetBytes.unit, 'bytes');
    }
    if (browser?.memory.privateCommitBytes.available) {
      assert.equal(browser.memory.privateCommitBytes.value, 80_000 * 1024);
    }
    assert.equal(browser?.memory.gpuMemoryBytes.available, false);

    // Distinct renderers remain separate with independent generations
    const renderers = snap.processes.filter((p) => p.role === 'renderer');
    assert.equal(renderers.length, 2);
    assert.notEqual(renderers[0]?.processGeneration, renderers[1]?.processGeneration);
    assert.equal(renderers[0]?.memory.heapUsedBytes.available, false);

    const network = snap.processes.find((p) => p.pid === 1004);
    assert.equal(network?.role, 'utility');
    assert.equal(network?.utilityKind, 'network');
    assert.equal(network?.memory.privateCommitBytes.available, false);

    const crashpad = snap.processes.find((p) => p.pid === 1005);
    assert.equal(crashpad?.role, 'crashpad-handler');
  });

  it('maintains bounded ring buffer, measures low self-overhead, and redacts sensitive data on export', async () => {
    const logger = new RingBufferLogger({ capacity: 32, minLevel: 'info' });
    const fakeToken = ['mfa', 'SecretTokenExample1234567890'].join('.');
    const winHome = ['C:', 'Users', 'Alice Doe', 'AppData', 'Roaming', 'discord'].join('\\');
    const posixHome = ['', 'home', 'alice', '.config', 'discord'].join('/');
    logger.warn('diagnostics', `Token ${fakeToken} near ${winHome} and ${posixHome}`, {
      userId: '123456789012345678',
      token: fakeToken,
    });

    const collector = new DiagnosticsCollector({ capacity: 16, overheadBudgetMs: 10 });
    for (let i = 0; i < 30; i += 1) {
      await collector.collectSnapshot();
    }

    assert.equal(collector.size, 16);
    const exportedSnaps = collector.exportSnapshots();
    assert.equal(exportedSnaps.length, 16);
    assert.equal(exportedSnaps[0]?.seq, 15);
    assert.equal(exportedSnaps[15]?.seq, 30);

    const overhead = collector.getOverheadReport();
    assert.equal(overhead.sampleCount, 30);
    assert.equal(overhead.ringCapacity, 16);
    assert.equal(overhead.ringCount, 16);
    assert.equal(overhead.medianDurationMs < 10, true);
    assert.equal(overhead.estimatedBufferBytes > 0, true);

    const report = exportSanitizedDiagnosticsReport({
      collector,
      logger,
      maxSnapshots: 4,
      maxLogs: 8,
    });

    assert.equal(report.zeroTelemetry, true);
    assert.equal(report.localOnlyExport, true);
    assert.equal(verifyExportContainsNoSensitivePatterns(report), true);

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes(fakeToken), false);
    assert.equal(serialized.includes('Alice Doe'), false);
    assert.equal(serialized.includes('123456789012345678'), false);
    assert.equal(serialized.includes(REDACTED_MARKER), true);
    assert.equal(serialized.includes('[MaxDepth]'), false);

    collector.clear();
    assert.equal(collector.size, 0);
    assert.equal(collector.getOverheadReport().estimatedBufferBytes, 0);
  });
});

describe('Diagnostics export content', () => {
  it('keeps the measurements and structural labels of a many-process snapshot', async () => {
    const collector = new DiagnosticsCollector({
      bindings: {
        process: { pid: 1 },
        app: {
          getAppMetrics: () =>
            Array.from({ length: 12 }, (_, index) => ({
              pid: 100 + index,
              type: 'Tab',
              creationTime: 1,
              memory: { workingSetSize: 7000 + index, privateBytes: 10 },
            })),
        },
      },
    });
    await collector.collectSnapshot();
    const report = exportSanitizedDiagnosticsReport({ collector });
    const text = JSON.stringify(report);
    assert.doesNotMatch(text, /REDACTED_KEY|budget exhausted|MaxDepth/);
    assert.match(text, new RegExp(String(7011 * 1024)));
    assert.match(text, /appGetAppMetrics/);
    assert.match(text, /medianDurationMs/);
  });
});
