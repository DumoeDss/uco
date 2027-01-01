import { afterEach, describe, expect, it, vi } from 'vitest';
import { findUnityProcess, lookupUnityProcess } from '../src/devops/utils/unity-process.js';

const mocks = vi.hoisted(() => ({ platform: vi.fn(), probe: vi.fn() }));
vi.mock('os', () => ({ platform: mocks.platform }));
vi.mock('child_process', () => ({ execFileSync: mocks.probe }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const windowsEditor = '"C:\\Program Files\\Unity\\Editor\\Unity.exe"';
const windowsTarget = 'C:\\Workspace\\动作 工程';

describe('Unity project identity on Windows', () => {
  function list(...commands: string[]) {
    mocks.platform.mockReturnValue('win32');
    mocks.probe.mockReturnValue(commands.map((args, i) => `${100 + i}|||${windowsEditor} ${args}`).join('\r\n'));
  }

  it('never substitutes the CLI cwd for the editor launch directory', () => {
    list('-projectPath .', '-projectPath "."', '"-projectPath" "."', '-projectPath ..\\Other',
      '-projectPath .\\Demo', '-projectPath C:Demo', '-projectPath \\Workspace\\Demo', '-projectPath /Workspace/Demo');
    vi.spyOn(process, 'cwd').mockReturnValue('C:\\Workspace');
    for (const project of ['C:\\Workspace', 'C:\\Other', 'C:\\Workspace\\Demo']) {
      expect(lookupUnityProcess(project)).toEqual({ process: null });
    }
  });

  it('prefers a confirmed editor after unrelated editors and import workers', () => {
    list('-projectPath .', '-projectPath D:/Other', `-name AssetImportWorker0 -projectPath "${windowsTarget}"`,
      `"-projectPath" "${windowsTarget}" "-name" "AssetImportWorkerHW0" "-parentPid" "104"`,
      `"-projectPath" "${windowsTarget}" -batchmode`);
    vi.spyOn(process, 'cwd').mockReturnValue(windowsTarget);
    expect(findUnityProcess('.')?.pid).toBe(104);
    expect(findUnityProcess('c:/workspace/动作 工程/')?.pid).toBe(104);
    expect(findUnityProcess('D:/Other')?.pid).toBe(101);
    expect(lookupUnityProcess('D:/Idle')).toEqual({ process: null });
  });

  it('does not truncate paths with adjacent quoted and unquoted segments', () => {
    list(String.raw`-projectPath "C:\Work\My Game"\Sub`,
      String.raw`-projectPath C:\Work\"Other Game"`,
      String.raw`-arg "x=\"-projectPath C:\Other\"" -projectPath "C:\Mine"`,
      '-projectPath "C:/Broken');
    expect(findUnityProcess('C:/Work')).toBeNull();
    expect(findUnityProcess('C:/Work/My Game')).toBeNull();
    expect(findUnityProcess('C:/Work/My Game/Sub')?.pid).toBe(100);
    expect(findUnityProcess('C:/Other')).toBeNull();
    expect(findUnityProcess('C:/Mine')?.pid).toBe(102);
    expect(findUnityProcess('C:/Broken')).toBeNull();
  });

  it('recognizes UNC and ignores flag-shaped text, duplicate paths and workers alone', () => {
    list('-projectPath "//server/share/项目"', '-logFile "log -projectPath C:/Game"',
      '-projectPath D:/Other -projectPath C:/Game', '-projectPath C:/Game -name AssetImportWorker1');
    expect(findUnityProcess('//SERVER/share/项目')?.pid).toBe(100);
    expect(findUnityProcess('C:/Game')).toBeNull();
  });
});

describe.each(['darwin', 'linux'])('%s process listing', platform => {
  it('matches only absolute Unity projects, including paths flattened by ps', () => {
    mocks.platform.mockReturnValue(platform);
    const editor = platform === 'darwin' ? '/Applications/Unity Hub/Unity.app/Contents/MacOS/Unity' : '/opt/Editor/Unity';
    const target = '/workspace/动作 项目';
    mocks.probe.mockReturnValue([
      '99 sh /bin/sh -c /opt/Editor/Unity -projectPath /workspace',
      '106 Unity Unity -projectPath "/Users/Game -Dev" --ci',
      '107 Unity Unity -projectPath /Users/Other -Dev -useHub',
      '100 node Unity -projectPath /workspace',
      `101 Unity ${editor} -projectPath .`,
      `102 Unity ${editor} -projectPath ../Other`,
      `103 Unity ${editor} -name AssetImportWorker0 -projectPath "${target}"`,
      `104 Unity ${editor} -projectPath ${target} -batchmode`,
      '105 Unity Unity "-projectPath" "/Users/My Project" -useHub',
    ].join('\n'));
    vi.spyOn(process, 'cwd').mockReturnValue('/workspace');
    expect(findUnityProcess('/Users/Game')).toBeNull();
    expect(findUnityProcess('/Users/Other')).toBeNull();
    expect(findUnityProcess('/Users/Game -Dev')?.pid).toBe(106);
    expect(findUnityProcess('/Users/Other -Dev')?.pid).toBe(107);
    expect(findUnityProcess('/workspace')).toBeNull();
    expect(findUnityProcess('/Other')).toBeNull();
    expect(findUnityProcess(target)?.pid).toBe(104);
    expect(findUnityProcess('/Users/My Project')?.pid).toBe(105);
    expect(findUnityProcess('/users/My Project')).toBeNull();
  });
});

it.each(['win32', 'darwin', 'linux'])('keeps probe failure distinct from no match on %s', platform => {
  mocks.platform.mockReturnValue(platform);
  mocks.probe.mockImplementation(() => { throw new Error('probe timeout'); });
  expect(lookupUnityProcess(platform === 'win32' ? 'C:/Game' : '/Game'))
    .toEqual({ process: null, detectionError: 'probe timeout' });
});
