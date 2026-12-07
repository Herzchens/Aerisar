import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { createPackageFromStreams, type AsarFileStream } from '@electron/asar';
import {
  extractAsarEntryBytes,
  readAsarIndex,
  readAsarIndexSync,
} from '../../src/compatibility/asar-reader.ts';
import {
  probeDesktopCoreStartupObject,
  probeOfflineDesktopCoreModule,
  probeRuntimeCapabilities,
  satisfiesElectronRange,
} from '../../src/compatibility/probe.ts';
import { classifyAsarFile, inspectInstallationTopology } from '../../src/compatibility/topology.ts';
import { buildAsarFixture } from '../../src/packaging/asar-packager.ts';

async function writeSyntheticAsar(
  destPath: string,
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
): Promise<void> {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const sorted = files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const streams: AsarFileStream[] = sorted.map((f) => {
    const buf = Buffer.from(f.content, 'utf8');
    return {
      type: 'file',
      path: f.path,
      unpacked: false,
      stat: { mode: 0o644, size: buf.byteLength },
      streamGenerator: () => Readable.from(buf),
    };
  });
  await createPackageFromStreams(destPath, streams);
}

async function createStockAsar(destPath: string, electronVersion = '44.9.3'): Promise<void> {
  await writeSyntheticAsar(destPath, [
    {
      path: 'package.json',
      content: JSON.stringify({
        name: 'discord',
        main: 'bundle.js',
        license: 'UNLICENSED',
        devDependencies: { electron: electronVersion },
      }),
    },
    {
      path: 'bundle.js',
      content: 'module.exports = { syntheticStock: true };\n',
    },
    {
      path: 'splashScreenPreload.js',
      content: '// synthetic preload placeholder\n',
    },
  ]);
}

async function createVencordWrapperAsar(destPath: string): Promise<void> {
  await writeSyntheticAsar(destPath, [
    {
      path: 'package.json',
      content: JSON.stringify({ name: 'discord', main: 'index.js' }),
    },
    {
      path: 'index.js',
      content: 'require("./mock/Vencord/dist/patcher.js");\n',
    },
  ]);
}

async function createOpenAsar(destPath: string): Promise<void> {
  await writeSyntheticAsar(destPath, [
    {
      path: 'package.json',
      content: JSON.stringify({
        name: 'openasar',
        productName: 'OpenAsar',
        main: 'src/index.js',
      }),
    },
    {
      path: 'src/index.js',
      content: '// synthetic openasar entry\n',
    },
  ]);
}

async function createAerisarReleaseAsar(releaseDir: string): Promise<string> {
  const res = await buildAsarFixture({
    outputDir: releaseDir,
    version: '0.1.0-alpha.0',
    channel: 'dev',
    commitSha: '1234567890abcdef',
    bundleCode: Buffer.from(
      'module.exports = { bootPhase0Fixture: () => ({ ok: true, value: { observeOnly: true } }) };\n',
    ),
    licenseText: Buffer.from('AGPL-3.0-only\n'),
    noticeText: Buffer.from('Aerisar OpenAsar GooseMod\nItztli Herzchen (Herzchens)\n'),
    creditsText: Buffer.from('Aerisar OpenAsar GooseMod\nItztli Herzchen (Herzchens)\n'),
  });
  if (!res.ok) {
    throw new Error(res.error.message);
  }
  return res.value.asarPath;
}

