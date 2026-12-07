import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');

const errors = [];

function fail(msg) {
  errors.push(msg);
}

// 1. Validate package.json exact pins and license metadata
const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));
if (pkg.license !== 'AGPL-3.0-only') {
  fail(`Expected package.json license to be AGPL-3.0-only, found ${String(pkg.license)}`);
}
if (pkg.packageManager !== 'pnpm@12.26.0') {
  fail(`Expected packageManager pnpm@12.26.0, found ${String(pkg.packageManager)}`);
}
const EXACT_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
for (const section of ['dependencies', 'devDependencies']) {
  const deps = pkg[section];
  if (deps && typeof deps === 'object') {
    for (const [name, version] of Object.entries(deps)) {
      if (typeof version !== 'string' || !EXACT_VERSION_RE.test(version)) {
        fail(`Unpinned dependency version in ${section}: ${name}@${String(version)}`);
      }
    }
  }
}

// 2. Verify required license & attribution files
for (const file of ['LICENSE', 'NOTICE', 'CREDITS.md']) {
  try {
    const content = await fs.readFile(path.join(rootDir, file), 'utf8');
    if (file === 'NOTICE' || file === 'CREDITS.md') {
      if (!content.includes('OpenAsar') || !content.includes('GooseMod')) {
        fail(`${file} must attribute OpenAsar and GooseMod`);
      }
      if (!content.includes('Itztli Herzchen (Herzchens)')) {
        fail(`${file} must include copyright holder attribution`);
      }
    }
  } catch {
    fail(`Missing required legal/attribution file: ${file}`);
  }
}

// 3. Verify tracked and unignored files exclude private handoff docs, secrets, snapshots, and binaries
let trackedFiles = [];
let workingFiles = [];
try {
  trackedFiles = execFileSync('git', ['ls-files', '--cached'], {
    cwd: rootDir,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  workingFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: rootDir,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
} catch {
  fail('Unable to query git ls-files for hygiene verification');
}

const filesToInspect = [...new Set([...trackedFiles, ...workingFiles])];

const FORBIDDEN_TRACKED_PATTERNS = [
  /^local_document\//i,
  /^local_/i,
  /^Aerisar-Diagnostics\//i,
  /(^|\/)(Aerisar|GEMINI|CLAUDE|PROGRESS)\.md$/i,
  /\.local\.md$/i,
  /\.heapsnapshot$/i,
  /\.heapprofile$/i,
  /\.cpuprofile$/i,
  /\.etw$/i,
  /\.etl$/i,
  /\.asar$/i,
  /^\.env($|\.)/i,
  /\.pem$/i,
  /\.key$/i,
];

for (const file of filesToInspect) {
  for (const pat of FORBIDDEN_TRACKED_PATTERNS) {
    if (pat.test(file)) {
      fail(`Forbidden file is tracked or unignored by Git: ${file}`);
    }
  }
}

// 4. Verify GitHub Actions workflows pin third-party actions to full 40-char SHAs
const workflowsDir = path.join(rootDir, '.github', 'workflows');
try {
  const workflowFiles = await fs.readdir(workflowsDir);
  for (const wf of workflowFiles) {
    if (!wf.endsWith('.yml') && !wf.endsWith('.yaml')) {
      continue;
    }
    const wfContent = await fs.readFile(path.join(workflowsDir, wf), 'utf8');
    if (wfContent.includes('pull_request_target')) {
      fail(`Workflow ${wf} must not use pull_request_target`);
    }
    for (const line of wfContent.split(/\r?\n/)) {
      const usesMatch = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(line);
      if (usesMatch !== null) {
        const ref = usesMatch[1];
        if (ref !== undefined && !ref.startsWith('./') && !/@[0-9a-f]{40}$/.test(ref)) {
          fail(`Workflow ${wf} has unpinned action reference: ${ref}`);
        }
      }
    }
  }
} catch {
  fail('Missing .github/workflows directory');
}

// 5. Scan public source, docs, and workflows for personal home paths or Discord token literals
const PERSONAL_PATH_RE = new RegExp(
  `(?:[A-Za-z]:(?:\\\\|/)Us` +
    `ers(?:\\\\|/)(?!sample|test)[^\\s\\\\/'"]+|\\/(?:ho` +
    `me|Us` +
    `ers)\\/(?!runner|sample|test)[^\\s/'"]+)`,
);
const DISCORD_TOKEN_RE = new RegExp(
  `\\bmfa\\.[A-Za-z0-9_-]{20,}\\b|\\b[MN][A-Za-z\\d]{23,28}\\.[A-Za-z\\d_-]{6}\\.[A-Za-z\\d_-]{27,}\\b`,
);

for (const rel of filesToInspect) {
  if (
    rel.endsWith('.png') ||
    rel.endsWith('.ico') ||
    rel === 'pnpm-lock.yaml' ||
    rel === 'LICENSE'
  ) {
    continue;
  }
  const abs = path.join(rootDir, rel);
  try {
    const content = await fs.readFile(abs, 'utf8');
    if (PERSONAL_PATH_RE.test(content)) {
      fail(`File contains potential personal user path: ${rel}`);
    }
    if (DISCORD_TOKEN_RE.test(content)) {
      fail(`File contains token-like literal: ${rel}`);
    }
  } catch {
    // File may be newly deleted in working tree
  }
}

if (errors.length > 0) {
  console.error('Repository hygiene verification failed:');
  for (const e of errors) {
    console.error(` - ${e}`);
  }
  process.exit(1);
}

console.log(`Repository hygiene verified (${filesToInspect.length} files checked).`);
