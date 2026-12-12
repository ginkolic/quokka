// Cross-platform CLI resolution and subprocess spawning for external worker CLIs (e.g. pi, agy).
// Resolves executables on PATH and common package-manager/installer directories (npm, pnpm, bun,
// volta, nvm, fnm, Homebrew, Scoop, ~/.local/bin, etc.), and spawns them cleanly without
// shell-injection hazards, with process-group isolation on Unix for reliable tree cleanup.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path';
import { killTree } from '../platform/process.ts';

const WIN_DEFAULT_PATHEXT = ['.EXE', '.COM', '.CMD', '.BAT'];

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env['PATHEXT'] ?? env['pathext'];
  if (!raw) return WIN_DEFAULT_PATHEXT;
  const parsed = raw
    .split(';')
    .map((ext) => ext.trim().toUpperCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1);
  // Prefer native executables (.EXE/.COM) over batch shims (.CMD/.BAT) when both exist, and
  // ignore script extensions like .PS1/.VBS that CreateProcess/cmd cannot run directly.
  const runnable = parsed.filter((ext) => ['.EXE', '.COM', '.CMD', '.BAT'].includes(ext));
  return runnable.length > 0 ? runnable : WIN_DEFAULT_PATHEXT;
}

function resolveCandidate(
  base: string,
  exts: readonly string[],
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') {
    return isExecutableFile(base) ? base : undefined;
  }
  const existingExt = extname(base).toUpperCase();
  if (existingExt && ['.EXE', '.COM', '.CMD', '.BAT'].includes(existingExt)) {
    return isExecutableFile(base) ? base : undefined;
  }
  for (const ext of exts) {
    const candidate = `${base}${ext.toLowerCase()}`;
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function resolveHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const fromEnv =
    platform === 'win32' ? env['USERPROFILE'] || env['HOME'] : env['HOME'] || env['USERPROFILE'];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  // Only fall back to os.homedir() when env is the real process.env (not an isolated test env).
  return env === process.env ? homedir() : undefined;
}

/**
 * Common directories where Node/Rust/Homebrew/Scoop/native CLI installers place executables,
 * checked after PATH so GUI-launched daemons still discover user-installed agent CLIs.
 */
