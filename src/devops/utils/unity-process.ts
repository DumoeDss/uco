import { execFileSync } from 'child_process';
import { platform } from 'os';
import * as path from 'path';
import { verbose } from './ui.js';

export interface UnityProcess {
  pid: number;
  projectPath: string;
  commandLine: string;
}

/** Identify the per-launch log set by uco. This is a diagnostic hint, not proof of process identity. */
export function backgroundLaunchInfo(proc: UnityProcess): { background: true; desktopName: string; backgroundLog: string } | undefined {
  const match = /(?:^|\s)(?:-logFile|"-logFile")\s+"([^"]+)"/i.exec(proc.commandLine);
  if (!match) return undefined;
  const log = path.win32.normalize(match[1]);
  const file = /^(uco-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.log$/i.exec(path.win32.basename(log));
  if (!file || path.win32.dirname(log).toLowerCase() !== path.win32.join(proc.projectPath, 'Logs').toLowerCase()) {
    return undefined;
  }
  return { background: true, desktopName: file[1], backgroundLog: log };
}

/**
 * Check if a Unity Editor process is running with the given project path.
 * Returns process info if found, null otherwise. `detectionError` explains
 * why the answer could not be established (probe timeout/failure) so callers
 * can distinguish "confirmed not running" from "could not detect".
 */
export interface UnityProcessLookup {
  process: UnityProcess | null;
  detectionError?: string;
}

export function findUnityProcess(projectPath: string): UnityProcess | null {
  return lookupUnityProcess(projectPath).process;
}

export function lookupUnityProcess(projectPath: string): UnityProcessLookup {
  const isWindows = platform() === 'win32';
  const resolvedTarget = (isWindows ? path.win32 : path.posix).resolve(projectPath);
  const normalizedTarget = isWindows ? resolvedTarget.toLowerCase() : resolvedTarget;
  const listing = listUnityProcesses(isWindows);

  if (listing.error !== undefined) {
    return { process: null, detectionError: listing.error };
  }

  for (const proc of listing.processes) {
    const normalizedProc = isWindows ? proc.projectPath.toLowerCase() : proc.projectPath;
    if (normalizedProc === normalizedTarget) {
      verbose(`Found Unity process PID ${proc.pid} with project: ${proc.projectPath}`);
      return { process: proc };
    }
  }

  verbose(`No Unity process found for project: ${projectPath}`);
  return { process: null };
}

interface UnityProcessListing {
  processes: UnityProcess[];
  error?: string;
}

function tokenizeWindowsCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = commandLine.length;

  while (i < len) {
    while (i < len && /\s/.test(commandLine[i])) i++;
    if (i >= len) break;

    let token = '';
    let inQuotes = false;

    while (i < len) {
      const ch = commandLine[i];
      if (ch === '\\') {
        let backslashes = 0;
        while (i < len && commandLine[i] === '\\') {
          backslashes++;
          i++;
        }
        if (i < len && commandLine[i] === '"') {
          if (backslashes % 2 === 0) {
            token += '\\'.repeat(backslashes / 2);
            inQuotes = !inQuotes;
            i++;
          } else {
            token += '\\'.repeat((backslashes - 1) / 2) + '"';
            i++;
          }
        } else {
          token += '\\'.repeat(backslashes);
        }
        continue;
      }

      if (ch === '"') {
        inQuotes = !inQuotes;
        i++;
        continue;
      }

      if (!inQuotes && /\s/.test(ch)) {
        break;
      }

      token += ch;
      i++;
    }

    if (inQuotes) return []; // Do not treat a fragment of an unterminated path as a project.
    tokens.push(token);
  }

  return tokens;
}

const unityFlags = [
  'batchmode', 'nographics', 'quit', 'logfile', 'executeMethod', 'runTests', 'testPlatform',
  'buildTarget', 'useHub', 'hubIPC', 'hubSessionId', 'projectName', 'cloudEnvironment', 'name',
  'adb2', 'noUpm', 'job-worker-count', 'importWorkerCount', 'silent-crashes', 'acceptSoftwareTermsOnce',
];
const nextUnityOption = new RegExp(String.raw`\s+(?=--|["']?-(?:${unityFlags.join('|')}|force-\S+)["']?(?:\s|$))`, 'i');

