import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createPackageFromStreams,
  extractFile,
  uncache,
  type AsarFileStream,
} from '@electron/asar';
import esbuild from 'esbuild';
import { bootPhase1 } from '../../src/bootstrap/phase1-bootstrap.ts';
import { runElectronMainBootstrap } from '../../src/bootstrap/electron-main.ts';
import {
  BACKUPS_FILE_NAME,
  installOrUpdateAerisar,
  JOURNAL_FILE_NAME,
  LAST_KNOWN_GOOD_FILENAME,
  LOCK_FILE_NAME,
  reconcileHostUpdate,
  recoverPendingTransaction,
  TX_DIR_NAME,
  uninstallAerisar,
} from '../../src/compatibility/transactions.ts';
import {
  inspectInstallationTopology,
  STOCK_BACKUP_FILENAME,
} from '../../src/compatibility/topology.ts';
import { buildAsarFixture } from '../../src/packaging/asar-packager.ts';
import { computeSha256Hex } from '../../src/packaging/checksums.ts';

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

async function createStockAsar(destPath: string, tag = '1.0.9271'): Promise<string> {
  await writeSyntheticAsar(destPath, [
    {
      path: 'package.json',
      content: JSON.stringify({
        name: 'discord',
        main: 'bundle.js',
        license: 'UNLICENSED',
        devDependencies: { electron: '44.9.3' },
      }),
    },
    {
      path: 'bundle.js',
      content: `module.exports = { stockHost: "${tag}" };\n`,
    },
  ]);
  return computeSha256Hex(await fs.readFile(destPath));
}

async function createVencordWrapperAsar(destPath: string): Promise<string> {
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
  return computeSha256Hex(await fs.readFile(destPath));
}

async function createOpenAsar(destPath: string): Promise<void> {
  await writeSyntheticAsar(destPath, [
    {
      path: 'package.json',
      content: JSON.stringify({ name: 'openasar', main: 'src/index.js' }),
    },
    {
      path: 'src/index.js',
      content: '// openasar fixture\n',
    },
  ]);
}