export function commonCliDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const dirs: string[] = [];
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim().replace(/^"(.*)"$/, '$1');
    if (trimmed) dirs.push(trimmed);
  };
  const home = resolveHome(env, platform);

  if (platform === 'win32') {
    const appData = env['APPDATA'];
    const localAppData = env['LOCALAPPDATA'];
    add(env['PNPM_HOME']);
    add(env['FNM_MULTISHELL_PATH']);
    add(env['NVM_SYMLINK']);
    if (appData) add(join(appData, 'npm'));
    if (localAppData) {
      add(join(localAppData, 'pnpm'));
      add(join(localAppData, 'agy', 'bin'));
    }
    if (home) {
      add(join(home, '.local', 'bin'));
      add(join(home, '.bun', 'bin'));
      add(join(home, '.volta', 'bin'));
      add(join(home, '.opencode', 'bin'));
      add(join(home, '.cargo', 'bin'));
      add(join(home, 'scoop', 'shims'));
    }
    return dirs;
  }

  add(env['PNPM_HOME']);
  add(env['FNM_MULTISHELL_PATH']);
  if (platform === 'darwin') {
    add('/opt/homebrew/bin');
    add('/opt/homebrew/sbin');
  }
  add('/usr/local/bin');
  if (home) {
    add(join(home, '.local', 'bin'));
    add(join(home, '.claude', 'local'));
    add(join(home, '.npm-global', 'bin'));
    add(join(home, '.npm', 'bin'));
    add(join(home, '.bun', 'bin'));
    add(join(home, '.volta', 'bin'));
    add(join(home, '.opencode', 'bin'));
    add(join(home, '.cargo', 'bin'));
    add(join(home, '.asdf', 'shims'));
    add(join(home, '.mise', 'shims'));
    add(join(home, '.local', 'share', 'mise', 'shims'));
    add(join(home, '.nvm', 'current', 'bin'));
    if (platform === 'darwin') {
      add(join(home, 'Library', 'pnpm'));
      add(join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'));
    } else {
      add(join(home, '.local', 'share', 'pnpm'));
      add(join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'));
    }
    // Check installed nvm node versions (newest first) when no nvm `current` symlink exists.
    const nvmVersions = join(home, '.nvm', 'versions', 'node');
    if (existsSync(nvmVersions)) {
      try {
        const versions = readdirSync(nvmVersions).sort((a, b) =>
          b.localeCompare(a, undefined, { numeric: true }),
        );
        for (const ver of versions.slice(0, 5)) add(join(nvmVersions, ver, 'bin'));
      } catch {
        // Ignore unreadable nvm directory.
      }
    }
  }
  return dirs;
}

export interface FindCommandOptions {
  /** Also check common package-manager/installer directories beyond PATH; true by default. */
  includeCommonDirs?: boolean;
  platform?: NodeJS.Platform;
}

const FIND_COMMAND_TTL_MS = 15_000;
const findCommandCache = new Map<string, { at: number; value: string | undefined }>();

/**
 * Find an executable command on PATH or common CLI installation directories (or verify an
 * explicit path). Returns the resolved path, or undefined when not installed.
 */
export function findCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options: FindCommandOptions = {},
): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  const platform = options.platform ?? process.platform;
  const exts = platform === 'win32' ? windowsExtensions(env) : [];
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return resolveCandidate(trimmed, exts, platform);
  }
  const pathEnv = env['PATH'] ?? env['Path'] ?? env['path'] ?? '';
  const useCache = env === process.env;
  const cacheKey = useCache
    ? `${platform}\0${options.includeCommonDirs !== false ? '1' : '0'}\0${exts.join(',')}\0${pathEnv}\0${trimmed}`
    : '';
  if (useCache) {
    const cached = findCommandCache.get(cacheKey);
    if (cached && Date.now() - cached.at < FIND_COMMAND_TTL_MS) return cached.value;
  }
  const sep = platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const searchDirs: string[] = [];
  const pushDir = (raw: string) => {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) return;
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    searchDirs.push(dir);
  };
  for (const rawDir of pathEnv.split(sep)) pushDir(rawDir);
  if (options.includeCommonDirs !== false) {
    for (const extraDir of commonCliDirs(env, platform)) pushDir(extraDir);
  }
  let resolved: string | undefined;
  for (const dir of searchDirs) {
    const hit = resolveCandidate(join(dir, trimmed), exts, platform);
    if (hit) {
      resolved = hit;
      break;
    }
  }
  if (useCache) findCommandCache.set(cacheKey, { at: Date.now(), value: resolved });
  return resolved;
}

/** Linear-time backslash/quote escaping for Windows command-line parsing (avoids regex backtracking). */
function escapeCmdQuotes(arg: string): string {
  let out = '';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i]!;
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) {
    out += '\\'.repeat(backslashes * 2);
  }
  return out;
}

/** Escape one argument for Windows cmd.exe `/d /s /c "..."` invocation. */
export function quoteCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  // Reject CR/LF/NUL — cmd.exe treats newlines as command separators even inside quotes.
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Windows cmd.exe arguments cannot contain CR, LF, or NUL characters');
  }
  // Double-quote the token and escape `%` outside quotes so cmd.exe never expands env vars.
  const escapedQuotes = escapeCmdQuotes(arg);
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${escapedQuotes.replaceAll('%', '"^%"')}"`;
}

/** Build the command line passed after `cmd.exe /d /s /c`. */
export function buildCmdCommand(executable: string, args: readonly string[]): string {
  const parts = [quoteCmdArg(executable), ...args.map(quoteCmdArg)];
  return `"${parts.join(' ')}"`;
}

export interface SpawnCliOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn an external CLI subprocess with piped stdio. On Windows, `.cmd`/`.bat` shims (such as
 * npm-installed `pi.cmd`) are launched through `cmd.exe /d /s /c` with safe verbatim quoting;
 * native binaries and Unix executables are spawned directly without a shell.
 */