// ps flattens argv. Preserve quoted values and unquoted spaces up to a known
// Unity flag. Never shorten a project to a prefix on an arbitrary " -Dev".
function posixProject(command: string): string | undefined {
  if (/(?:^|\s)["']?-name["']?\s+["']?AssetImportWorker/i.test(command)) return;
  const parts = command.split(/(?:^|\s)["']?-projectPath["']?\s+/i);
  if (parts.length !== 2) return;
  const value = parts[1];
  const quoted = /^(["'])(.*?)\1(?=\s|$)/.exec(value);
  const project = quoted ? quoted[2] : value.split(nextUnityOption, 1)[0];
  return path.posix.isAbsolute(project) ? path.posix.resolve(project) : undefined;
}

// CIM exposes the editor's command line, not its launch directory. Only the
// caller's target may be resolved relative to the CLI's current directory.
function windowsProject(command: string): string | undefined {
  const args = tokenizeWindowsCommandLine(command);
  let project: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const key = args[i].toLowerCase();
    const value = args[i + 1];
    if (key === '-name' && /^AssetImportWorker/i.test(value)) return;
    if (key === '-projectpath') {
      if (project !== undefined || !value) return;
      project = value;
    }
  }
  if (!project) return;
  // win32.isAbsolute also accepts root-relative paths such as \Game.
  const drive = /^[a-z]:[\\/]/i.test(project);
  const unc = /^(?:\\\\|\/\/)(?!\.{1,2}[\\/])[^\\/]+[\\/][^\\/]+/.test(project);
  return drive || unc ? path.win32.resolve(project) : undefined;
}

/**
 * List all running Unity Editor processes with their project paths.
 */
function listUnityProcesses(windows: boolean): UnityProcessListing {
  const results: UnityProcess[] = [];

  try {
    let lines: string[];

    if (windows) {
      const psCommand = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter "Name='Unity.exe'" | ForEach-Object { $_.ProcessId.ToString() + '|||' + $_.CommandLine }`;
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCommand],
        { encoding: 'utf-8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      lines = output.split(/\r?\n/).filter(l => l.trim().length > 0);

      for (const line of lines) {
        const sepIdx = line.indexOf('|||');
        if (sepIdx === -1) continue;

        const pidText = line.substring(0, sepIdx).trim();
        if (!/^\d+$/.test(pidText)) continue;
        const pid = parseInt(pidText, 10);
        const commandLine = line.substring(sepIdx + 3).trim();

        if (!Number.isFinite(pid) || pid <= 0) continue;

        const projectPath = windowsProject(commandLine);
        if (projectPath !== undefined) {
          results.push({ pid, projectPath, commandLine });
        }
      }
    } else {
      // macOS / Linux
      const output = execFileSync(
        'ps',
        ['-ww', '-eo', 'pid,ucomm,args'],
        { encoding: 'utf-8', timeout: 5000, maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      lines = output.split(/\r?\n/).filter(l => l.trim().length > 0);

      for (const line of lines) {
        // Match the OS process name, not a shell passing Unity as an argument.
        const match = line.trim().match(/^(\d+)\s+Unity\s+(.+)$/);
        if (!match) continue;

        const pid = parseInt(match[1], 10);
        const commandLine = match[2];

        if (!Number.isFinite(pid) || pid <= 0) continue;

        const projectPath = posixProject(commandLine);
        if (projectPath !== undefined) {
          results.push({ pid, projectPath, commandLine });
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    verbose(`Failed to list Unity processes: ${message}`);
    verbose(`Found ${results.length} Unity process(es) before the failure`);
    return { processes: results, error: message };
  }

  verbose(`Found ${results.length} Unity process(es)`);
  return { processes: results };
}
