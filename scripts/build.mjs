import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');
const entryPoint = path.join(rootDir, 'src', 'bootstrap', 'fixture-entry.ts');
const outFile = path.join(rootDir, 'dist', 'bundle', 'index.cjs');

export async function buildBundle() {
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await esbuild.build({
    entryPoints: [entryPoint],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron'],
    sourcemap: false,
    minify: false,
    logLevel: 'silent',
  });

  // Smoke-verify the generated CJS bundle loads cleanly under Node without ESM loader.
  const require = createRequire(import.meta.url);
  delete require.cache[outFile];
  const loaded = require(outFile);
  if (typeof loaded?.bootPhase0Fixture !== 'function') {
    throw new Error('Built bundle does not export bootPhase0Fixture()');
  }
  const res = loaded.bootPhase0Fixture({ dryRun: true });
  if (!res?.ok || res.value?.observeOnly !== true) {
    throw new Error('Built bundle failed Phase 0 observe-only smoke check');
  }
  const stat = await fs.stat(outFile);
  return { outFile, byteLength: stat.size };
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const result = await buildBundle();
  console.log(
    `Built CJS bundle: ${path.relative(rootDir, result.outFile)} (${result.byteLength} bytes)`,
  );
}
