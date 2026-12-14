// Shared process and workspace safety primitives used by external workers, MCP clients, and git.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Paths editors, agents and git may later run on their own: never writable directly by workers. */
export const PROTECTED_WRITES = ['.git', '.gitmodules', '.vscode', '.mcp.json', '.claude'];

/** Config for every git run: workspace contents must not run arbitrary hooks or monitors. */
export const GIT_GUARD = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];

/**
 * Take incomplete entries out of the git config passed through the environment
 * (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`), in place. Whatever started
 * Quokka may hand down a set with a value missing, and git then refuses to run in any repository
 * ("missing config value GIT_CONFIG_VALUE_0"). Complete entries are kept, in order.
 */
export function repairGitConfigEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  const given = env['GIT_CONFIG_COUNT'];
  if (given === undefined) return;
  const indexes = Object.keys(env)
    .map((name) => /^GIT_CONFIG_KEY_(0|[1-9]\d*)$/i.exec(name)?.[1])
    .filter((index) => index !== undefined)
    .map(Number)
    .filter((index) => index < Number(given))
    .sort((a, b) => a - b);
  const complete = indexes.flatMap((index): [string, string][] => {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    const value = env[`GIT_CONFIG_VALUE_${index}`];
    return key && value !== undefined ? [[key, value]] : [];
  });
  if (complete.length === Number(given)) return;
  for (const name of Object.keys(env))
    if (/^GIT_CONFIG_(COUNT|(KEY|VALUE)_\d+)$/i.test(name)) delete env[name];
  if (complete.length === 0) return;
  env['GIT_CONFIG_COUNT'] = String(complete.length);
  complete.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
}

/** Minimal allowlist environment for spawned local tools: excludes secret keys and shell hooks. */
export function shellEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) =>
        value !== undefined &&
        /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z_]+|TERM|TZ|TMPDIR|TMP|TEMP|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES(?:\(X86\))?|USERPROFILE|HOMEDRIVE|HOMEPATH)$/i.test(
          name,
        ),
    ),
  );
}

/**
 * Kill a command and everything it started. On Unix it must have been spawned `detached`, so its
 * process group reaches its children; on Windows `taskkill /T` follows parent ids.
 */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    spawn(join(system32, 'taskkill.exe'), ['/F', '/T', '/PID', String(pid)], {
      stdio: 'ignore',
      windowsHide: true,
    }).once('error', () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}
