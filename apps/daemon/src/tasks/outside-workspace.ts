// Whether a worker step reached outside its task's workspace (#205). Runtimes with their own
// sandbox (agy's terminal sandbox, Codex's workspace-write sandbox) may read files outside the
// workspace without asking Quokka (PRODUCT 5), so the record marks those steps instead of letting
// them pass as workspace work. This only labels steps and audit entries; it never changes what the
// approval gate allows, asks or blocks.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inside } from './permissions.ts';

/** Where a path token ends: whitespace, quotes, and shell or JSON punctuation. */
const STOP = String.raw`\s'"\x60|;,<>(){}\[\]`;

/** Top-level folders of macOS and Linux that hold files a command might read. */
const POSIX_ROOTS = [
  'home',
  'Users',
  'root',
  'etc',
  'var',
  'tmp',
  'opt',
  'usr',
  'mnt',
  'media',
  'srv',
  'run',
  'private',
  'Volumes',
  'Library',
  'System',
  'proc',
  'sys',
  'dev',
  'snap',
  'nix',
  'bin',
  'sbin',
  'lib',
].join('|');

const PATTERNS: readonly RegExp[] = [
  // C:\Users\... or C:/Users/... (also JSON-escaped C:\\Users\\...).
  new RegExp(String.raw`(?<![A-Za-z0-9])[A-Za-z]:[\\/][^${STOP}]*`, 'g'),
  // \\server\share
  new RegExp(String.raw`(?<![^${STOP}=])\\\\[^\\${STOP}]+\\[^${STOP}]*`, 'g'),
  // /home/x/..., /etc/hosts: only under a known top-level folder, so flags such as `/c` and
  // sed expressions such as `s/a/b/` are not taken for paths.
  new RegExp(String.raw`(?<![^${STOP}=])/(?:${POSIX_ROOTS})(?:/[^${STOP}]*)?(?![^${STOP}/])`, 'g'),
];

/** Home directory references, resolved against the user's home. */
const HOME_REFS =
  /(?<![^\s'"`=(])(?:~|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOME)|%USERPROFILE%)(?=[\\/\s'"`]|$)([\\/][^\s'"`|;,<>(){}[\]]*)?/gi;

/** App data folders always sit under the home folder, never inside a task workspace. */
const APP_DATA = /(?:\$env:(?:APPDATA|LOCALAPPDATA)|%(?:APPDATA|LOCALAPPDATA)%)/i;

/** Device paths that read or write nothing. */
const HARMLESS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin', '/dev/tty']);

/** JSON escapes doubled backslashes; preserve UNC `\\server\share` prefixes and drop trailing punctuation. */
function clean(token: string): string {
  const isUnc = token.startsWith('\\\\');
  const unescaped = isUnc
    ? '\\\\' + token.slice(2).replace(/\\\\/g, '\\')
    : token.replace(/\\\\/g, '\\');
  return unescaped.replace(/…$/, '').replace(/[.:]+$/, '');
}

/** Absolute paths and home references named in `text`, as local paths. */
export function namedPaths(text: string, home = homedir()): string[] {
  const found: string[] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const path = clean(match[0]);
      if (path.length > 1 && !HARMLESS.has(path)) found.push(path);
    }
  }
  for (const match of text.matchAll(HOME_REFS)) {
    const rest = match[1] ? clean(match[1]).replace(/^[\\/]+/, '') : '';
    found.push(rest ? join(home, rest) : home);
  }
  return found;
}

/**
 * Whether `text` (a step's title or input) names a path outside `workspace`. Only paths written
 * out count: a relative path or `..` from the workspace is not followed, so this can miss reads,
 * but it does not mark workspace work as outside.
 */
export function reachesOutside(
  workspace: string,
  texts: readonly (string | undefined)[],
  home = homedir(),
): boolean {
  for (const text of texts) {
    if (!text) continue;
    if (APP_DATA.test(text)) return true;
    if (namedPaths(text, home).some((path) => !inside(workspace, path))) return true;
  }
  return false;
}