describe('Compatibility: ASAR reader, topology recognition, and runtime probe', () => {
  it('reads ASAR indices synchronously and asynchronously and rejects corrupt headers', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-asar-read-'));
    try {
      const stockPath = path.join(tmpDir, 'stock.asar');
      await createStockAsar(stockPath);

      const asyncIndex = await readAsarIndex(stockPath);
      const syncIndex = readAsarIndexSync(stockPath);
      assert.equal(asyncIndex.ok, true);
      assert.equal(syncIndex.ok, true);
      if (asyncIndex.ok && syncIndex.ok) {
        assert.deepEqual(
          asyncIndex.value.entries.map((e) => e.path),
          ['bundle.js', 'package.json', 'splashScreenPreload.js'],
        );
        assert.equal(syncIndex.value.entries.length, 3);
      }

      const pkgRes = await extractAsarEntryBytes(stockPath, 'package.json', {
        verifyEntryIntegrity: true,
      });
      assert.equal(pkgRes.ok, true);
      if (pkgRes.ok) {
        assert.match(pkgRes.value.toString('utf8'), /"main":\s*"bundle\.js"/);
      }

      const corruptPath = path.join(tmpDir, 'corrupt.asar');
      await fs.writeFile(corruptPath, Buffer.from('not-an-asar-header-payload'));
      const corruptRes = await readAsarIndex(corruptPath);
      assert.equal(corruptRes.ok, false);
      if (!corruptRes.ok) {
        assert.equal(corruptRes.error.code, 'INTEGRITY_MISMATCH');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('recognizes stock, vencord, aerisar, combined, openasar-migration, and unknown topologies', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-topo-'));
    try {
      const releaseDir = path.join(tmpDir, 'release');
      const aerisarAsarPath = await createAerisarReleaseAsar(releaseDir);

      // 1. Stock
      const stockResDir = path.join(tmpDir, 'host-1.0.9271', 'resources');
      await createStockAsar(path.join(stockResDir, 'app.asar'));
      await fs.writeFile(
        path.join(stockResDir, 'build_info.json'),
        JSON.stringify({ releaseChannel: 'stable', version: '1.0.9271' }),
      );
      await fs.mkdir(path.join(stockResDir, 'bootstrap'), { recursive: true });
      await fs.writeFile(
        path.join(stockResDir, 'bootstrap', 'manifest.json'),
        JSON.stringify({ discord_desktop_core: 0, discord_erlpack: 0 }),
      );

      const stockTopo = await inspectInstallationTopology(stockResDir);
      assert.equal(stockTopo.ok, true);
      if (stockTopo.ok) {
        assert.equal(stockTopo.value.topology, 'stock');
        assert.equal(stockTopo.value.targetRelativeFile, 'app.asar');
        assert.equal(stockTopo.value.hostVersion, '1.0.9271');
        assert.equal(stockTopo.value.releaseChannel, 'stable');
        assert.equal(stockTopo.value.electronVersionHint, '44.9.3');
        assert.deepEqual(stockTopo.value.bootstrapManifestModules, [
          'discord_desktop_core',
          'discord_erlpack',
        ]);
      }

      // 2. Vencord
      const vencordResDir = path.join(tmpDir, 'vencord-fixture', 'resources');
      await createVencordWrapperAsar(path.join(vencordResDir, 'app.asar'));
      await createStockAsar(path.join(vencordResDir, '_app.asar'));
      const vencordTopo = await inspectInstallationTopology(vencordResDir);
      assert.equal(vencordTopo.ok, true);
      if (vencordTopo.ok) {
        assert.equal(vencordTopo.value.topology, 'vencord');
        assert.equal(vencordTopo.value.targetRelativeFile, '_app.asar');
        assert.equal(vencordTopo.value.vencordDetected, true);
      }

      // 3. Aerisar standalone with valid stock backup (and missing backup check)
      const aerisarResDir = path.join(tmpDir, 'aerisar-fixture', 'resources');
      await fs.mkdir(aerisarResDir, { recursive: true });
      await fs.copyFile(aerisarAsarPath, path.join(aerisarResDir, 'app.asar'));
      await createStockAsar(path.join(aerisarResDir, 'aerisar-stock.asar'));
      const aerisarTopo = await inspectInstallationTopology(aerisarResDir);
      assert.equal(aerisarTopo.ok, true);
      if (aerisarTopo.ok) {
        assert.equal(aerisarTopo.value.topology, 'aerisar');
        assert.equal(aerisarTopo.value.stockBackupStatus, 'present-valid');
      }

      // Recursive backup check: if aerisar-stock.asar is actually Aerisar, flag invalid-or-recursive
      await fs.copyFile(aerisarAsarPath, path.join(aerisarResDir, 'aerisar-stock.asar'));
      const recursiveTopo = await inspectInstallationTopology(aerisarResDir);
      assert.equal(recursiveTopo.ok, true);
      if (recursiveTopo.ok) {
        assert.equal(recursiveTopo.value.stockBackupStatus, 'invalid-or-recursive');
      }

      // 4. Combined (Vencord + Aerisar + valid stock backup)
      const combinedResDir = path.join(tmpDir, 'combined-fixture', 'resources');
      await createVencordWrapperAsar(path.join(combinedResDir, 'app.asar'));
      await fs.copyFile(aerisarAsarPath, path.join(combinedResDir, '_app.asar'));
      await createStockAsar(path.join(combinedResDir, 'aerisar-stock.asar'));
      const combinedTopo = await inspectInstallationTopology(combinedResDir);
      assert.equal(combinedTopo.ok, true);
      if (combinedTopo.ok) {
        assert.equal(combinedTopo.value.topology, 'combined');
        assert.equal(combinedTopo.value.vencordDetected, true);
        assert.equal(combinedTopo.value.stockBackupStatus, 'present-valid');
      }

      // 5. OpenAsar migration with and without backup
      const oaNoBackupDir = path.join(tmpDir, 'oa-no-backup', 'resources');
      await createOpenAsar(path.join(oaNoBackupDir, 'app.asar'));
      const oaNoBackupTopo = await inspectInstallationTopology(oaNoBackupDir);
      assert.equal(oaNoBackupTopo.ok, true);
      if (oaNoBackupTopo.ok) {
        assert.equal(oaNoBackupTopo.value.topology, 'openasar-migration');
        assert.equal(oaNoBackupTopo.value.migrationBackupRelativeFile, null);
      }

      const oaWithBackupDir = path.join(tmpDir, 'oa-with-backup', 'resources');
      await createOpenAsar(path.join(oaWithBackupDir, 'app.asar'));
      await createStockAsar(path.join(oaWithBackupDir, 'app.asar.backup'));
      const oaWithBackupTopo = await inspectInstallationTopology(oaWithBackupDir);
      assert.equal(oaWithBackupTopo.ok, true);
      if (oaWithBackupTopo.ok) {
        assert.equal(oaWithBackupTopo.value.topology, 'openasar-migration');
        assert.equal(oaWithBackupTopo.value.migrationBackupRelativeFile, 'app.asar.backup');
      }

      // 6. Unknown topologies: BetterDiscord, Vencord missing _app.asar, unrecognized wrapper
      const bdDir = path.join(tmpDir, 'bd-fixture', 'resources');
      await writeSyntheticAsar(path.join(bdDir, 'app.asar'), [
        { path: 'package.json', content: JSON.stringify({ name: 'discord', main: 'index.js' }) },
        { path: 'index.js', content: 'require("betterdiscord");\n' },
      ]);
      const bdClass = await classifyAsarFile(path.join(bdDir, 'app.asar'));
      assert.equal(bdClass.kind, 'betterdiscord');
      const bdTopo = await inspectInstallationTopology(bdDir);
      assert.equal(bdTopo.ok, true);
      if (bdTopo.ok) {
        assert.equal(bdTopo.value.topology, 'unknown');
      }

      const brokenVencordDir = path.join(tmpDir, 'broken-vencord', 'resources');
      await createVencordWrapperAsar(path.join(brokenVencordDir, 'app.asar'));
      const brokenVencordTopo = await inspectInstallationTopology(brokenVencordDir);
      assert.equal(brokenVencordTopo.ok, true);
      if (brokenVencordTopo.ok) {
        assert.equal(brokenVencordTopo.value.topology, 'unknown');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('evaluates Electron semver ranges, desktopCore contracts, and GPU compatibility probes', async () => {
    assert.equal(satisfiesElectronRange('44.9.3', '>=33.0.0'), true);
    assert.equal(satisfiesElectronRange('44.11.5', '>=33.0.0 <45.0.0'), true);
    assert.equal(satisfiesElectronRange('32.0.0', '>=33.0.0'), false);
    assert.equal(satisfiesElectronRange('not-a-version', '>=33.0.0'), false);

    const validRuntimeContract = probeDesktopCoreStartupObject({
      Constants: {},
      GPUSettings: {},
      analytics: {},
      appSettings: {},
      autoStart: {},
      buildInfo: {},
      crashReporterSetup: {},
      logger: {},
      paths: {},
      splashScreen: {},
      updater: {},
    });
    assert.equal(validRuntimeContract.status, 'verified');
    assert.equal(validRuntimeContract.missingStartupKeys.length, 0);

    const partialRuntimeContract = probeDesktopCoreStartupObject({
      Constants: {},
      GPUSettings: {},
      buildInfo: {},
      paths: {},
      updater: {},
    });
    assert.equal(partialRuntimeContract.status, 'partial');

    const brokenRuntimeContract = probeDesktopCoreStartupObject({ Constants: {} });
    assert.equal(brokenRuntimeContract.status, 'invalid');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-probe-'));
    try {
      const resDir = path.join(tmpDir, 'host-1.0.9271', 'resources');
      const modsDir = path.join(tmpDir, 'host-1.0.9271', 'modules');
      await createStockAsar(path.join(resDir, 'app.asar'), '44.9.3');
      await fs.writeFile(
        path.join(resDir, 'build_info.json'),
        JSON.stringify({ releaseChannel: 'stable', version: '1.0.9271' }),
      );

      const coreDir = path.join(modsDir, 'discord_desktop_core-1', 'discord_desktop_core');
      await writeSyntheticAsar(path.join(coreDir, 'core.asar'), [
        {
          path: 'package.json',
          content: JSON.stringify({ name: 'discord_desktop_core', main: 'bundle.js' }),
        },
        { path: 'bundle.js', content: '// synthetic core bundle\n' },
        { path: 'mainScreenPreload.js', content: '// synthetic\n' },
        { path: 'frameViewPreload.js', content: '// synthetic\n' },
      ]);
      await fs.writeFile(
        path.join(coreDir, 'index.js'),
        "module.exports = require('./core.asar');\n",
      );

      const offlineCore = await probeOfflineDesktopCoreModule(modsDir);
      assert.equal(offlineCore.status, 'verified');

      const compatRes = await probeRuntimeCapabilities({
        resourcesDir: resDir,
        modulesDir: modsDir,
        supportedElectronRange: '>=33.0.0',
        supportedDiscordHosts: ['1.0.9271'],
        electronApp: {
          isHardwareAccelerationEnabled: () => true,
          getGPUFeatureStatus: () => ({ webgl2: 'enabled', '2d_canvas': 'enabled' }),
        },
        webgl2Available: true,
      });
      assert.equal(compatRes.ok, true);
      if (compatRes.ok) {
        assert.equal(compatRes.value.verdict, 'compatible');
        assert.equal(compatRes.value.capabilities.gpuHardwareAccelerated, true);
        assert.equal(compatRes.value.capabilities.webgl2Available, true);
        assert.equal(compatRes.value.electronRangeSupported, true);
        assert.equal(compatRes.value.hostVersionSupported, true);
      }

      const incompatibleHost = await probeRuntimeCapabilities({
        resourcesDir: resDir,
        modulesDir: modsDir,
        supportedElectronRange: '>=33.0.0',
        supportedDiscordHosts: ['1.0.9270'],
      });
      assert.equal(incompatibleHost.ok, true);
      if (incompatibleHost.ok) {
        assert.equal(incompatibleHost.value.verdict, 'incompatible');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
