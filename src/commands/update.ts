// Project refresh uses this CLI's bundle unless the caller opts into --latest.
import process from 'node:process';
import { Command } from 'commander';
import kleur from 'kleur';
import { runCommand } from '../util/cli-context.js';
import { CliError } from '../util/errors.js';
import { runUpdate, type UpdateSuccess } from '../devops/lib/update.js';
import { fetchLatestVersion } from '../devops/utils/update-check.js';
import { isNewerVersion } from '../devops/utils/semver.js';
import { getUcoVersion, readOrSeedInstallManifest } from '../skills/install-manifest.js';
import { resolveProjectArg, unwrapResult } from './devops/_helpers.js';
import { installAndRefresh } from './update-cli.js';

interface UpdateOpts {
  dryRun?: boolean;
  force?: boolean;
  skipUnity?: boolean;
  unityOnly?: boolean;
  latest?: boolean;
  offline?: boolean;
}

export function registerUpdate(program: Command): void {
  program
    .command('update [target]')
    .description('Refresh installed Skills, shared runtime and the embedded Unity package + DLLs from this CLI. Target: positional path, --project or detected project root.')
    .option('--latest', 'Check npm and install a newer global @atelierai/uco before refreshing the project')
    .option('--offline', 'Use the local bundle without checking npm')
    .option('--dry-run', 'Print the planned changes without writing anything')
    .option('--force', 'Refresh even when content-identical')
    .option('--unity-only', 'Refresh only the embedded plugin and DLLs, keeping agent files and package resolution')
    .option('--skip-unity', 'Leave the Unity plugin package and NuGet DLL set untouched')
    .action(function (this: Command, targetArg: string | undefined, opts: UpdateOpts) {
      return runCommand(this, async (ctx) => {
        const target = resolveProjectArg(ctx, targetArg);
        if (opts.latest && opts.offline) throw new CliError('Cannot combine --latest and --offline.');
        if (opts.unityOnly && opts.skipUnity) throw new CliError('Cannot combine --unity-only and --skip-unity.');
        const current = getUcoVersion();
        let latest: string | undefined;
        if (!opts.offline) {
          try {
            const version = await fetchLatestVersion();
            if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid stable version');
            latest = version;
          } catch (error) {
            if (opts.latest) throw new CliError('Cannot check npm for the latest uco. ' + String(error), 'update-check');
          }
        }
        const newer = latest && isNewerVersion(current, latest) ? latest : undefined;
        if (opts.latest && newer) {
          const { manifest } = readOrSeedInstallManifest(target, { persist: false });
          if (!manifest) throw new CliError('No uco install found at ' + target + '. Run uco init first.');
          if (opts.dryRun) {
            return { dryRun: true, targetPath: target, cliVersion: current, latestVersion: newer,
              plan: 'Install the newer global CLI, then compute project changes from its bundle.' };
          }
          return installAndRefresh(newer, target, opts);
        }
        const result = await runUpdate({ targetPath: target, ...opts });
        const unwrapped = unwrapResult(result);
        if (result.kind !== 'success') return unwrapped;
        if (newer) result.warnings.push(`uco ${newer} is available on npm. Run uco update --latest to upgrade the global CLI and refresh this project.`);
        const failure = result.agents.find(a => a.status === 'failed') ?? (result.runtime.status === 'failed' ? result.runtime : undefined);
        if (failure) throw new CliError('Update incomplete. ' + failure.error, 'update-incomplete', 1, false, unwrapped);
        if (ctx.output.json) return { ...unwrapped, cliVersion: current, latestVersion: latest };
        printUpdateSummary(result);
        return undefined;
      }, targetArg !== undefined ? { project: targetArg } : undefined)();
    });
}

function printUpdateSummary(result: UpdateSuccess): void {
  const out = process.stderr;
  const w = (s: string): void => { out.write(s + '\n'); };

  if (result.dryRun) w(kleur.bold().yellow('uco update — DRY RUN (no files written)'));
  else if (result.upToDate) w(kleur.bold().gray('uco update — No managed file changes for this local bundle.'));
  else w(kleur.bold().green('uco update — done'));
  w(kleur.gray(`  target     : ${result.targetPath}`));
  w(kleur.gray(`  CLI        : v${result.versionAfter}`));
  const unity = result.unity;
  if (unity.installedVersion || unity.status === 'refreshed') {
    w(`  plugin     : installed ${unity.installedVersion ?? 'unknown'}, bundled ${unity.bundledVersion ?? 'unknown'}` +
      (result.dryRun ? '' : `, on disk after update ${unity.versionAfter ?? 'unknown'}`));
  }
  if (result.seeded && result.seedAgentIds.length > 0) {
    w(kleur.gray(`  migrated   : seeded the install manifest from ${result.seedAgentIds.join(', ')}`));
  }

  if (result.agents.length > 0) {
    w('');
    w(kleur.bold('Agent Skills:'));
    for (const agent of result.agents) {
      const mark = agent.status === 'updated'
        ? kleur.green(`✓ ${agent.changedFileCount} file${agent.changedFileCount === 1 ? '' : 's'} ${result.dryRun ? 'would change' : 'refreshed'}`)
        : agent.status === 'failed'
          ? kleur.red(`✗ ${agent.error ?? 'failed'}`)
          : kleur.gray('  unchanged');
      w(`  ${kleur.cyan(agent.id.padEnd(16))} ${kleur.gray(agent.skillsPath)}  ${mark}`);
    }
    const runtimeLabel = result.runtime.liveCatalogPreserved ? 'agent-runtime (live catalog preserved)' : 'agent-runtime';
    const runtimeMark = result.runtime.status === 'updated'
      ? kleur.green(`✓ ${result.runtime.changedFileCount} file${result.runtime.changedFileCount === 1 ? '' : 's'} refreshed`)
      : result.runtime.status === 'failed'
        ? kleur.red(`✗ ${result.runtime.error ?? 'failed'}`)
        : kleur.gray('  unchanged');
    w(`  ${kleur.cyan(runtimeLabel.padEnd(16))} ${runtimeMark}`);
  }

  w('');
  w(kleur.bold('Unity toolchain:'));
  {
    const mark = result.unity.status === 'refreshed'
      ? kleur.green(`✓ ${result.dryRun ? 'would refresh' : 'refreshed'} (matched set)`)
      : result.unity.status === 'failed'
        ? kleur.red(`✗ ${result.unity.detail}`)
        : kleur.gray(`  ${result.unity.status}`);
    w(`  ${mark}${kleur.gray(result.unity.status !== 'failed' ? ` — ${result.unity.detail}` : '')}`);
  }

  if (result.newAgentAdvisories.length > 0) {
    w('');
    w(kleur.bold('New agents detected (not auto-added):'));
    for (const advisory of result.newAgentAdvisories) {
      w(`  ${kleur.cyan(advisory.id)} — present at ${advisory.detectionPaths.join(', ')}; run ${kleur.gray(`uco init --agent ${advisory.id}`)} to install.`);
    }
  }

  if (result.warnings.length > 0) {
    w('');
    w(kleur.bold().yellow('Warnings:'));
    for (const warning of result.warnings) w(`  ${warning}`);
  }
}
