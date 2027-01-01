import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  callTool: vi.fn(),
  findUnityProcess: vi.fn(),
  readLockfilePid: vi.fn(),
  isProcessAlive: vi.fn(),
  waitForExit: vi.fn(),
}));

vi.mock('../src/devops/utils/unity-process.js', () => ({
  findUnityProcess: mocks.findUnityProcess,
}));

vi.mock('../src/devops/utils/unity-shutdown.js', () => ({
  readLockfilePid: mocks.readLockfilePid,
  isProcessAlive: mocks.isProcessAlive,
  waitForExit: mocks.waitForExit,
}));

vi.mock('../src/util/cli-context.js', async () => {
  const actual = await vi.importActual<typeof import('../src/util/cli-context.js')>(
    '../src/util/cli-context.js',
  );
  return {
    ...actual,
    runCommand: (_command: Command, action: (ctx: unknown) => Promise<unknown>) => (
      async () => action({ transport: { callTool: mocks.callTool } })
    ),
  };
});

import { ToolCallControlError } from '../src/tool-call-control.js';
import { registerClose } from '../src/commands/devops/close.js';

const temporaryDirectories: string[] = [];

function unityProject(): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'uco-close-'));
  temporaryDirectories.push(project);
  fs.mkdirSync(path.join(project, 'ProjectSettings'));
  fs.writeFileSync(
    path.join(project, 'ProjectSettings', 'ProjectVersion.txt'),
    'm_EditorVersion: 6000.5.6f1\n',
  );
  return project;
}

function program(): Command {
  const result = new Command().exitOverride();
  registerClose(result);
  return result;
}

beforeEach(() => {
  mocks.callTool.mockReset();
  mocks.findUnityProcess.mockReset().mockReturnValue({ pid: 4242, commandLine: 'Unity' });
  mocks.readLockfilePid.mockReset().mockReturnValue(null);
  mocks.isProcessAlive.mockReset().mockReturnValue(false);
  mocks.waitForExit.mockReset();
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('safe Editor close regressions', () => {
  it('requests normal close and succeeds only after the resolved PID exits', async () => {
    const project = unityProject();
    mocks.callTool.mockResolvedValue({ StructuredContent: { Ok: true, Accepted: true, EditorPid: 4242 } });
    mocks.waitForExit.mockResolvedValue(true);

    await program().parseAsync(['node', 'uco', 'close', project, '--timeout-seconds', '7']);

    expect(mocks.callTool).toHaveBeenCalledWith(
      'editor-application-request-close',
      {},
      expect.objectContaining({ timeoutMs: 7_000, control: expect.objectContaining({
        expectedPid: 4242,
      }) }),
    );
    expect(mocks.waitForExit).toHaveBeenCalledWith(4242, expect.any(Number), expect.any(String));
    expect(mocks.waitForExit.mock.calls[0][1]).toBeLessThanOrEqual(7_000);
  });

  function requireConfirmation(wrongTool = false) {
    mocks.callTool.mockImplementationOnce(async (tool, _args, { requestID, control }) => {
      const confirmation = { planId: 'plan-7', planHash: 'fixture', expiresAtUnixMs: Date.now() + 60000 };
      throw new ToolCallControlError('confirmation_required', undefined, { details: {
        confirmationPlan: { ...confirmation, requestID, tool: wrongTool ? 'other' : tool },
        retryWith: { requestID, control: { ...control, confirm: true, confirmation } },
      } });
    });
  }

  it('requires explicit confirmation without resending or leaking the plan', async () => {
    requireConfirmation();
    await expect(program().parseAsync(['node', 'uco', 'close', unityProject()]))
      .rejects.toMatchObject({ code: 'close-confirmation-required' });
    expect(mocks.callTool).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched close confirmation', async () => {
    requireConfirmation(true);
    await expect(program().parseAsync(['node', 'uco', 'close', unityProject(), '--confirm']))
      .rejects.toMatchObject({ code: 'close-confirmation-invalid' });
    expect(mocks.callTool).toHaveBeenCalledTimes(1);
  });

  it('observes the target PID through a confirmed close that disconnects before replying', async () => {
    requireConfirmation();
    mocks.callTool.mockRejectedValueOnce(new Error('Plugin disconnected before reply'));
    mocks.waitForExit.mockResolvedValue(true);
    await program().parseAsync(['node', 'uco', 'close', unityProject(), '--confirm', '--timeout-seconds', '15']);
    const [pid, budget] = mocks.waitForExit.mock.calls[0];
    expect(pid).toBe(4242);
    expect(budget).toBeGreaterThan(1_500);
    expect(budget).toBeLessThanOrEqual(15_000);
    expect(mocks.callTool).toHaveBeenCalledTimes(2);
  });

  it('refuses to confirm after the project PID changes', async () => {
    requireConfirmation();
    mocks.findUnityProcess.mockReturnValueOnce({ pid: 4242 }).mockReturnValue({ pid: 4243 });
    await expect(program().parseAsync(['node', 'uco', 'close', unityProject(), '--confirm']))
      .rejects.toMatchObject({ code: 'close-confirmation-invalid' });
    expect(mocks.callTool).toHaveBeenCalledTimes(1);
  });

  it('sends one bound confirmation and still respects unsaved changes', async () => {
    requireConfirmation();
    mocks.callTool.mockResolvedValueOnce({ Ok: false, Accepted: false, Blockers: ['dirty'] });
    await expect(program().parseAsync(['node', 'uco', 'close', unityProject(), '--confirm']))
      .rejects.toMatchObject({ code: 'close-refused' });
    const [[, , first], [tool, args, retry]] = mocks.callTool.mock.calls;
    expect(tool).toBe('editor-application-request-close');
    expect(args).toEqual({});
    expect(retry).toMatchObject({ requestID: first.requestID, control: { ...first.control, confirm: true } });
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it('surfaces saved-or-idle blockers without waiting or terminating the process', async () => {
    const project = unityProject();
    mocks.callTool.mockResolvedValue({
      result: { Ok: false, Accepted: false, Blockers: ['dirty-scene: Assets/Test.unity'] },
    });

    await expect(program().parseAsync(['node', 'uco', 'close', project]))
      .rejects.toMatchObject({ code: 'close-refused' });
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it('rejects the deprecated force flag before contacting the Editor', async () => {
    const project = unityProject();

    await expect(program().parseAsync(['node', 'uco', 'close', project, '--force']))
      .rejects.toMatchObject({ code: 'force-close-disabled' });
    expect(mocks.callTool).not.toHaveBeenCalled();
    expect(mocks.waitForExit).not.toHaveBeenCalled();
  });

  it('returns final state diagnostics after a bounded normal-close timeout', async () => {
    const project = unityProject();
    mocks.callTool
      .mockResolvedValueOnce({ Ok: true, Accepted: true, EditorPid: 4242 })
      .mockResolvedValueOnce({ isCompiling: true, retryCount: 0 });
    mocks.waitForExit.mockResolvedValue(false);

    await expect(program().parseAsync([
      'node', 'uco', 'close', project, '--timeout-seconds', '1',
    ])).rejects.toMatchObject({
      code: 'graceful-timeout',
      details: {
        pid: 4242,
        timeoutSeconds: 1,
        finalState: { isCompiling: true, retryCount: 0 },
      },
    });
    expect(mocks.waitForExit).toHaveBeenCalledTimes(1);
  });
});
