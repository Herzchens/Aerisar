import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractFile, uncache } from '@electron/asar';
import esbuild from 'esbuild';
import { bootPhase0Fixture } from '../../src/bootstrap/fixture-entry.ts';
import { buildAsarFixture, verifyAsarFixture } from '../../src/packaging/asar-packager.ts';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');

function readNormalized(filePath: string): Promise<Buffer> {
  return fs
    .readFile(filePath, 'utf8')
    .then((raw) => Buffer.from(raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), 'utf8'));
}

describe('Integration: Phase 0 bootstrap fixture and deterministic ASAR packaging', () => {
  it('boots Phase 0 fixture in observe-only stock-equivalent mode with fallback on corrupt config', () => {
    const cleanBoot = bootPhase0Fixture();
    assert.equal(cleanBoot.ok, true);
    if (!cleanBoot.ok) {
      return;
    }
    assert.equal(cleanBoot.value.observeOnly, true);
    assert.equal(cleanBoot.value.usedConfigFallback, false);
    assert.equal(cleanBoot.value.subsystems.length, 10);
    assert.equal(cleanBoot.value.applyReport.failed.length, 0);

    const shutdownReport = cleanBoot.value.shutdown();
    assert.equal(shutdownReport.failed.length, 0);
    assert.deepEqual(cleanBoot.value.registry.getActiveIds(), []);

    const corruptBoot = bootPhase0Fixture({ rawConfig: { schemaVersion: 999 } });
    assert.equal(corruptBoot.ok, true);
    if (corruptBoot.ok) {
      assert.equal(corruptBoot.value.usedConfigFallback, true);
      assert.equal(corruptBoot.value.resolution.effectivePreset, 'stock');
    }

    const expBoot = bootPhase0Fixture({
      rawConfig: {
        schemaVersion: 1,
        allowExperimental: true,
        tweakOverrides: { 'OPT-001': 'enabled' },
      },
    });
    assert.equal(expBoot.ok, true);
    if (expBoot.ok) {
      assert.equal(expBoot.value.applyReport.failed.length, 0);
      assert.equal(
        expBoot.value.resolution.decisions.find((d) => d.id === 'OPT-001')?.effectiveState,
        'not-implemented',
      );
    }
  });

  it('builds deterministic app.asar, verifies SHA256SUMS + manifest, and executes standalone CJS bundle without node_modules', async () => {
    const licenseText = await readNormalized(path.join(rootDir, 'LICENSE'));
    const noticeText = await readNormalized(path.join(rootDir, 'NOTICE'));
    const creditsText = await readNormalized(path.join(rootDir, 'CREDITS.md'));

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aerisar-asar-int-'));
    const bundleOut = path.join(tmpRoot, 'index.cjs');
    const outDirA = path.join(tmpRoot, 'build-a');
    const outDirB = path.join(tmpRoot, 'build-b');
    const isolatedExecDir = path.join(tmpRoot, 'isolated-run');

    try {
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
      const bundleCode = await readNormalized(bundleOut);
      const commonOptions = {
        version: '0.1.0-alpha.0',
        channel: 'dev' as const,
        commitSha: '1234567890abcdef',
        bundleCode,
        licenseText,
        noticeText,
        creditsText,
      };

      const resA = await buildAsarFixture({ ...commonOptions, outputDir: outDirA });
      const resB = await buildAsarFixture({ ...commonOptions, outputDir: outDirB });

      assert.equal(resA.ok, true);
      assert.equal(resB.ok, true);
      if (!resA.ok || !resB.ok) {
        return;
      }

      // Deterministic packaging: identical archive SHA-256 and byte size across runs
      assert.equal(resA.value.asarSha256, resB.value.asarSha256);
      assert.equal(resA.value.asarByteLength, resB.value.asarByteLength);
      assert.deepEqual(resA.value.archiveEntries, [
        '/CREDITS.md',
        '/LICENSE',
        '/NOTICE',
        '/aerisar-manifest.json',
        '/index.js',
        '/package.json',
      ]);

      // Verify independent verification passes and rejects tampered archives
      assert.equal((await verifyAsarFixture(outDirA)).ok, true);

      // An invalid rebuild must preserve every previously verified artifact.
      const before = await Promise.all(
        [resA.value.asarPath, resA.value.manifestPath, resA.value.checksumsPath].map((file) =>
          fs.readFile(file),
        ),
      );
      const invalidRebuild = await buildAsarFixture({
        ...commonOptions,
        outputDir: outDirA,
        bundleCode: Buffer.alloc(0),
      });
      assert.equal(invalidRebuild.ok, false);
      assert.deepEqual(
        await Promise.all(
          [resA.value.asarPath, resA.value.manifestPath, resA.value.checksumsPath].map((file) =>
            fs.readFile(file),
          ),
        ),
        before,
      );
      assert.equal((await verifyAsarFixture(outDirA)).ok, true);

      // A successful rebuild must publish a complete, verified replacement.
      const rebuilt = await buildAsarFixture({ ...commonOptions, outputDir: outDirA });
      assert.equal(rebuilt.ok, true);
      assert.equal((await verifyAsarFixture(outDirA)).ok, true);

      // Linked output files must not allow writes into external files.
      const outsideManifest = path.join(tmpRoot, 'outside-manifest.json');
      const aliasDir = path.join(tmpRoot, 'linked-output');
      await fs.writeFile(outsideManifest, 'unchanged');
      await fs.mkdir(aliasDir);
      await fs.link(outsideManifest, path.join(aliasDir, 'manifest.json'));
      const linkedBuild = await buildAsarFixture({ ...commonOptions, outputDir: aliasDir });
      assert.equal(linkedBuild.ok, false);
      assert.equal(await fs.readFile(outsideManifest, 'utf8'), 'unchanged');

      // Extract index.js and package.json into a clean isolated directory with NO node_modules
      // and execute under plain Node CJS to prove zero pnpm/node_modules runtime dependencies.
      await fs.mkdir(isolatedExecDir, { recursive: true });
      uncache(resA.value.asarPath);
      await fs.writeFile(
        path.join(isolatedExecDir, 'package.json'),
        extractFile(resA.value.asarPath, 'package.json'),
      );
      await fs.writeFile(
        path.join(isolatedExecDir, 'index.js'),
        extractFile(resA.value.asarPath, 'index.js'),
      );

      const stdout = execFileSync(
        process.execPath,
        [
          '-e',
          'const m = require("./index.js"); const r = m.bootPhase0Fixture({ dryRun: true }); if (!r.ok || !r.value.observeOnly) process.exit(2); console.log(JSON.stringify({ ok: r.ok, preset: r.value.resolution.effectivePreset, count: r.value.resolution.enabledIds.length }));',
        ],
        {
          cwd: isolatedExecDir,
          encoding: 'utf8',
        },
      );
      const parsedOut = JSON.parse(stdout.trim()) as {
        ok: boolean;
        preset: string;
        count: number;
      };
      assert.equal(parsedOut.ok, true);
      assert.equal(parsedOut.preset, 'stock');
      assert.equal(parsedOut.count >= 4, true);

      // Cross-manifest inconsistency (byteLength OR digest) must fail verification even if SHA256SUMS matches disk files
      const rawManifest = JSON.parse(await fs.readFile(resB.value.manifestPath, 'utf8')) as {
        artifacts: Array<{ filename: string; sha256: string; byteLength: number }>;
        [k: string]: unknown;
      };
      const { computeSha256Hex, formatSha256Sums } =
        await import('../../src/packaging/checksums.ts');
      rawManifest.artifacts[0] = {
        filename: 'app.asar',
        sha256: resB.value.asarSha256,
        byteLength: resB.value.asarByteLength + 1,
      };
      const wrongLenManifest = `${JSON.stringify(rawManifest, null, 2)}\n`;
      await fs.writeFile(resB.value.manifestPath, wrongLenManifest, 'utf8');
      const wrongLenSums = formatSha256Sums([
        { filename: 'app.asar', sha256: resB.value.asarSha256 },
        {
          filename: 'manifest.json',
          sha256: computeSha256Hex(Buffer.from(wrongLenManifest, 'utf8')),
        },
      ]);
      assert.equal(wrongLenSums.ok, true);
      if (wrongLenSums.ok) {
        await fs.writeFile(resB.value.checksumsPath, wrongLenSums.value, 'utf8');
      }
      const wrongLenVerify = await verifyAsarFixture(outDirB);
      assert.equal(wrongLenVerify.ok, false);
      if (!wrongLenVerify.ok) {
        assert.equal(wrongLenVerify.error.code, 'INTEGRITY_MISMATCH');
      }

      rawManifest.artifacts[0] = {
        filename: 'app.asar',
        sha256: 'f'.repeat(64),
        byteLength: resB.value.asarByteLength,
      };
      const modifiedManifest = `${JSON.stringify(rawManifest, null, 2)}\n`;
      await fs.writeFile(resB.value.manifestPath, modifiedManifest, 'utf8');
      const updatedSums = formatSha256Sums([
        { filename: 'app.asar', sha256: resB.value.asarSha256 },
        {
          filename: 'manifest.json',
          sha256: computeSha256Hex(Buffer.from(modifiedManifest, 'utf8')),
        },
      ]);
      assert.equal(updatedSums.ok, true);
      if (updatedSums.ok) {
        await fs.writeFile(resB.value.checksumsPath, updatedSums.value, 'utf8');
      }
      const mismatchedManifestVerify = await verifyAsarFixture(outDirB);
      assert.equal(mismatchedManifestVerify.ok, false);
      if (!mismatchedManifestVerify.ok) {
        assert.equal(mismatchedManifestVerify.error.code, 'INTEGRITY_MISMATCH');
      }

      // Tampering with app.asar must be detected by verifyAsarFixture
      await fs.appendFile(resA.value.asarPath, Buffer.from([0]));
      const tamperedVerify = await verifyAsarFixture(outDirA);
      assert.equal(tamperedVerify.ok, false);
      if (!tamperedVerify.ok) {
        assert.equal(tamperedVerify.error.code, 'INTEGRITY_MISMATCH');
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
