// Installer and recovery tool. Works without Aerisar being loadable, and only touches the
// directory given with --resources. A real installation additionally needs --allow-live.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectInstallationTopology } from '../src/compatibility/topology.ts';
import {
  installOrUpdateAerisar,
  recoverPendingTransaction,
  uninstallAerisar,
} from '../src/compatibility/transactions.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    resources: { type: 'string' },
    release: { type: 'string', default: path.join('dist', 'release') },
    'allow-live': { type: 'boolean', default: false },
  },
});
const command = positionals[0];

if (!values.resources || !['status', 'install', 'uninstall', 'recover'].includes(command)) {
  console.error(
    'usage: node scripts/aerisar.mjs <status|install|uninstall|recover> --resources <dir> [--release <dir>] [--allow-live]\n' +
      'Quit Discord completely first. --allow-live is required for a real installation.',
  );
  process.exit(2);
}

const common = { resourcesDir: values.resources, allowLiveHost: values['allow-live'] };
const run = {
  status: () => inspectInstallationTopology(values.resources),
  install: () => installOrUpdateAerisar({ ...common, releaseDir: values.release }),
  uninstall: () => uninstallAerisar(common),
  recover: () => recoverPendingTransaction(common),
}[command];

const result = await run();
console.log(JSON.stringify(result.ok ? result.value : result.error, null, 2));
process.exit(result.ok ? 0 : 1);
