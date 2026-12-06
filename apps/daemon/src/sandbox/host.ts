// Where the sandbox runs programs: this machine, for now. A worker's workspace will build on it.
// exec, run and killTree are ported from ginkolic/devbot@24976df src/integrations/computers/local.ts
// and its ExecOptions from types.ts; DevBot's wider Computer interface is rewritten elsewhere.
import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';

export interface ExecOptions {
  /** Every chunk of stdout and stderr as it arrives. */
  onData(data: Buffer): void;
  /** Aborting kills the command's processes and rejects with `aborted`. */
  signal?: AbortSignal;
  /** Seconds; passing it kills the command's processes and rejects with `timeout:<seconds>`. */
  timeout?: number;
  /** Explicit child environment; the sandbox passes a scrubbed allowlist. */
  env?: NodeJS.ProcessEnv;
  /** Isolated temporary directory for this sandbox execution (defaults to OS tmpdir). */
  tempDir?: string;
  /** Remove background children before releasing the sandbox's global policy lock. */
  killOnExit?: boolean;
}

export interface RunResult {
  /** Non-zero also when the program could not start or ran too long. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface SandboxHost {
  /** Run a program without a shell, streaming its output. */
  exec(
    argv: readonly string[],
    cwd: string,
    options: ExecOptions,
  ): Promise<{ exitCode: number | null }>;
  /** Run a program without a shell and collect its output. Never rejects. */
  run(argv: readonly string[], cwd: string): Promise<RunResult>;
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

function exec(
  argv: readonly string[],
  cwd: string,
  { onData, signal, timeout, env, killOnExit }: ExecOptions,
): Promise<{ exitCode: number | null }> {
  if (signal?.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      ...(env ? { env } : {}),
      // Its own process group, so killing the command reaches what it started.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let timedOut = false;
    const kill = () => {
      if (child.pid) killTree(child.pid);
    };
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            kill();
          }, timeout * 1000);
    signal?.addEventListener('abort', kill, { once: true });
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      finish();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (err) => settle(() => reject(err)));
    child.once('exit', (code, sig) => {
      if (killOnExit) kill();
      const done = () =>
        settle(() => {
          if (signal?.aborted) reject(new Error('aborted'));
          else if (timedOut) reject(new Error(`timeout:${timeout}`));
          else resolve({ exitCode: code ?? (sig ? 128 : 1) });
        });
      // A background process may keep the pipes open: take what has arrived and close them.
      const grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        done();
      }, 100);
      child.once('close', () => {
        clearTimeout(grace);
        done();
      });
    });
  });
}

function run(argv: readonly string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      argv[0]!,
      argv.slice(1),
      { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, timeout: 60_000 },
      (err, stdout, stderr) =>
        resolve({
          code: !err ? 0 : typeof err.code === 'number' && err.code !== 0 ? err.code : 1,
          stdout,
          stderr: stderr || (err?.message ?? ''),
        }),
    );
  });
}

export const localHost: SandboxHost = { exec, run };
