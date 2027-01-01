import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installAndRefresh } from '../src/commands/update-cli.js';

describe('explicit global CLI upgrade', () => {
  it('pins the requested version and re-enters the verified CLI once with an absolute project', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uco-prefix-'));
    try {
      const pkg = path.join(root, '@atelierai', 'uco');
      fs.mkdirSync(pkg, { recursive: true });
      const exec = vi.fn((_file: string, args: string[]) => {
        if (args.includes('root')) return root + '\n';
        if (args.includes('install')) {
          expect(args).toContain('@atelierai/uco@2.0.0');
          expect(args).toContain('--global');
          expect(args).toContain('--registry=https://registry.npmjs.org/');
          fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"@atelierai/uco","version":"2.0.0"}');
          return '';
        }
        expect(args).toEqual([path.join(pkg, 'bin', 'uco.mjs'), '--json', 'update', path.resolve('A & B'),
          '--offline', '--unity-only', '--force']);
        return '{"cliVersion":"2.0.0"}';
      });
      expect(installAndRefresh('2.0.0', 'A & B', { unityOnly: true, force: true }, exec))
        .toEqual({ cliVersion: '2.0.0' });
      expect(exec).toHaveBeenCalledTimes(3);
      expect(() => installAndRefresh('2.0.1', 'A & B', {}, (_, args) => args.includes('root') ? root : ''))
        .toThrow(/verification failed/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an invalid registry version before invoking npm', () => {
    const exec = vi.fn();
    expect(() => installAndRefresh('2.0.0 --unsafe', '.', {}, exec)).toThrow(/Invalid stable/);
    expect(exec).not.toHaveBeenCalled();
  });
});
