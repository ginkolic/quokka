// Resolves the user's real login-shell PATH on macOS and Linux when Electron launches from a GUI
// dock/launcher (which otherwise omits Homebrew, ~/.local/bin, gh, tailscale, agy, rg, etc.).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const MARKER_START = '__QUOKKA_PATH_START__';
const MARKER_END = '__QUOKKA_PATH_END__';

export function mergePathEntries(
  existing: string | undefined,
  extras: readonly string[],
  sep = delimiter,
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const entry of extras) add(entry);
  for (const entry of (existing ?? '').split(sep)) add(entry);
  return out.join(sep);
}

/** Extract PATH printed between sentinel markers from a login shell invocation. */
export function extractShellPath(stdout: string): string[] {
  const start = stdout.indexOf(MARKER_START);
  const end = stdout.indexOf(MARKER_END);
  if (start === -1 || end === -1 || end <= start) return [];
  const raw = stdout.slice(start + MARKER_START.length, end).trim();
  return raw ? raw.split(':').filter(Boolean) : [];
}

/**
 * Returns an environment copy with login-shell PATH merged on macOS/Linux.
 * No-op on Windows where GUI apps already inherit user and system PATH.
 */
export function resolveDaemonEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: typeof spawnSync = spawnSync,
): NodeJS.ProcessEnv {
  if (platform === 'win32') return { ...baseEnv };

  const home = baseEnv['HOME'] || homedir();
  const fallbackDirs = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
  ].filter((dir) => existsSync(dir));

  let shellEntries: string[] = [];
  const shell = baseEnv['SHELL'] || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  try {
    const probe = run(shell, ['-ilc', `printf '${MARKER_START}%s${MARKER_END}' "$PATH"`], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: baseEnv,
    });
    if (probe.status === 0 && typeof probe.stdout === 'string') {
      shellEntries = extractShellPath(probe.stdout);
    }
  } catch {
    // Fall back to common user/Homebrew directories below.
  }

  const merged = mergePathEntries(baseEnv['PATH'], [...shellEntries, ...fallbackDirs], ':');
  return {
    ...baseEnv,
    PATH: merged,
  };
}
