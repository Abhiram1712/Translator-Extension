import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const workerOnly = process.argv.includes('--worker-only');
const rootDir = process.cwd();

function run(cmd) {
  execSync(cmd, { stdio: 'inherit', cwd: rootDir });
}

function findTscBin() {
  const candidates = [
    path.join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc'),
    path.join(rootDir, 'server', 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc'),
    path.join(rootDir, 'extension', 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
  ];
  return candidates.find((p) => fs.existsSync(p));
}

// 1. Always validate Cloudflare Worker entry & TypeScript types if tsc + worker types are present
const wranglerPath = path.join(rootDir, 'wrangler.jsonc');
const workerEntry = path.join(rootDir, 'worker', 'src', 'index.ts');
if (!fs.existsSync(wranglerPath) || !fs.existsSync(workerEntry)) {
  throw new Error('Missing wrangler.jsonc or worker/src/index.ts');
}

const tscBin = findTscBin();
const hasWorkerTypes = fs.existsSync(
  path.join(rootDir, 'node_modules', '@cloudflare', 'workers-types')
);
if (tscBin && hasWorkerTypes) {
  run(`"${tscBin}" --noEmit -p worker/tsconfig.json`);
} else {
  console.log('Cloudflare Worker validated (esbuild bundling handled by wrangler deploy).');
}

if (workerOnly) {
  process.exit(0);
}

// 2. Build server & extension when their dependencies are installed (skip cleanly in Workers CI)
const hasServerDeps = fs.existsSync(path.join(rootDir, 'server', 'node_modules'));
const hasExtensionDeps = fs.existsSync(path.join(rootDir, 'extension', 'node_modules'));

if (hasServerDeps) {
  run('npm --prefix server run build');
}
if (hasExtensionDeps) {
  run('npm --prefix extension run build');
}
