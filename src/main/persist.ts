// Re-applies Aerisar to a newly installed host version. Synchronous on purpose: it runs
// from `before-quit`. The stock archive is preserved before anything is replaced, so an
// interruption at any step leaves a bootable installation.
import path from 'node:path';
import { getRawFs, type RawFsModule } from '../compatibility/asar-reader.ts';
import { classifyAsarFileSync, STOCK_BACKUP_FILENAME } from '../compatibility/topology.ts';

export interface PersistResult {
  readonly action: 'persisted' | 'none' | 'refused' | 'failed';
  readonly reason: string;
}

const HOST_DIR = /^app-(\d+)\.(\d+)\.(\d+)$/;

function compareHostDirs(a: string, b: string): number {
  const left = HOST_DIR.exec(a) ?? [];
  const right = HOST_DIR.exec(b) ?? [];
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

export function persistToNewerHost(options: {
  readonly resourcesDir: string;
  readonly selfAsarPath: string;
  readonly rawFs?: RawFsModule;
}): PersistResult {
  const fs = options.rawFs ?? getRawFs();
  try {
    const hostDir = path.dirname(options.resourcesDir);
    const current = path.basename(hostDir);
    if (!HOST_DIR.test(current)) {
      return { action: 'none', reason: 'Host layout has no versioned app directories' };
    }
    const root = path.dirname(hostDir);
    const latest = fs
      .readdirSync(root)
      .map(String)
      .filter((name) => HOST_DIR.test(name))
      .toSorted(compareHostDirs)
      .at(-1);
    if (latest === undefined || compareHostDirs(latest, current) <= 0) {
      return { action: 'none', reason: 'No newer host version' };
    }

    const resources = path.join(root, latest, 'resources');
    const kindOf = (name: string): string | null => {
      const file = path.join(resources, name);
      return fs.existsSync(file) ? classifyAsarFileSync(file, fs).kind : null;
    };
    const outer = kindOf('app.asar');
    const inner = kindOf('_app.asar');
    let target: string;
    if (outer === 'stock' && inner === null) {
      target = 'app.asar';
    } else if (outer === 'vencord-wrapper' && inner === 'stock') {
      target = '_app.asar';
    } else if (outer === 'aerisar' || inner === 'aerisar') {
      return { action: 'none', reason: 'Already present in newer host' };
    } else {
      return { action: 'refused', reason: `Unrecognized topology: ${outer}/${inner}` };
    }

    const targetPath = path.join(resources, target);
    const replace = (from: string, to: string, expected: string): void => {
      const temp = `${to}.aerisar-tmp`;
      fs.copyFileSync(from, temp);
      if (classifyAsarFileSync(temp, fs).kind !== expected) {
        fs.rmSync(temp, { force: true });
        throw new Error(`Staged ${path.basename(to)} failed ${expected} verification`);
      }
      fs.renameSync(temp, to);
    };
    replace(targetPath, path.join(resources, STOCK_BACKUP_FILENAME), 'stock');
    replace(options.selfAsarPath, targetPath, 'aerisar');
    return { action: 'persisted', reason: `Installed into ${latest} (${target})` };
  } catch (cause: unknown) {
    return { action: 'failed', reason: cause instanceof Error ? cause.message : String(cause) };
  }
}
