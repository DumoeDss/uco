# Matching an Editor to a Unity project

## Local fix after uco 1.2.0

The CLI checks a process list when resolving an Editor for `status`, `open` and `close`. The published 1.2.0 CLI used the caller's current directory to expand another process's relative `-projectPath`. For example, starting Unity in project A with `-projectPath .` and then running uco from project B could attach A's PID to B's status and prevent B's background launch. The bridge connection to B could still be healthy. This was a CLI discovery defect. No plugin or protocol change is required.

Use an absolute launch argument for unattended Editors. On Windows, start a fresh isolated desktop with the following commands from the project root. Check the receipt against the operating system and the bridge before using the PID. Leave an existing user session running.

```powershell
$project = (Get-Location).Path
$editor = 'D:\Program Files\Unity\6000.5.6f1\Editor\Unity.exe'
$launch = uco --json open $project --background --editor-path $editor | ConvertFrom-Json
if ($LASTEXITCODE -or !$launch.background) { throw 'Check launch log before retrying' }
$state = uco --project $project --json status | ConvertFrom-Json
$state.unity
Get-CimInstance Win32_Process -Filter "ProcessId=$($launch.editorPid)" | Select-Object ProcessId,CreationDate,CommandLine
uco --project $project --json ping
```

Allow time for import and compilation before deciding whether the bridge is available. Match the project, launch PID and unique log path. A successful ping by itself does not establish which project an arbitrary process owns. Keep the launch receipt for normal close. Do not act on an unrelated PID or remove a lock file to override discovery.

## Matching rules

- Only the CLI target can be resolved against the caller's working directory. Relative editor arguments, missing paths and ambiguous duplicate options supply no match. Continue searching for a confirmed absolute launch. A failed process probe remains a detection error.
- Windows uses the Unity.exe CIM list, reads quoted arguments, distinguishes drive and UNC paths from drive-relative and root-relative paths, and compares normalized absolute paths case-insensitively. Import workers named AssetImportWorker, including HW variants, are excluded.
- macOS and Linux check the process name from wide `ps` output and use case-sensitive absolute paths. A flattened command line can lose quoting. Known Unity options delimit an unquoted path. Unusual flags or path components that look like flags can still make this ambiguous. The portable fixtures use simulated process output. Native macOS and Linux sessions still need verification.
- An Editor started with only a relative argument can be absent from the process match even for its own project. A negative match cannot prove that no Editor exists. Check the actual process, bridge identity and project lock. Background launch still refuses an existing target lock and a probe failure. Confirmation still requires the same Editor PID. If the relative launch cannot be confirmed, use that Editor's normal save and close workflow. Avoid relying on the CLI to close it. This change does not infer another process's working directory or change lock ownership.

## Regression check

Run from the development CLI checkout with its dependencies installed.

```powershell
node node_modules/vitest/vitest.mjs run tests/unity-process-identity.test.ts tests/open-background.test.ts tests/open-lifecycle-regression.test.ts tests/close-regression.test.ts --maxWorkers 2
npm run build
```

The four suites passed 39 tests on Windows. They include a relative editor before a real absolute match, CLI working directory changes, quoted flags and path segments, Unicode, UNC, duplicate paths, import workers, shell wrappers and failed probes. A separate Windows check launched a disposable Unity 6000.5.6f1 editor with `-projectPath "."` on an isolated desktop. In a different working directory, the original module returned that Editor's PID and the corrected discovery returned no match. Only the launch owner should close the disposable instance. A production release and registry installation are separate operations.
