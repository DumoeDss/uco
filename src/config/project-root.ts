// Unity project-root discovery — a leaf module (no project imports) so the
// hot path in config/resolve.ts can walk up to a project without pulling in
// the devops/editor machinery.
//
// Motivating report: uco-cocli-nested-working-directory-20260922. Running a
// command from a subdirectory such as `ElectronShell/live-ui` derived a
// different deterministic port from the same repository and failed with
// `transport-connection-refused`, while the identical command from the
// repository root worked. The CLI took cwd as the project path verbatim and
// never looked upward.

import * as fs from 'fs';
import * as path from 'path';

/**
 * Returns true if `projectPath` looks like a Unity project — it contains an
 * `Assets/` directory and a `ProjectSettings/ProjectVersion.txt` file.
 * Pure / no I/O beyond `fs.existsSync`.
 */
export function isUnityProjectDir(projectPath: string): boolean {
  const hasAssets = fs.existsSync(path.join(projectPath, 'Assets'));
  const hasProjectVersion = fs.existsSync(
    path.join(projectPath, 'ProjectSettings', 'ProjectVersion.txt'),
  );
  return hasAssets && hasProjectVersion;
}

export interface ProjectRootResolution {
  /** The path to use as the project root (absolute). */
  projectPath: string;
  /** The directory the CLI started in, when the root was found by walking up. */
  discoveredFrom?: string;
  /** How the path was chosen — for diagnostics and tests. */
  source: 'explicit' | 'cwd' | 'ancestor';
  /**
   * Whether `projectPath` actually looks like a Unity project. False means we
   * fell back to the raw cwd and the caller should say so: dialing a
   * deterministic port derived from a non-project directory is what produced
   * the bare `transport-connection-refused` in
   * uco-cocli-nested-working-directory-20260922.
   */
  isProject: boolean;
}

/**
 * Choose the Unity project root for a command.
 *
 * An explicit `--project` is always honoured exactly as given (never
 * second-guessed). Otherwise the cwd is used when it *is* a project, and only
 * when it is not do we walk up to the nearest ancestor Unity project. If no
 * ancestor qualifies the original cwd is returned unchanged, so the existing
 * "cannot resolve server URL" path and its message are untouched.
 *
 * The walk stops at the filesystem root and never crosses into a parent of a
 * different volume.
 */
export function resolveProjectRoot(
  cwd: string,
  explicitProjectPath?: string,
): ProjectRootResolution {
  if (explicitProjectPath !== undefined && explicitProjectPath !== '') {
    const explicit = path.resolve(explicitProjectPath);
    return { projectPath: explicit, source: 'explicit', isProject: isUnityProjectDir(explicit) };
  }

  const start = path.resolve(cwd);
  if (isUnityProjectDir(start)) {
    return { projectPath: start, source: 'cwd', isProject: true };
  }

  let current = start;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) break; // reached the volume root
    if (isUnityProjectDir(parent)) {
      return { projectPath: parent, discoveredFrom: start, source: 'ancestor', isProject: true };
    }
    current = parent;
  }

  return { projectPath: start, source: 'cwd', isProject: false };
}