async function createAerisarRelease(
  releaseDir: string,
  version = '0.1.0-alpha.0',
): Promise<string> {
  const res = await buildAsarFixture({
    outputDir: releaseDir,
    version,
    channel: 'dev',
    commitSha: '1234567890abcdef',
    supportedDiscordHosts: ['1.0.9271'],
    supportedElectronRange: '>=33.0.0',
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
  return res.value.asarSha256;
}

function readNormalizedUtf8(filePath: string): Promise<Buffer> {
  return fs
    .readFile(filePath, 'utf8')
    .then((raw) => Buffer.from(raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), 'utf8'));
}

describe('Integration: Transactional install/rollback/uninstall, host updates, and Phase 1 bootstrap', () => {
  it('installs, updates, and uninstalls cleanly on stock, both Vencord installation orders, and OpenAsar migration', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-tx-int-'));
    try {
      const releaseV1 = path.join(tmpDir, 'rel-v1');
      const releaseV2 = path.join(tmpDir, 'rel-v2');
      const v1Sha = await createAerisarRelease(releaseV1, '0.1.0-alpha.0');
      const v2Sha = await createAerisarRelease(releaseV2, '0.1.0-alpha.1');

      // 1. Standalone stock -> install -> update -> uninstall (byte-identical restoration)
      const stockResDir = path.join(tmpDir, 'fixture-stock', 'resources');
      const origStockSha = await createStockAsar(path.join(stockResDir, 'app.asar'));
      const install1 = await installOrUpdateAerisar({
        resourcesDir: stockResDir,
        releaseDir: releaseV1,
      });
      assert.equal(install1.ok, true);
      if (install1.ok) {
        assert.equal(install1.value.previousTopology, 'stock');
        assert.equal(install1.value.finalTopology, 'aerisar');
        assert.equal(install1.value.targetFile, 'app.asar');
        assert.equal(install1.value.installedSha256, v1Sha);
        assert.equal(install1.value.stockBackupSha256, origStockSha);
      }

      const update1 = await installOrUpdateAerisar({
        resourcesDir: stockResDir,
        releaseDir: releaseV2,
      });
      assert.equal(update1.ok, true);
      if (update1.ok) {
        assert.equal(update1.value.operation, 'update');
        assert.equal(update1.value.installedSha256, v2Sha);
      }

      const uninstall1 = await uninstallAerisar({ resourcesDir: stockResDir });
      assert.equal(uninstall1.ok, true);
      if (uninstall1.ok) {
        assert.equal(uninstall1.value.finalTopology, 'stock');
        assert.equal(uninstall1.value.restoredSha256, origStockSha);
        assert.equal(uninstall1.value.preservedVencord, false);
      }
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(stockResDir, 'app.asar'))),
        origStockSha,
      );

      // 2a. Order 1: Vencord installed FIRST -> Aerisar installs to _app.asar without clobbering Vencord
      const vencordFirstDir = path.join(tmpDir, 'fixture-vencord-first', 'resources');
      const vencordSha = await createVencordWrapperAsar(path.join(vencordFirstDir, 'app.asar'));
      const vencordStockSha = await createStockAsar(path.join(vencordFirstDir, '_app.asar'));

      const installCombined = await installOrUpdateAerisar({
        resourcesDir: vencordFirstDir,
        releaseDir: releaseV1,
      });
      assert.equal(installCombined.ok, true);
      if (installCombined.ok) {
        assert.equal(installCombined.value.previousTopology, 'vencord');
        assert.equal(installCombined.value.finalTopology, 'combined');
        assert.equal(installCombined.value.targetFile, '_app.asar');
        assert.equal(installCombined.value.installedSha256, v1Sha);
      }
      // Vencord app.asar wrapper remains untouched byte-for-byte
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(vencordFirstDir, 'app.asar'))),
        vencordSha,
      );

      const uninstallCombined = await uninstallAerisar({ resourcesDir: vencordFirstDir });
      assert.equal(uninstallCombined.ok, true);
      if (uninstallCombined.ok) {
        assert.equal(uninstallCombined.value.preservedVencord, true);
        assert.equal(uninstallCombined.value.finalTopology, 'vencord');
        assert.equal(uninstallCombined.value.restoredSha256, vencordStockSha);
      }

      // 2b. Order 2: Aerisar installed FIRST -> Vencord wraps app.asar -> _app.asar
      const aerisarFirstDir = path.join(tmpDir, 'fixture-aerisar-first', 'resources');
      const afOrigSha = await createStockAsar(path.join(aerisarFirstDir, 'app.asar'));
      assert.equal(
        (await installOrUpdateAerisar({ resourcesDir: aerisarFirstDir, releaseDir: releaseV1 })).ok,
        true,
      );
      // Simulate Vencord installer wrapping existing app.asar -> _app.asar
      await fs.rename(
        path.join(aerisarFirstDir, 'app.asar'),
        path.join(aerisarFirstDir, '_app.asar'),
      );
      await createVencordWrapperAsar(path.join(aerisarFirstDir, 'app.asar'));

      const order2Topo = await inspectInstallationTopology(aerisarFirstDir);
      assert.equal(order2Topo.ok, true);
      if (order2Topo.ok) {
        assert.equal(order2Topo.value.topology, 'combined');
        assert.equal(order2Topo.value.stockBackupStatus, 'present-valid');
      }

      const order2Update = await installOrUpdateAerisar({
        resourcesDir: aerisarFirstDir,
        releaseDir: releaseV2,
      });
      assert.equal(order2Update.ok, true);
      if (order2Update.ok) {
        assert.equal(order2Update.value.targetFile, '_app.asar');
        assert.equal(order2Update.value.finalTopology, 'combined');
      }

      const order2Uninstall = await uninstallAerisar({ resourcesDir: aerisarFirstDir });
      assert.equal(order2Uninstall.ok, true);
      if (order2Uninstall.ok) {
        assert.equal(order2Uninstall.value.restoredSha256, afOrigSha);
        assert.equal(order2Uninstall.value.finalTopology, 'vencord');
      }

      // 3. OpenAsar migration with valid backup vs missing backup
      const oaNoBackup = path.join(tmpDir, 'fixture-oa-no-backup', 'resources');
      await createOpenAsar(path.join(oaNoBackup, 'app.asar'));
      const oaFail = await installOrUpdateAerisar({
        resourcesDir: oaNoBackup,
        releaseDir: releaseV1,
      });
      assert.equal(oaFail.ok, false);
      if (!oaFail.ok) {
        assert.equal(oaFail.error.code, 'UNSUPPORTED_TOPOLOGY');
      }

      const oaWithBackup = path.join(tmpDir, 'fixture-oa-backup', 'resources');
      await createOpenAsar(path.join(oaWithBackup, 'app.asar'));
      const oaStockSha = await createStockAsar(path.join(oaWithBackup, 'app.asar.backup'));
      const oaMigrate = await installOrUpdateAerisar({
        resourcesDir: oaWithBackup,
        releaseDir: releaseV1,
      });
      assert.equal(oaMigrate.ok, true);
      if (oaMigrate.ok) {
        assert.equal(oaMigrate.value.operation, 'migrate-openasar');
        assert.equal(oaMigrate.value.finalTopology, 'aerisar');
        assert.equal(oaMigrate.value.stockBackupSha256, oaStockSha);
      }

      // 4. Refuse darwin ShipIt environments without platform validation
      const darwinDir = path.join(tmpDir, 'fixture-darwin', 'Contents', 'Resources');
      await createStockAsar(path.join(darwinDir, 'app.asar'));
      await fs.mkdir(path.join(tmpDir, 'fixture-darwin', 'Contents', 'Frameworks'), {
        recursive: true,
      });
      const darwinInstall = await installOrUpdateAerisar({
        resourcesDir: darwinDir,
        releaseDir: releaseV1,
        platform: 'darwin',
      });
      assert.equal(darwinInstall.ok, false);
      if (!darwinInstall.ok) {
        assert.equal(darwinInstall.error.code, 'UNSUPPORTED_TOPOLOGY');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers from fault injections (ENOSPC, EBUSY, post-swap corruption, interrupted journal, lock contention)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-fault-'));
    try {
      const releaseDir = path.join(tmpDir, 'release');
      await createAerisarRelease(releaseDir);

      // A. ENOSPC after pre-install backup -> rolls back cleanly
      const enospcDir = path.join(tmpDir, 'fault-enospc', 'resources');
      const enospcStockSha = await createStockAsar(path.join(enospcDir, 'app.asar'));
      const enospcRes = await installOrUpdateAerisar({
        resourcesDir: enospcDir,
        releaseDir,
        faultHooks: {
          afterPreInstallBackup: () => {
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          },
        },
      });
      assert.equal(enospcRes.ok, false);
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(enospcDir, 'app.asar'))),
        enospcStockSha,
      );

      // B. EBUSY during swap -> rolls back cleanly and releases lock
      const ebusyDir = path.join(tmpDir, 'fault-ebusy', 'resources');
      const ebusyStockSha = await createStockAsar(path.join(ebusyDir, 'app.asar'));
      const ebusyRes = await installOrUpdateAerisar({
        resourcesDir: ebusyDir,
        releaseDir,
        faultHooks: {
          beforeSwap: () => {
            throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
          },
        },
      });
      assert.equal(ebusyRes.ok, false);
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(ebusyDir, 'app.asar'))),
        ebusyStockSha,
      );
      const lockExists = await fs
        .lstat(path.join(ebusyDir, TX_DIR_NAME, LOCK_FILE_NAME))
        .then(() => true)
        .catch(() => false);
      assert.equal(lockExists, false);

      // C. Corrupt target after swap -> post-install verify detects mismatch and rolls back automatically
      const corruptSwapDir = path.join(tmpDir, 'fault-corrupt-swap', 'resources');
      const csStockSha = await createStockAsar(path.join(corruptSwapDir, 'app.asar'));
      const csRes = await installOrUpdateAerisar({
        resourcesDir: corruptSwapDir,
        releaseDir,
        faultHooks: {
          afterSwapBeforeVerify: async (targetPath) => {
            await fs.writeFile(targetPath, Buffer.from('corrupted-partial-write'));
          },
        },
      });
      assert.equal(csRes.ok, false);
      if (!csRes.ok) {
        assert.equal(csRes.error.code, 'INTEGRITY_MISMATCH');
      }
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(corruptSwapDir, 'app.asar'))),
        csStockSha,
      );

      // D. Simulated crash mid-swap with stale dead-PID lockfile -> independent recoverPendingTransaction restores
      const crashDir = path.join(tmpDir, 'fault-interrupted', 'resources');
      const crashStockSha = await createStockAsar(path.join(crashDir, 'app.asar'));
      const txDir = path.join(crashDir, TX_DIR_NAME);
      await fs.mkdir(txDir, { recursive: true });
      const preInstallRel = `${TX_DIR_NAME}/pre-install-tx1.asar`;
      await fs.copyFile(path.join(crashDir, 'app.asar'), path.join(crashDir, preInstallRel));
      await fs.writeFile(path.join(crashDir, 'app.asar'), Buffer.from('half-written-junk'));
      await fs.writeFile(path.join(txDir, 'stage-tx1.asar'), Buffer.from('stray-stage'));
      await fs.writeFile(
        path.join(txDir, LOCK_FILE_NAME),
        JSON.stringify({
          pid: 999999,
          txId: 'tx1',
          acquiredAt: new Date(0).toISOString(),
          acquiredAtMs: 1,
        }),
      );
      await fs.writeFile(
        path.join(txDir, JOURNAL_FILE_NAME),
        JSON.stringify({
          schemaVersion: 1,
          txId: 'tx1',
          operation: 'install',
          phase: 'swapped',
          targetFile: 'app.asar',
          sourceTopology: 'stock',
          previousTargetKind: 'stock',
          expectedTargetSha256: 'a'.repeat(64),
          preInstallBackupRelativePath: preInstallRel,
          preInstallBackupSha256: crashStockSha,
          stagedRelativePath: null,
          stockBackupSha256: crashStockSha,
          preservedMode: 0o644,
          startedAt: new Date(1000).toISOString(),
          updatedAt: new Date(2000).toISOString(),
        }),
      );

      const recRes = await recoverPendingTransaction({ resourcesDir: crashDir });
      assert.equal(recRes.ok, true);
      if (recRes.ok) {
        assert.equal(recRes.value.recovered, true);
        assert.equal(recRes.value.clearedStaleLock, true);
        assert.equal(recRes.value.actionTaken, 'restored-pre-install');
        assert.equal(recRes.value.finalTopology, 'stock');
      }
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(crashDir, 'app.asar'))),
        crashStockSha,
      );

      // E. Active lock contention blocks concurrent transaction cleanly
      await fs.writeFile(
        path.join(txDir, LOCK_FILE_NAME),
        JSON.stringify({
          pid: process.pid,
          txId: 'live-tx',
          acquiredAt: new Date().toISOString(),
          acquiredAtMs: Date.now(),
        }),
      );
      const contended = await installOrUpdateAerisar({
        resourcesDir: crashDir,
        releaseDir,
      });
      assert.equal(contended.ok, false);
      if (!contended.ok) {
        assert.equal(contended.error.code, 'LOCK_CONTENTION');
      }

      // F. Failure writing last-known-good metadata rolls back instead of committing inconsistent state
      const lkgFailDir = path.join(tmpDir, 'fault-lkg-catalog', 'resources');
      const lkgFailStockSha = await createStockAsar(path.join(lkgFailDir, 'app.asar'));
      const lkgFailRes = await installOrUpdateAerisar({
        resourcesDir: lkgFailDir,
        releaseDir,
        faultHooks: {
          afterVerifyBeforeCommit: async () => {
            // Place a non-empty directory at last-known-good.asar so promoting LKG fails cleanly
            await fs.mkdir(path.join(lkgFailDir, TX_DIR_NAME, LAST_KNOWN_GOOD_FILENAME, 'lock'), {
              recursive: true,
            });
          },
        },
      });
      assert.equal(lkgFailRes.ok, false);
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(lkgFailDir, 'app.asar'))),
        lkgFailStockSha,
      );
      const lkgJournal = JSON.parse(
        await fs.readFile(path.join(lkgFailDir, TX_DIR_NAME, JOURNAL_FILE_NAME), 'utf8'),
      ) as { phase: string };
      assert.equal(lkgJournal.phase, 'rolled-back');

      // Also fail cleanly if backups.json cannot be overwritten during final LKG promotion
      // AND verify prior last-known-good.asar is preserved intact across an update catalog failure!
      const catFailDir = path.join(tmpDir, 'fault-cat-dir', 'resources');
      await createStockAsar(path.join(catFailDir, 'app.asar'));
      const firstGood = await installOrUpdateAerisar({
        resourcesDir: catFailDir,
        releaseDir,
      });
      assert.equal(firstGood.ok, true);
      const prevLkgSha = computeSha256Hex(
        await fs.readFile(path.join(catFailDir, TX_DIR_NAME, LAST_KNOWN_GOOD_FILENAME)),
      );
      const prevTargetSha = computeSha256Hex(await fs.readFile(path.join(catFailDir, 'app.asar')));

      const releaseV2Dir = path.join(tmpDir, 'fault-cat-v2');
      await createAerisarRelease(releaseV2Dir, '0.1.0-alpha.2');
      const catFailRes = await installOrUpdateAerisar({
        resourcesDir: catFailDir,
        releaseDir: releaseV2Dir,
        faultHooks: {
          afterVerifyBeforeCommit: async () => {
            const catPath = path.join(catFailDir, TX_DIR_NAME, BACKUPS_FILE_NAME);
            await fs.rm(catPath, { force: true });
            await fs.mkdir(path.join(catPath, 'nested'), { recursive: true });
          },
        },
      });
      assert.equal(catFailRes.ok, false);
      assert.equal(
        computeSha256Hex(await fs.readFile(path.join(catFailDir, 'app.asar'))),
        prevTargetSha,
      );
      assert.equal(
        computeSha256Hex(
          await fs.readFile(path.join(catFailDir, TX_DIR_NAME, LAST_KNOWN_GOOD_FILENAME)),
        ),
        prevLkgSha,
      );

      // G. Failed uninstall post-swap verification preserves aerisar-stock.asar and .aerisar-tx
      const uninstallFailDir = path.join(tmpDir, 'fault-uninstall-verify', 'resources');
      await createStockAsar(path.join(uninstallFailDir, 'app.asar'));
      assert.equal(
        (await installOrUpdateAerisar({ resourcesDir: uninstallFailDir, releaseDir })).ok,
        true,
      );
      const badUninstall = await uninstallAerisar({
        resourcesDir: uninstallFailDir,
        faultHooks: {
          afterSwapBeforeVerify: async (targetPath) => {
            await fs.writeFile(targetPath, Buffer.from('corrupt-uninstall-bytes'));
          },
        },
      });
      assert.equal(badUninstall.ok, false);
      if (!badUninstall.ok) {
        assert.equal(badUninstall.error.code, 'INTEGRITY_MISMATCH');
      }
      const stockBackupStillExists = await fs
        .lstat(path.join(uninstallFailDir, STOCK_BACKUP_FILENAME))
        .then((s) => s.isFile())
        .catch(() => false);
      assert.equal(stockBackupStillExists, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles host-updated persistence races with Vencord and incompatible host deferral', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-host-upd-'));
    try {
      const releaseDir = path.join(tmpDir, 'release');
      await createAerisarRelease(releaseDir);

      // Case 1: Vencord persisted onto new app-1.0.9271 first -> Aerisar persists cleanly into _app.asar
      const nextResVencord = path.join(tmpDir, 'next-host-vencord', 'resources');
      await createVencordWrapperAsar(path.join(nextResVencord, 'app.asar'));
      await createStockAsar(path.join(nextResVencord, '_app.asar'), '1.0.9271');
      await fs.writeFile(
        path.join(nextResVencord, 'build_info.json'),
        JSON.stringify({ releaseChannel: 'stable', version: '1.0.9271' }),
      );

      const reconcile1 = await reconcileHostUpdate({
        nextResourcesDir: nextResVencord,
        releaseDir,
        enforceHostVersionMatch: true,
      });
      assert.equal(reconcile1.ok, true);
      if (reconcile1.ok) {
        assert.equal(reconcile1.value.action, 'persisted');
        assert.equal(reconcile1.value.topologyAfter, 'combined');
      }

      // Case 2: Re-running reconcileHostUpdate is idempotent ('already-present')
      const reconcile2 = await reconcileHostUpdate({
        nextResourcesDir: nextResVencord,
        releaseDir,
        enforceHostVersionMatch: true,
      });
      assert.equal(reconcile2.ok, true);
      if (reconcile2.ok) {
        assert.equal(reconcile2.value.action, 'already-present');
      }

      // Case 3: Unsupported host version 1.0.9299 -> defers cleanly keeping stock unmodified
      const unsupportedHost = path.join(tmpDir, 'next-host-unsupported', 'resources');
      await createStockAsar(path.join(unsupportedHost, 'app.asar'), '1.0.9299');
      await fs.writeFile(
        path.join(unsupportedHost, 'build_info.json'),
        JSON.stringify({ releaseChannel: 'stable', version: '1.0.9299' }),
      );

      const reconcile3 = await reconcileHostUpdate({
        nextResourcesDir: unsupportedHost,
        releaseDir,
        enforceHostVersionMatch: true,
      });
      assert.equal(reconcile3.ok, true);
      if (reconcile3.ok) {
        assert.equal(reconcile3.value.action, 'deferred-stock');
        assert.equal(reconcile3.value.topologyAfter, 'stock');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('boots Phase 1 and Electron first-tick bootstrap with stock delegation, Safe Mode triggers, and recursive guard', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-boot-'));
    try {
      const releaseDir = path.join(tmpDir, 'release');
      await createAerisarRelease(releaseDir);

      // Prepare combined installation (Vencord wrapper + Aerisar _app.asar + aerisar-stock.asar)
      const resDir = path.join(tmpDir, 'client-fixture', 'resources');
      const stateDir = path.join(tmpDir, 'state');
      await createVencordWrapperAsar(path.join(resDir, 'app.asar'));
      await createStockAsar(path.join(resDir, '_app.asar'));
      await fs.writeFile(
        path.join(resDir, 'build_info.json'),
        JSON.stringify({ releaseChannel: 'stable', version: '1.0.9271' }),
      );

      const installed = await installOrUpdateAerisar({ resourcesDir: resDir, releaseDir });
      assert.equal(installed.ok, true);

      // Pre-populate persisted balanced config so DIAG-001 activates on normal boot
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(
        path.join(stateDir, 'config.json'),
        JSON.stringify({
          schemaVersion: 1,
          selectedPreset: 'balanced',
          workloadProfile: 'adaptive',
          startupMode: 'standard',
          privacyMode: 'standard',
          typingPrivacy: false,
          safeMode: false,
          allowExperimental: false,
          ramAltmanUnlocked: false,
          tweakOverrides: {},
        }),
      );

      // 1. Synchronous Electron first-tick boot behind Vencord (_app.asar)
      let recordedAppPath = '';
      let loadedEntryPath = '';
      let readyHookResolved = false;

      const electronBoot = runElectronMainBootstrap({
        currentEntryFilename: path.join(resDir, '_app.asar', 'index.js'),
        stateDir,
        app: {
          getPath: () => stateDir,
          setAppPath: (p) => {
            recordedAppPath = p;
          },
          isHardwareAccelerationEnabled: () => true,
          whenReady: async () => {
            readyHookResolved = true;
          },
        },
        loadEntry: (entryPath) => {
          loadedEntryPath = entryPath;
          return { loaded: true };
        },
        electronVersion: '44.11.5',
      });

      assert.equal(electronBoot.ok, true);
      if (electronBoot.ok) {
        assert.equal(electronBoot.value.capabilities.topology, 'combined');
        assert.equal(electronBoot.value.capabilities.vencordDetected, true);
        assert.equal(electronBoot.value.safeModeActive, false);
        assert.equal(electronBoot.value.registry.isActive('DIAG-001'), true);
        assert.equal(recordedAppPath, path.join(resDir, STOCK_BACKUP_FILENAME));
        assert.equal(loadedEntryPath, path.join(resDir, STOCK_BACKUP_FILENAME, 'bundle.js'));
        electronBoot.value.coordinator.shutdown();
      }
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(readyHookResolved, true);

      // 2. Async bootPhase1 with CLI --aerisar-safe-mode disables DIAG-001 while preserving delegation
      let asyncAppPath = '';
      const safeBoot = await bootPhase1({
        resourcesDir: resDir,
        stateDir,
        cliArgs: ['--aerisar-safe-mode'],
        delegateToStock: true,
        dryRun: false,
        electronBindings: {
          setAppPath: (p) => {
            asyncAppPath = p;
          },
          loadEntry: () => ({ ok: true }),
          isHardwareAccelerationEnabled: () => true,
        },
      });
      assert.equal(safeBoot.ok, true);
      if (safeBoot.ok) {
        assert.equal(safeBoot.value.safeModeActive, true);
        assert.equal(safeBoot.value.diagnosticsActive(), false);
        assert.equal(safeBoot.value.registry.isActive('DIAG-001'), false);
        assert.equal(safeBoot.value.delegationResult?.ok, true);
        assert.equal(asyncAppPath, path.join(resDir, STOCK_BACKUP_FILENAME));
        await safeBoot.value.markStartupCompleted();
        safeBoot.value.shutdown();
      }

      // 3. Normal bootPhase1 collects & exports sanitized diagnostics
      const normalBoot = await bootPhase1({
        resourcesDir: resDir,
        stateDir,
        delegateToStock: true,
        dryRun: false,
        electronBindings: {
          loadEntry: () => ({ ok: true }),
        },
      });
      assert.equal(normalBoot.ok, true);
      if (normalBoot.ok) {
        assert.equal(normalBoot.value.safeModeActive, false);
        assert.equal(normalBoot.value.diagnosticsActive(), true);
        const snap = await normalBoot.value.collectDiagnosticsSnapshot();
        assert.equal(snap.processes.length >= 1, true);
        const exported = normalBoot.value.exportDiagnostics();
        assert.equal(exported.zeroTelemetry, true);
        await normalBoot.value.markStartupCompleted();
        normalBoot.value.shutdown();
        assert.equal(normalBoot.value.diagnosticsActive(), false);
      }

      // 4. Recursive delegation rejection if aerisar-stock.asar is replaced by Aerisar ASAR
      await fs.copyFile(
        path.join(releaseDir, 'app.asar'),
        path.join(resDir, STOCK_BACKUP_FILENAME),
      );
      const recursiveBoot = await bootPhase1({
        resourcesDir: resDir,
        stateDir,
        delegateToStock: true,
        electronBindings: {
          loadEntry: () => {
            throw new Error('must never be reached on recursive target');
          },
        },
      });
      assert.equal(recursiveBoot.ok, true);
      if (recursiveBoot.ok) {
        assert.equal(recursiveBoot.value.delegationResult?.ok, false);
        if (recursiveBoot.value.delegationResult && !recursiveBoot.value.delegationResult.ok) {
          assert.equal(
            recursiveBoot.value.delegationResult.error.code,
            'RECURSIVE_DELEGATION_REJECTED',
          );
        }
        recursiveBoot.value.shutdown();
      }

      // 5. End-to-end crash-loop Safe Mode latch -> explicit recovery in bootPhase1
      const crashStateDir = path.join(tmpDir, 'crash-boot-state');
      await fs.mkdir(crashStateDir, { recursive: true });
      await fs.writeFile(
        path.join(crashStateDir, 'config.json'),
        JSON.stringify({
          schemaVersion: 1,
          selectedPreset: 'balanced',
          workloadProfile: 'adaptive',
          startupMode: 'standard',
          privacyMode: 'standard',
          typingPrivacy: false,
          safeMode: false,
          allowExperimental: false,
          ramAltmanUnlocked: false,
          tweakOverrides: {},
        }),
      );
      await createStockAsar(path.join(resDir, STOCK_BACKUP_FILENAME));

      let fakeNow = 1_700_000_000_000;
      for (let i = 0; i < 3; i += 1) {
        const crashed = await bootPhase1({
          resourcesDir: resDir,
          stateDir: crashStateDir,
          dryRun: false,
          crashLoopConfig: {
            maxUnhealthyBoots: 3,
            windowMs: 60_000,
            stabilityResetMs: 5_000,
            now: () => fakeNow,
          },
        });
        assert.equal(crashed.ok, true);
        if (crashed.ok) {
          assert.equal(crashed.value.safeModeActive, false);
          assert.equal(crashed.value.diagnosticsActive(), true);
          crashed.value.shutdown();
        }
        fakeNow += 2_000;
      }

      const safeTriggeredBoot = await bootPhase1({
        resourcesDir: resDir,
        stateDir: crashStateDir,
        dryRun: false,
        crashLoopConfig: {
          maxUnhealthyBoots: 3,
          windowMs: 60_000,
          stabilityResetMs: 5_000,
          now: () => fakeNow,
        },
      });
      assert.equal(safeTriggeredBoot.ok, true);
      if (safeTriggeredBoot.ok) {
        assert.equal(safeTriggeredBoot.value.safeModeActive, true);
        assert.equal(safeTriggeredBoot.value.isSafeModeActive(), true);
        assert.equal(safeTriggeredBoot.value.diagnosticsActive(), false);
        await safeTriggeredBoot.value.markStartupCompleted(fakeNow + 1_000);
        const rec = await safeTriggeredBoot.value.recoverFromCrashLoopSafeMode(
          'clean-recovery-verified',
          fakeNow + 10_000,
        );
        assert.equal(rec.ok, true);
        assert.equal(safeTriggeredBoot.value.isSafeModeActive(), false);
        assert.equal(safeTriggeredBoot.value.diagnosticsActive(), true);
        safeTriggeredBoot.value.shutdown();
      }

      // 6. Unusable/symlinked state directory or throwing getPath('userData') degrades to Safe Mode
      // and STILL delegates cleanly to stock ASAR instead of blocking Discord startup.
      const badStateTarget = path.join(tmpDir, 'bad-state-target');
      const badStateJunction = path.join(tmpDir, 'bad-state-junction');
      await fs.mkdir(badStateTarget, { recursive: true });
      await fs.symlink(
        badStateTarget,
        badStateJunction,
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      let fallbackDelegatedEntry = '';
      const electronStateFailBoot = runElectronMainBootstrap({
        currentEntryFilename: path.join(resDir, '_app.asar', 'index.js'),
        app: {
          getPath: () => {
            throw new Error('userData unavailable');
          },
          setAppPath: () => undefined,
        },
        loadEntry: (entryPath) => {
          fallbackDelegatedEntry = entryPath;
          return { ok: true };
        },
      });
      assert.equal(electronStateFailBoot.ok, true);
      if (electronStateFailBoot.ok) {
        assert.equal(electronStateFailBoot.value.safeModeActive, true);
        assert.equal(fallbackDelegatedEntry, path.join(resDir, STOCK_BACKUP_FILENAME, 'bundle.js'));
        electronStateFailBoot.value.coordinator.shutdown();
      }

      let symlinkFallbackEntry = '';
      const bootPhase1BadState = await bootPhase1({
        resourcesDir: resDir,
        stateDir: badStateJunction,
        delegateToStock: true,
        dryRun: false,
        electronBindings: {
          loadEntry: (entryPath) => {
            symlinkFallbackEntry = entryPath;
            return { ok: true };
          },
        },
      });
      assert.equal(bootPhase1BadState.ok, true);
      if (bootPhase1BadState.ok) {
        assert.equal(bootPhase1BadState.value.safeModeActive, true);
        assert.equal(bootPhase1BadState.value.diagnosticsActive(), false);
        assert.equal(bootPhase1BadState.value.delegationResult?.ok, true);
        assert.equal(symlinkFallbackEntry, path.join(resDir, STOCK_BACKUP_FILENAME, 'bundle.js'));
        bootPhase1BadState.value.shutdown();
      }

      // 7. Electron bootstrap falls back to secondary stock backup (`app.asar.backup`) in Safe Mode
      // if primary aerisar-stock.asar is missing or corrupt.
      await fs.rm(path.join(resDir, STOCK_BACKUP_FILENAME), { force: true });
      await createStockAsar(path.join(resDir, 'app.asar.backup'), '1.0.9271-fallback');
      let secondaryBackupEntry = '';
      const secondaryFallbackBoot = runElectronMainBootstrap({
        currentEntryFilename: path.join(resDir, '_app.asar', 'index.js'),
        stateDir,
        app: {
          getPath: () => stateDir,
          setAppPath: () => undefined,
        },
        loadEntry: (entryPath) => {
          secondaryBackupEntry = entryPath;
          return { ok: true };
        },
      });
      assert.equal(secondaryFallbackBoot.ok, true);
      if (secondaryFallbackBoot.ok) {
        assert.equal(secondaryFallbackBoot.value.safeModeActive, true);
        assert.equal(secondaryBackupEntry, path.join(resDir, 'app.asar.backup', 'bundle.js'));
        secondaryFallbackBoot.value.coordinator.shutdown();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes packaged app.asar Phase 1 bootstrap in plain Node CJS without node_modules', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-p1-standalone-'));
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    try {
      const bundleOut = path.join(tmpDir, 'built.cjs');
      await esbuild.build({
        entryPoints: [path.join(rootDir, 'src', 'bootstrap', 'fixture-entry.ts')],
        outfile: bundleOut,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'cjs',
        external: ['electron'],
        sourcemap: false,
        minify: false,
        logLevel: 'silent',
      });
      const pkgDir = path.join(tmpDir, 'pkg');
      const pkgRes = await buildAsarFixture({
        outputDir: pkgDir,
        version: '0.1.0-alpha.0',
        channel: 'dev',
        commitSha: '1234567890abcdef',
        bundleCode: await readNormalizedUtf8(bundleOut),
        licenseText: await readNormalizedUtf8(path.join(rootDir, 'LICENSE')),
        noticeText: await readNormalizedUtf8(path.join(rootDir, 'NOTICE')),
        creditsText: await readNormalizedUtf8(path.join(rootDir, 'CREDITS.md')),
      });
      if (!pkgRes.ok) {
        throw new Error(pkgRes.error.message);
      }

      const isolatedExecDir = path.join(tmpDir, 'exec-only');
      const fixtureResDir = path.join(tmpDir, 'host-1.0.9271', 'resources');
      const stateDir = path.join(tmpDir, 'user-state');
      await fs.mkdir(isolatedExecDir, { recursive: true });
      await createStockAsar(path.join(fixtureResDir, 'app.asar'), '1.0.9271');

      uncache(pkgRes.value.asarPath);
      await fs.writeFile(
        path.join(isolatedExecDir, 'package.json'),
        extractFile(pkgRes.value.asarPath, 'package.json'),
      );
      await fs.writeFile(
        path.join(isolatedExecDir, 'index.js'),
        extractFile(pkgRes.value.asarPath, 'index.js'),
      );

      const script = `
        const m = require('./index.js');
        (async () => {
          const boot = await m.bootPhase1({
            resourcesDir: ${JSON.stringify(fixtureResDir)},
            stateDir: ${JSON.stringify(stateDir)},
            dryRun: false
          });
          if (!boot.ok) process.exit(2);
          const snap = await boot.value.collectDiagnosticsSnapshot();
          const exp = boot.value.exportDiagnostics();
          await boot.value.markStartupCompleted();
          boot.value.shutdown();
          console.log(JSON.stringify({
            topology: boot.value.capabilities.topology,
            procs: snap.processes.length,
            zeroTelemetry: exp.zeroTelemetry
          }));
        })();
      `;
      const out = execFileSync(process.execPath, ['-e', script], {
        cwd: isolatedExecDir,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(out.trim()) as {
        topology: string;
        procs: number;
        zeroTelemetry: boolean;
      };
      assert.equal(parsed.topology, 'stock');
      assert.equal(parsed.procs >= 1, true);
      assert.equal(parsed.zeroTelemetry, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
