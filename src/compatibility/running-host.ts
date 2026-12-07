// The installer must not replace archives under a running client.
import { execFileSync } from 'node:child_process';

const HOST_PROCESS = /^discord(?:ptb|canary|development)?(?:\.exe)?$/i;

function listProcesses(): string {
  return process.platform === 'win32'
    ? execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    : execFileSync('ps', ['-A', '-o', 'comm='], { encoding: 'utf8' });
}

/** Throws when the process list cannot be read, so callers fail closed. */
export function findRunningDiscord(list: () => string = listProcesses): string[] {
  const names = list()
    .split(/\r?\n/)
    .map((line) => (line.startsWith('"') ? (line.split('"')[1] ?? '') : line.trim()))
    .map((name) => name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1));
  return [...new Set(names.filter((name) => HOST_PROCESS.test(name)))];
}
