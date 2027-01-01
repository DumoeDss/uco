import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const WINDOWS_EDITOR = 'C:\\Unity\\Editor\\Unity.exe';
const OWNED_SERVER = {
  baseUrl: 'http://127.0.0.1:23456', token: 'bg-secret-token', authorization: 'required' as const, alreadyRunning: false, pid: 31337,
};

const mocks = vi.hoisted(() => ({
  platform: vi.fn(() => 'win32' as NodeJS.Platform),
  findEditorPath: vi.fn(),
  launchEditor: vi.fn(),
  launchBackgroundEditor: vi.fn(),
  findUnityProcess: vi.fn(),
  lookupUnityProcess: vi.fn(),
  prepareOwnedNodeServer: vi.fn(),
  tryDismissLaunchErrorsDialog: vi.fn(),
}));

vi.mock('os', async () => ({ ...(await vi.importActual<typeof import('os')>('os')), platform: mocks.platform }));
vi.mock('../src/devops/utils/unity-editor.js', async () => ({
  ...(await vi.importActual<typeof import('../src/devops/utils/unity-editor.js')>('../src/devops/utils/unity-editor.js')),
  findEditorPath: mocks.findEditorPath,
  launchEditor: mocks.launchEditor,
}));
vi.mock('../src/devops/utils/background-editor.js', () => ({ launchBackgroundEditor: mocks.launchBackgroundEditor }));
vi.mock('../src/devops/utils/unity-process.js', () => ({ findUnityProcess: mocks.findUnityProcess, lookupUnityProcess: mocks.lookupUnityProcess }));
vi.mock('../src/devops/lib/owned-node-server.js', () => ({ prepareOwnedNodeServer: mocks.prepareOwnedNodeServer }));
vi.mock('../src/devops/utils/launch-error-dismiss.js', async () => ({
  ...(await vi.importActual<typeof import('../src/devops/utils/launch-error-dismiss.js')>('../src/devops/utils/launch-error-dismiss.js')),
  tryDismissLaunchErrorsDialog: mocks.tryDismissLaunchErrorsDialog,
}));

import { openProject } from '../src/devops/lib/open.js';
import { registerOpen } from '../src/commands/devops/open.js';

const tempDirs: string[] = [];

function unityProject(withLockfile = false): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'uco-open-bg-'));
  tempDirs.push(project);
  fs.mkdirSync(path.join(project, 'Assets'));
  fs.mkdirSync(path.join(project, 'ProjectSettings'));
  fs.writeFileSync(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.5.6f1\n');
  if (withLockfile) {
    fs.mkdirSync(path.join(project, 'Temp'), { recursive: true });
    fs.writeFileSync(path.join(project, 'Temp', 'UnityLockfile'), '');
  }
  return project;
}

function expectNoServerOrLaunch(): void {
  expect(mocks.prepareOwnedNodeServer).not.toHaveBeenCalled();
  expect(mocks.launchBackgroundEditor).not.toHaveBeenCalled();
  expect(mocks.launchEditor).not.toHaveBeenCalled();
}

