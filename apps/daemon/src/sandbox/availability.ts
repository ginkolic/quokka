// Ported from ginkolic/devbot@24976df src/policy/sandbox/sandbox-availability.ts.
import { spawnSync } from 'node:child_process';
import { t } from '@quokka/strings';
import type { SandboxAvailability } from './domains.ts';
export type { SandboxAvailability };

const installHelp = (platform: NodeJS.Platform) =>
  platform === 'win32'
    ? t('sandbox.installHelpWindows')
    : platform === 'linux'
      ? t('sandbox.installHelpLinux')
      : platform === 'darwin'
        ? t('sandbox.installHelpMac')
        : t('sandbox.installHelpOther');

let cached: SandboxAvailability | undefined;

function toAvailability(reason: string, platform: NodeJS.Platform): SandboxAvailability {
  return reason
    ? {
        available: false,
        reason: t('sandbox.unavailablePlain'),
        detail: t('sandbox.unavailable', { reason, help: installHelp(platform) }),
      }
    : { available: true };
}

/** Clear the cached probe result (for tests or after installing sandbox dependencies). */
export function resetSandboxProbeCache(): void {
  cached = undefined;
}

/**
 * In-process async probe that never spawns `process.execPath`, so it works identically under Node
 * CLI and inside Electron `utilityProcess` with the `RunAsNode` fuse disabled. Warms the sync
 * `probeSandbox()` cache for the current platform.
 */
export async function probeSandboxAsync(
  options: { platform?: NodeJS.Platform; stateRoot?: string; timeoutMs?: number } = {},
): Promise<SandboxAvailability> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? (platform === 'win32' ? 5000 : 2000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = async (): Promise<string[]> => {
    if (platform === 'win32') {
      const { probeWindowsSandboxLaunch, windowsSandboxError } = await import('./windows.ts');
      const error = await windowsSandboxError();
      if (error) return [error];
      const launchError = await probeWindowsSandboxLaunch({
        timeoutMs: Math.max(500, timeoutMs - 500),
      });
      return launchError ? [launchError] : [];
    }
    const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
    const { errors, warnings } = await SandboxManager.checkDependenciesAsync();
    const out = [...errors];
    if (platform === 'linux' && !errors.length && !warnings.length) {
      const probe = spawnSync(
        'bwrap',
        ['--unshare-all', '--ro-bind', '/', '/', '--', '/bin/true'],
        {
          timeout: 500,
          encoding: 'utf8',
        },
      );
      if (probe.status !== 0)
        out.push(
          t('sandbox.bwrapFailed') +
            (probe.error?.message || probe.stderr || t('sandbox.bwrapHint')),
        );
    }
    if (platform === 'darwin') {
      for (const cmd of ['rg', '/usr/bin/sandbox-exec']) {
        const args =
          cmd === 'rg' ? ['--version'] : ['-p', '(version 1)(allow default)', '/usr/bin/true'];
        if (spawnSync(cmd, args, { timeout: 500 }).status !== 0)
          out.push(cmd + t('sandbox.commandUnavailable'));
      }
    }
    return [...out, ...(platform === 'linux' ? warnings : [])];
  };
  let reason: string;
  try {
    const errors = await Promise.race([
      check(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ETIMEDOUT')), timeoutMs);
        timer.unref();
      }),
    ]);
    reason = errors.join('；');
  } catch (err) {
    reason = t('sandbox.probeTimeout', {
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
  const status = toAvailability(reason, platform);
  if (platform === process.platform) cached = status;
  return status;
}

/** Bound native discovery and dependency checks, including the runtime's global npm lookup. */
export function probeSandbox(
  run: typeof spawnSync = spawnSync,
  platform: NodeJS.Platform = process.platform,
): SandboxAvailability {
  if (run === spawnSync && platform === process.platform && cached) return cached;
  const windows = new URL('./windows.ts', import.meta.url).href;
  const script =
    platform === 'win32'
      ? `const { windowsSandboxError } = await import(${JSON.stringify(windows)}); const error = await windowsSandboxError(); console.log(JSON.stringify(error ? [error] : []));`
      : `const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
       const { errors, warnings } = await SandboxManager.checkDependenciesAsync();
       const { spawnSync } = await import('node:child_process');
       if (process.platform === 'linux' && !errors.length && !warnings.length) {
         const probe = spawnSync('bwrap', ['--unshare-all', '--ro-bind', '/', '/', '--', '/bin/true'], { timeout: 500, encoding: 'utf8' });
         if (probe.status !== 0) errors.push(${JSON.stringify(t('sandbox.bwrapFailed'))} + (probe.error?.message || probe.stderr || ${JSON.stringify(t('sandbox.bwrapHint'))}));
       }
       if (process.platform === 'darwin') for (const cmd of ['rg', '/usr/bin/sandbox-exec']) {
         if (spawnSync(cmd, cmd === 'rg' ? ['--version'] : ['-p', '(version 1)(allow default)', '/usr/bin/true'], { timeout: 500 }).status !== 0) errors.push(cmd + ${JSON.stringify(t('sandbox.commandUnavailable'))});
       }
       console.log(JSON.stringify([...errors, ...(process.platform === 'linux' ? warnings : [])]));`;
  let reason: string;
  try {
    const result = run(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: new URL('../..', import.meta.url),
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0)
      throw (
        result.error ?? new Error(String(result.stderr).trim() || t('sandbox.probeProcessFailed'))
      );
    const errors: unknown = JSON.parse(String(result.stdout).trim());
    if (!Array.isArray(errors) || errors.some((v) => typeof v !== 'string'))
      throw new Error(t('sandbox.probeInvalid'));
    reason = errors.join('；');
  } catch (err) {
    reason = t('sandbox.probeTimeout', {
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  const status = toAvailability(reason, platform);
  if (run === spawnSync && platform === process.platform) cached = status;
  return status;
}
