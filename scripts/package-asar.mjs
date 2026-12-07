import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildAsarFixture,
  RUNTIME_ASSET_FILES,
  verifyAsarFixture,
} from '../src/packaging/asar-packager.ts';
import { buildBundle } from './build.mjs';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');

function resolveCommitSha() {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7,64}$/.test(out)) {
      return out;
    }
  } catch {
    // Fallback below when packaging outside a git worktree
  }
  return 'fixture-uncommitted';
}

function readNormalizedUtf8Buffer(raw) {
  return Buffer.from(raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), 'utf8');
}

const bundleInfo = await buildBundle();
const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));
const built = async (name) =>
  readNormalizedUtf8Buffer(await fs.readFile(path.join(bundleInfo.outDir, name), 'utf8'));
const bundleCode = await built('index.js');
const runtimeAssets = Object.fromEntries(
  await Promise.all(RUNTIME_ASSET_FILES.map(async (name) => [name, await built(name)])),
);
const licenseText = readNormalizedUtf8Buffer(
  await fs.readFile(path.join(rootDir, 'LICENSE'), 'utf8'),
);
const noticeText = readNormalizedUtf8Buffer(
  await fs.readFile(path.join(rootDir, 'NOTICE'), 'utf8'),
);
const creditsText = readNormalizedUtf8Buffer(
  await fs.readFile(path.join(rootDir, 'CREDITS.md'), 'utf8'),
);

const outputDir = path.join(rootDir, 'dist', 'release');
const buildResult = await buildAsarFixture({
  outputDir,
  version: pkg.version,
  channel: process.env.AERISAR_CHANNEL ?? 'dev',
  commitSha: resolveCommitSha(),
  bundleCode,
  runtimeAssets,
  licenseText,
  noticeText,
  creditsText,
});

if (!buildResult.ok) {
  console.error(`ASAR fixture packaging failed: ${buildResult.error.message}`);
  process.exit(1);
}

const verifyResult = await verifyAsarFixture(outputDir);
if (!verifyResult.ok) {
  console.error(`ASAR fixture verification failed: ${verifyResult.error.message}`);
  process.exit(1);
}

console.log(
  JSON.stringify(
    {
      asarPath: path.relative(rootDir, buildResult.value.asarPath),
      asarSha256: buildResult.value.asarSha256,
      asarByteLength: buildResult.value.asarByteLength,
      archiveEntries: verifyResult.value.archiveEntries,
    },
    null,
    2,
  ),
);