beforeEach(() => {
  mocks.platform.mockReset().mockReturnValue('win32');
  mocks.findEditorPath.mockReset().mockResolvedValue(WINDOWS_EDITOR);
  mocks.launchEditor.mockReset();
  mocks.launchBackgroundEditor.mockReset().mockResolvedValue({ pid: 7788, desktopName: 'uco-bg-desktop-1' });
  mocks.findUnityProcess.mockReset().mockReturnValue(null);
  mocks.lookupUnityProcess.mockReset().mockReturnValue({ process: null });
  mocks.prepareOwnedNodeServer.mockReset().mockResolvedValue(OWNED_SERVER);
  mocks.tryDismissLaunchErrorsDialog.mockReset().mockResolvedValue({ kind: 'not-found' });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('uco open --background', () => {
  it('registers opt-in --background on open CLI command', () => {
    const program = new Command();
    registerOpen(program);
    const opt = program.commands.find((c) => c.name() === 'open')?.options.find((o) => o.long === '--background');
    expect(opt).toMatchObject({ long: '--background', required: false });
    expect(opt?.defaultValue).not.toBe(true);
  });

  it('launches on win32 isolated desktop with defaults, env propagation, no token leak, and no auto-dismiss', async () => {
    const project = unityProject();
    const order: string[] = [];
    const events: Array<{ phase: string; [key: string]: unknown }> = [];
    mocks.prepareOwnedNodeServer.mockImplementation(async () => (order.push('server'), OWNED_SERVER));
    mocks.launchBackgroundEditor.mockImplementation(async () => (order.push('bg-launch'), { pid: 7788, desktopName: 'uco-bg-desktop-1' }));

    const result = await openProject({
      projectPath: project, background: true, url: OWNED_SERVER.baseUrl, token: OWNED_SERVER.token,
      auth: 'required', tools: 'scene,console', transport: 'streamableHttp',
      launchDismissTimeoutMs: 60, launchDismissPollIntervalMs: 50, onProgress: (e) => events.push(e),
    });

    expect(order).toEqual(['server', 'bg-launch']);
    expect(mocks.launchBackgroundEditor).toHaveBeenCalledWith(WINDOWS_EDITOR, path.resolve(project), {
      UNITY_COPILOT_HOST: OWNED_SERVER.baseUrl, UNITY_COPILOT_KEEP_CONNECTED: 'true',
      UNITY_COPILOT_TOOLS: 'scene,console', UNITY_COPILOT_TOKEN: OWNED_SERVER.token,
      UNITY_COPILOT_AUTH_OPTION: 'required', UNITY_COPILOT_TRANSPORT: 'streamableHttp', UNITY_COPILOT_START_SERVER: 'false',
    });
    expect(result).toMatchObject({ kind: 'success', success: true, editorPath: WINDOWS_EDITOR, editorPid: 7788, background: true, desktopName: 'uco-bg-desktop-1' });
    expect(mocks.launchEditor).not.toHaveBeenCalled();
    expect(mocks.tryDismissLaunchErrorsDialog).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain(OWNED_SERVER.token);
    expect(JSON.stringify(result)).not.toContain(OWNED_SERVER.token);
  });

  it.each(['darwin', 'linux'] as const)('fails before server start on unsupported platform %s', async (osName) => {
    mocks.platform.mockReturnValue(osName);
    const result = await openProject({ projectPath: unityProject(), background: true });
    expect(result).toMatchObject({ kind: 'failure', success: false });
    if (result.kind === 'failure') expect(result.errorMessage).toMatch(/win32|windows|unsupported/i);
    expectNoServerOrLaunch();
  });

  it.each([
    { name: 'already running', lockfile: false, proc: { pid: 5150, commandLine: `"${WINDOWS_EDITOR}"` }, detectionError: undefined, pattern: /already running/i },
    { name: 'Temp/UnityLockfile present', lockfile: true, proc: null, detectionError: undefined, pattern: /lock\s*file|UnityLockfile|already/i },
    { name: 'process detection error', lockfile: false, proc: null, detectionError: 'CIM query failed', pattern: /CIM query failed|detect|verify|process/i },
  ])('fails closed before server start when $name', async ({ lockfile, proc, detectionError, pattern }) => {
    mocks.findUnityProcess.mockReturnValue(proc);
    mocks.lookupUnityProcess.mockReturnValue(detectionError ? { process: proc, detectionError } : { process: proc });
    const result = await openProject({ projectPath: unityProject(lockfile), background: true });
    expect(result).toMatchObject({ kind: 'failure', success: false });
    if (result.kind === 'failure') expect(result.errorMessage).toMatch(pattern);
    expectNoServerOrLaunch();
  });

  it.each([{ noConnect: true }, { startServer: false }, { transport: 'stdio' as const }])(
    'rejects incompatible option %j with --background before server start',
    async (overrides) => {
      const result = await openProject({ projectPath: unityProject(), background: true, ...overrides });
      expect(result).toMatchObject({ kind: 'failure', success: false });
      expectNoServerOrLaunch();
    },
  );

  it('can use a specified Windows Unity.exe without probing Hub', async () => {
    const project = unityProject();
    const editorPath = path.join(project, 'Unity.exe');
    const invalid = await openProject({ projectPath: project, background: true, editorPath });
    expect(invalid.kind).toBe('failure');
    expectNoServerOrLaunch();
    fs.writeFileSync(editorPath, '');
    const result = await openProject({ projectPath: project, background: true, editorPath });
    expect(result).toMatchObject({ kind: 'success', editorPath });
    expect(mocks.findEditorPath).not.toHaveBeenCalled();
  });

  it('recognizes only the generated log under the same project', async () => {
    const { backgroundLaunchInfo } = await vi.importActual<typeof import('../src/devops/utils/unity-process.js')>('../src/devops/utils/unity-process.js');
    const desktopName = 'uco-bbdb3b6c-294a-483f-89e3-04042622735d';
    const projectPath = 'C:\\Games\\Project X';
    const backgroundLog = projectPath + '\\Logs\\' + desktopName + '.log';
    const proc = { pid: 7, projectPath, commandLine: 'Unity.exe -logFile "' + backgroundLog + '"' };
    expect(backgroundLaunchInfo(proc)).toEqual({ background: true, desktopName, backgroundLog });
    expect(backgroundLaunchInfo({ ...proc, projectPath: 'C:\\Another' })).toBeUndefined();
    expect(backgroundLaunchInfo({ ...proc, commandLine: 'Unity.exe -logFile "Editor.log"' })).toBeUndefined();
  });

  it('redacts tokens and does not fall back to foreground launch on background failure', async () => {
    const secret = 'bg-fail-secret';
    const events: Array<{ phase: string; [key: string]: unknown }> = [];
    mocks.launchBackgroundEditor.mockRejectedValue(new Error(`CreateDesktopW failed --token ${secret}`));

    const result = await openProject({ projectPath: unityProject(), background: true, token: secret, onProgress: (e) => events.push(e) });
    expect(result).toMatchObject({ kind: 'failure', success: false });
    if (result.kind === 'failure') {
      expect(result.errorMessage).toContain('CreateDesktopW failed');
      expect(result.errorMessage).not.toContain(secret);
      expect(result.error.message).not.toContain(secret);
    }
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(mocks.launchEditor).not.toHaveBeenCalled();
    expect(mocks.tryDismissLaunchErrorsDialog).not.toHaveBeenCalled();
  });

  it('keeps normal non-background open behavior and auto-dismiss unchanged', async () => {
    mocks.launchEditor.mockImplementation(() => {
      const child = new EventEmitter() as ChildProcess;
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    const result = await openProject({ projectPath: unityProject(), launchDismissTimeoutMs: 60, launchDismissPollIntervalMs: 50 });
    expect(result).toMatchObject({ kind: 'success', success: true, editorPath: WINDOWS_EDITOR });
    if (result.kind === 'success') expect([result.background, result.desktopName]).toEqual([undefined, undefined]);
    expect(mocks.launchEditor).toHaveBeenCalledTimes(1);
    expect(mocks.launchBackgroundEditor).not.toHaveBeenCalled();
    expect(mocks.prepareOwnedNodeServer).not.toHaveBeenCalled();
    expect(mocks.tryDismissLaunchErrorsDialog).toHaveBeenCalled();
  });
});
