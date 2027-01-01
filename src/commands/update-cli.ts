// Only the explicit --latest path changes the global installation. Never
// resolve an executable, npm prefix or registry from the selected project.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError } from '../util/errors.js';

type Run = (file: string, args: string[]) => string;

function run(file: string, args: string[]): string {
  const result = spawnSync(file, args, {
    cwd: os.homedir(), encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new CliError(result.error?.message || result.stderr.trim() || result.stdout.trim() ||
      'Upgrade subprocess failed', 'update-subprocess');
  }
  return result.stdout;
}

function npm(args: string[], execute: Run): string {
  if (process.platform !== 'win32') return execute('npm', args);
  // Avoid shell interpolation and .cmd shims on Windows.
  const candidates = [process.env.APPDATA && path.join(process.env.APPDATA, 'npm'), path.dirname(process.execPath)];
  for (const dir of candidates) {
    if (!dir) continue;
    const entry = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(entry)) return execute(process.execPath, [entry, ...args]);
  }
  throw new CliError('Cannot locate npm. Run npm install -g @atelierai/uco@latest and retry uco update.', 'npm-missing');
}

export function installAndRefresh(
  version: string, target: string, opts: { unityOnly?: boolean; skipUnity?: boolean; force?: boolean },
  execute: Run = run,
): unknown {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new CliError('Invalid stable uco version.', 'invalid-version');
  const root = npm(['root', '--global'], execute).trim();
  if (!path.isAbsolute(root)) throw new CliError('Cannot determine the global npm directory.', 'npm-prefix');
  npm(['install', '--global', `@atelierai/uco@${version}`, '--registry=https://registry.npmjs.org/',
    '--ignore-scripts', '--no-audit', '--no-fund'], execute);
  const dir = path.join(root, '@atelierai', 'uco');
  const installed = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (installed.name !== '@atelierai/uco' || installed.version !== version) {
    throw new CliError('Global uco version verification failed. Project refresh was cancelled.', 'npm-version');
  }
  // Start a fresh process so neither module caches nor the old vendor tree
  // can influence the refresh. --offline prevents a second registry request.
  const out = execute(process.execPath, [
    path.join(dir, 'bin', 'uco.mjs'), '--json', 'update', path.resolve(target), '--offline',
    ...(opts.unityOnly ? ['--unity-only'] : []), ...(opts.skipUnity ? ['--skip-unity'] : []),
    ...(opts.force ? ['--force'] : []),
  ]);
  return JSON.parse(out);
}
