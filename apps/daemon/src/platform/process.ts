// Shared process and workspace safety primitives used by external workers, MCP clients, and git.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Paths editors, agents and git may later run on their own: never writable directly by workers. */
export const PROTECTED_WRITES = ['.git', '.gitmodules', '.vscode', '.mcp.json', '.claude'];

/** Config for every git run: workspace contents must not run arbitrary hooks or monitors. */
export const GIT_GUARD = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];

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
