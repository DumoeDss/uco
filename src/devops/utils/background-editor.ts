import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

// Constant program, never interpolate user paths or credentials into PowerShell.
// Keep the helper in dist so npm installs need no extra binaries or build step.
const helper = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class UcoDesktopLaunch
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int cb;
        public string reserved, desktop, title;
        public int x, y, width, height, cols, rows, fill, flags;
        public short show, reservedBytes;
        public IntPtr reservedPtr, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr process, thread;
        public int pid, tid;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);

    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("user32.dll")] static extern uint WaitForInputIdle(IntPtr process, uint milliseconds);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string exe, StringBuilder command, IntPtr procAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref StartupInfo startup, out ProcessInfo info);

    public static int Launch(string exe, string project, string log, string name)
    {
        // A non-inheritable handle prevents other inherited desktop handles taking precedence.
        const uint CREATE_WINDOW = 2, READ_OBJECTS = 1;
        IntPtr desk = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, CREATE_WINDOW | READ_OBJECTS, IntPtr.Zero);
        if (desk == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            StartupInfo startup = new StartupInfo {
                cb = Marshal.SizeOf(typeof(StartupInfo)), desktop = @"WinSta0\" + name
            };
            ProcessInfo child;
            const uint CREATE_NO_WINDOW = 0x08000000; // suppress console helpers, keep the full Editor UI
            var command = new StringBuilder("\"" + exe + "\" -projectPath \"" + project + "\" -logFile \"" + log + "\"");
            if (!CreateProcessW(exe, command, IntPtr.Zero, IntPtr.Zero, false, CREATE_NO_WINDOW,
                                IntPtr.Zero, project, ref startup, out child))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                // Retain the desktop until the Editor starts its GUI. Plugin readiness uses ping.
                WaitForInputIdle(child.process, 12000);
                return child.pid;
            }
            finally { CloseHandle(child.thread); CloseHandle(child.process); }
        }
        finally { CloseDesktop(desk); }
    }
}
'@
[UcoDesktopLaunch]::Launch($env:UCO_LAUNCH_EXE, $env:UCO_LAUNCH_PROJECT, $env:UCO_LAUNCH_LOG, $env:UCO_LAUNCH_DESKTOP)`;

export interface BackgroundEditor {
  pid: number;
  desktopName: string;
  backgroundLog: string;
}

/** Start a regular GUI editor on its own Win32 desktop. Never switch the input desktop. */
export async function launchBackgroundEditor(
  editorPath: string,
  projectPath: string,
  env: Record<string, string> | undefined,
): Promise<BackgroundEditor> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) {
    throw new Error('Background Editor launch requires Windows.');
  }
  const exe = resolve(editorPath);
  const project = resolve(projectPath);
  if (/[\0"\r\n]/.test(exe + project) || project.endsWith('\\')) {
    throw new Error('Invalid Windows editor or project path.');
  }
  const desktopName = 'uco-' + randomUUID();
  const logs = join(project, 'Logs');
  mkdirSync(logs, { recursive: true });
  const backgroundLog = join(logs, desktopName + '.log');
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let output: string;
  try {
    const { stdout } = await promisify(execFile)(shell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(helper, 'utf16le').toString('base64'),
    ], {
      env: {
        ...process.env, ...env, UCO_LAUNCH_EXE: exe, UCO_LAUNCH_PROJECT: project,
        UCO_LAUNCH_LOG: backgroundLog, UCO_LAUNCH_DESKTOP: desktopName,
      },
      encoding: 'utf8', windowsHide: true, timeout: 45000, maxBuffer: 65536,
    });
    output = stdout.trim();
  } catch (err) {
    // execFile's default error embeds the encoded helper. Report the diagnostic only.
    const failure = err as { stderr?: string; code?: string | number; killed?: boolean };
    const reason = failure.killed ? 'helper timed out' : failure.stderr?.trim().slice(0, 360) || failure.code;
    throw new Error(`Background launch failed (${reason ?? 'PowerShell unavailable'}). Check uco status and ${backgroundLog} before retrying.`);
  }
  const pid = Number(output);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`No Editor PID returned. Check uco status and ${backgroundLog} before retrying.`);
  }
  return { pid, desktopName, backgroundLog };
}
