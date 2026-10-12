// Regression: project-root discovery from a nested working directory.
//
// Report uco-cocli-nested-working-directory-20260922: running the same uco
// command from the repository root worked, but from a subdirectory
// (`ElectronShell/live-ui`) it derived a different deterministic port from the
// same repository and failed with `transport-connection-refused`. The CLI took
// cwd as the project path verbatim and never looked upward.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isUnityProjectDir, resolveProjectRoot } from '../src/config/project-root.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uco-project-root-'));
  temporaryDirectories.push(directory);
  return directory;
}

function makeUnityProject(root: string): void {
  fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ProjectSettings'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f3\n');
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    fs.rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe('resolveProjectRoot', () => {
  it('uses the cwd unchanged when it is already a Unity project', () => {
    const root = temporaryDirectory();
    makeUnityProject(root);

    const resolved = resolveProjectRoot(root);

    expect(resolved.projectPath).toBe(path.resolve(root));
    expect(resolved.source).toBe('cwd');
    expect(resolved.isProject).toBe(true);
    expect(resolved.discoveredFrom).toBeUndefined();
  });

  it('walks up to the project root when invoked from a nested directory', () => {
    const root = temporaryDirectory();
    makeUnityProject(root);
    const nested = path.join(root, 'ElectronShell', 'live-ui');
    fs.mkdirSync(nested, { recursive: true });

    const resolved = resolveProjectRoot(nested);

    expect(resolved.projectPath).toBe(path.resolve(root));
    expect(resolved.source).toBe('ancestor');
    expect(resolved.isProject).toBe(true);
    // The caller needs to know where we started so it can say so out loud.
    expect(resolved.discoveredFrom).toBe(path.resolve(nested));
  });

  it('prefers the nearest ancestor when projects are nested', () => {
    const outer = temporaryDirectory();
    makeUnityProject(outer);
    const inner = path.join(outer, 'inner');
    makeUnityProject(inner);
    const nested = path.join(inner, 'Assets', 'Scripts');
    fs.mkdirSync(nested, { recursive: true });

    const resolved = resolveProjectRoot(nested);

    expect(resolved.projectPath).toBe(path.resolve(inner));
    expect(resolved.source).toBe('ancestor');
  });

  it('never second-guesses an explicit --project', () => {
    const root = temporaryDirectory();
    makeUnityProject(root);
    const nested = path.join(root, 'sub');
    fs.mkdirSync(nested, { recursive: true });
    const explicit = path.join(root, 'explicit-target');
    fs.mkdirSync(explicit, { recursive: true });

    // Even from a nested dir, and even when the explicit path is not itself a
    // project, the flag wins verbatim.
    const resolved = resolveProjectRoot(nested, explicit);

    expect(resolved.projectPath).toBe(path.resolve(explicit));
    expect(resolved.source).toBe('explicit');
    expect(resolved.isProject).toBe(false);
    expect(resolved.discoveredFrom).toBeUndefined();
  });

  it('falls back to the cwd and reports isProject=false when nothing qualifies', () => {
    const root = temporaryDirectory();
    const nested = path.join(root, 'not-a-project', 'deeper');
    fs.mkdirSync(nested, { recursive: true });

    const resolved = resolveProjectRoot(nested);

    expect(resolved.projectPath).toBe(path.resolve(nested));
    expect(resolved.source).toBe('cwd');
    expect(resolved.isProject).toBe(false);
    expect(resolved.discoveredFrom).toBeUndefined();
  });

  it('does not treat a directory with only Assets as a project', () => {
    const root = temporaryDirectory();
    fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });

    expect(isUnityProjectDir(root)).toBe(false);
    expect(resolveProjectRoot(root).isProject).toBe(false);
  });

  it('does not treat a directory with only ProjectVersion.txt as a project', () => {
    const root = temporaryDirectory();
    fs.mkdirSync(path.join(root, 'ProjectSettings'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f3\n');

    expect(isUnityProjectDir(root)).toBe(false);
    expect(resolveProjectRoot(root).isProject).toBe(false);
  });
});
