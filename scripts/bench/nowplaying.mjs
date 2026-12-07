// Differential and timing harness for OPT-001. Pass the path of a locally extracted
// NowPlayingStore factory (private research artifact, never committed); without a path it
// runs the synthetic fixture. Synthetic workloads only: not a live-client measurement.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadStore, makeBatches, patchSource } from '../../test/fixtures/nowplaying-harness.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const input = process.argv[2] ?? path.join(here, '../../test/fixtures/nowplaying-factory.txt');
let source = fs
  .readFileSync(input, 'utf8')
  .trim()
  .replace(/^\}?,?/, '');
source = `function${source.slice(source.indexOf('('))}`.replace(/,$/, '');
if (!source.endsWith('}')) source += '}';
const patched = patchSource(source);
if (patched === null) {
  console.error('fingerprint mismatch: factory left untouched');
  process.exit(1);
}

for (const [users, size] of [
  [100, 10],
  [1000, 100],
  [3000, 300],
]) {
  const batches = makeBatches({ seed: 7, users, size, count: 12 });
  const time = (code) => {
    const samples = [];
    for (let run = 0; run < 5; run += 1) {
      const store = loadStore(code);
      store.dispatch({ type: 'PRESENCE_UPDATES', updates: makeBatches.warm(users) });
      const start = performance.now();
      for (const updates of batches) store.dispatch({ type: 'PRESENCE_UPDATES', updates });
      samples.push((performance.now() - start) / batches.length);
    }
    samples.sort((a, b) => a - b);
    return { median: samples[2], max: samples[4] };
  };
  const stock = time(source);
  const cow = time(patched);
  console.log(
    JSON.stringify({
      users,
      batch: size,
      stockMsPerBatch: +stock.median.toFixed(3),
      patchedMsPerBatch: +cow.median.toFixed(3),
      speedup: +(stock.median / cow.median).toFixed(1),
    }),
  );
}
