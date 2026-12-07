// Reads a heap snapshot you captured yourself and prints retaining paths. Nothing is sent or
// stored. Snapshots contain private data: keep them outside the repository and delete them.
import { parseArgs } from 'node:util';
import { analyzeRetainers, readHeapSnapshot } from '../src/diagnostics/retainers.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { top: { type: 'string', default: '20' }, type: { type: 'string' } },
});
const top = Number(values.top);

if (positionals.length !== 1 || !Number.isSafeInteger(top) || top < 1) {
  process.stderr.write(
    'usage: node scripts/retainers.mjs <file.heapsnapshot> [--top <n>] [--type <name>]\n',
  );
  process.exit(2);
}

const report = analyzeRetainers(readHeapSnapshot(positionals[0]), {
  top,
  ...(values.type === undefined ? {} : { match: values.type }),
});
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