export function spawnCli(
  command: string,
  args: readonly string[],
  options: SpawnCliOptions,
): ChildProcessWithoutNullStreams {
  const baseEnv = options.env ?? process.env;
  const resolved = findCommand(command, baseEnv) ?? command;
  // Ensure the resolved binary's folder is on PATH so shims can find sibling binaries (e.g. node).
  let env = baseEnv;
  if (resolved !== command) {
    const binDir = dirname(resolved);
    const pathKey = Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const currentPath = baseEnv[pathKey] ?? '';
    const entries = currentPath.split(delimiter);
    const fold = process.platform === 'win32';
    const hasDir = entries.some((e) =>
      fold ? e.toLowerCase() === binDir.toLowerCase() : e === binDir,
    );
    if (!hasDir) {
      env = {
        ...baseEnv,
        [pathKey]: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
      };
    }
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    const comspec = env['ComSpec'] || env['COMSPEC'] || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', buildCmdCommand(resolved, args)], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  // If an explicit command path exists, spawn it directly; otherwise pass through to trigger ENOENT.
  const target = existsSync(resolved) ? resolved : command;
  return spawn(target, [...args], {
    cwd: options.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Own process group on Unix so killTree(-pid) ends the CLI and every subprocess it started.
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

const CLI_OUTPUT_MAX = 16_384;
const VERSION_TIMEOUT_MS = 5_000;
const UPDATE_TIMEOUT_MS = 180_000;

export interface RunCliCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RunCliCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

/**
 * Run a one-shot external CLI command (such as `--version` or `update`) with closed stdin,
 * bounded stdout/stderr capture, timeout enforcement, and clean process-tree teardown.
 */
export function runCliCommand(
  command: string,
  args: readonly string[],
  options: RunCliCommandOptions = {},
): Promise<RunCliCommandResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }
    const child = spawnCli(command, args, {
      cwd: options.cwd ?? tmpdir(),
      ...(options.env ? { env: options.env } : {}),
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const append = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString('utf8');
      return next.length > CLI_OUTPUT_MAX ? next.slice(-CLI_OUTPUT_MAX) : next;
    };

    const endChild = () => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null)) {
        return;
      }
      killTree(child.pid);
    };

    const finish = (result: RunCliCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      endChild();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutMs = options.timeoutMs ?? VERSION_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            endChild();
          }, timeoutMs)
        : undefined;

    try {
      child.stdin.end();
    } catch {
      // Ignore stdin close failures.
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.on('error', (err: Error) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        aborted,
        error: err.message,
      });
    });
    child.on('close', (code) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        aborted,
      });
    });
  });
}

/** Extract a concise CLI version string (preferring semver) from `--version` stdout/stderr. */
export function parseCliVersion(raw: string): string | undefined {
  // Strip ANSI escape sequences and ignore warning lines printed before the version.
  const cleaned = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^(warning|warn)\b/i.test(line));
  for (const line of lines) {
    const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/.exec(line);
    if (match?.[1]) return match[1];
  }
  const first = lines[0];
  if (first && first.length <= 48 && !/^error\b/i.test(first)) {
    return first.replace(/^v(?=\d)/i, '');
  }
  return undefined;
}

/** Probe an external CLI's installed version via `command --version` (or custom args). */
export async function probeCliVersion(
  command: string,
  args: readonly string[] = ['--version'],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const res = await runCliCommand(command, args, {
    timeoutMs: options.timeoutMs ?? VERSION_TIMEOUT_MS,
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (res.timedOut || res.aborted || res.error || res.exitCode !== 0) return undefined;
  return parseCliVersion(res.stdout) ?? parseCliVersion(res.stderr);
}

/** Run an external CLI's official update command and return normalized success/detail info. */
export async function runCliUpdate(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ ok: boolean; timedOut?: boolean; detail?: string }> {
  const res = await runCliCommand(command, args, {
    timeoutMs: options.timeoutMs ?? UPDATE_TIMEOUT_MS,
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (res.timedOut) return { ok: false, timedOut: true };
  if (res.aborted) return { ok: false, detail: 'cancelled' };
  const combined = `${res.stderr}\n${res.stdout}`
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (res.error) return { ok: false, detail: res.error };
  if (res.exitCode !== 0) {
    const tail = combined.slice(-3).join(' ').slice(0, 300);
    return { ok: false, detail: tail || `exit code ${res.exitCode ?? 'unknown'}` };
  }
  const summary = combined.slice(-2).join(' ').slice(0, 300);
  return { ok: true, ...(summary ? { detail: summary } : {}) };
}
