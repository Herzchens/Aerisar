import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');
const outDir = path.join(rootDir, 'dist', 'bundle');

const SCRIPTS = {
  'index.js': 'src/main/entry.ts',
  'preload.js': 'src/renderer/preload.ts',
  'ui-preload.js': 'src/renderer/ui-preload.ts',
};
const ASSETS = ['settings.html', 'settings.css', 'settings.js'];

export async function buildBundle() {
  await fs.mkdir(outDir, { recursive: true });
  for (const [name, entry] of Object.entries(SCRIPTS)) {
    await esbuild.build({
      entryPoints: [path.join(rootDir, entry)],
      outfile: path.join(outDir, name),
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      external: ['electron', 'original-fs'],
      sourcemap: false,
      minify: false,
      logLevel: 'silent',
    });
  }
  for (const name of ASSETS) {
    await fs.copyFile(path.join(rootDir, 'src', 'ui', name), path.join(outDir, name));
  }
  const sizes = {};
  for (const name of [...Object.keys(SCRIPTS), ...ASSETS]) {
    sizes[name] = (await fs.stat(path.join(outDir, name))).size;
  }
  return { outDir, sizes };
}

const isDirectRun =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  console.log(JSON.stringify((await buildBundle()).sizes));
}
