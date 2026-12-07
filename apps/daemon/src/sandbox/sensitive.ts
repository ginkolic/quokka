// Where secrets live. The sandbox denies these paths; a later approval gate will ask about reads
// of them, however the read is spelled.
// Ported from ginkolic/devbot@24976df src/policy/sensitive.ts. DevBot's agent folder and its fixed
// config file names became options (ownDir, ownSecrets, ownReadable, stateConfigs), and
// gitNamesOnly stays behind with DevBot's shell classifier.
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import type nodePath from 'node:path';
import { isEnvFileName, ENV_TEMPLATES } from '../platform/env-files.ts';

const HOME_SECRETS = [
  '.ssh',
  '.aws',
  '.azure',
  '.config/gcloud',
  '.config/gh',
  '.config/git/credentials',
  '.git-credentials',
  '.gnupg',
  '.netrc',
  '.docker/config.json',
  '.kube/config',
  '.npmrc',
  '.pi/agent/auth.json',
  '.codex/auth.json',
  '.claude/.credentials.json',
];
/** Under `%APPDATA%`: gh and gcloud keep their logins here on Windows, not in the home directory. */
const APPDATA_SECRETS = ['GitHub CLI', 'gcloud', 'Mozilla/Firefox/Profiles'];
/** Under `%LOCALAPPDATA%`. The directory, not one cookie file: profiles move. */
const LOCALAPPDATA_SECRETS = ['Google/Chrome/User Data', 'Microsoft/Edge/User Data'];
const LINUX_BROWSERS = [
  '.config/google-chrome',
  '.config/chromium',
  '.config/microsoft-edge',
  '.mozilla/firefox',
];
const MAC_BROWSERS = [
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Firefox/Profiles',
];
const SYSTEM_SECRETS = ['/etc/shadow', '/etc/gshadow'];

/** Names a glob is tried against: anything matching one of them may match a real env file. */
const ENV_NAMES = ['.env', '.env.local', '.env.development', '.env.production', '.env.test'];

/** Stops a tree walk; past this many entries the tree counts as holding env files. */
const WALK_LIMIT = 50_000;

export interface SensitiveOptions {
  path: typeof nodePath.posix;
  platform: NodeJS.Platform;
  home: string;
  /** Windows' `%APPDATA%`, which may be redirected away from the home directory. */
  appData?: string;
  /** Windows' `%LOCALAPPDATA%`, same idea as `appData`. */
  localAppData?: string;
  workspace: string;
  stateRoot?: string;
  /**
   * Files in the state root that hold configuration or usage, never credentials: readable, but
   * never writable from the sandbox. Exact names only.
   */
  stateConfigs?: readonly string[];
  /** The agent's own folder in the state directory. */
  ownDir?: string;
  /** Parts of `ownDir` that are secret, such as session transcripts. */
  ownSecrets?: readonly string[];
  /** Parts of `ownDir` the agent needs to read to work, such as its skills and instructions. */
  ownReadable?: readonly string[];
  /** Resolves symlinks in an absolute path. */
  physical: (abs: string) => string;
}

export interface SensitiveSet {
  windows: boolean;
  /** Secret files and directories, normalized by `norm`. */
  roots: string[];
  /** The state directory: secret except for the workspace and `own`. */
  state: string[];
  /** The agent's own skills and instructions, which it needs to read to work. */
  own: string[];
  /** Exact global config paths; writes remain protected even inside the workspace. */
  configs: string[];
  /** Existing regular config files, excluding symlinks and directories. */
  readableConfigs: string[];
  workspace: string;
}

/** Unfolded paths for the OS sandbox; do not lowercase paths on a case-sensitive filesystem. */
export function sensitivePaths(o: SensitiveOptions): SensitiveSet {
  const windows = o.platform === 'win32';
  const both = (abs: string) => [...new Set([abs, o.physical(abs)])];
  const roots = HOME_SECRETS.flatMap((rel) => both(o.path.join(o.home, rel)));
  if (!windows) {
    roots.push(...SYSTEM_SECRETS);
    const browsers = o.platform === 'darwin' ? MAC_BROWSERS : LINUX_BROWSERS;
    roots.push(...browsers.flatMap((rel) => both(o.path.join(o.home, rel))));
  } else {
    const roaming = [o.path.join(o.home, 'AppData', 'Roaming'), ...(o.appData ? [o.appData] : [])];
    const local = [
      o.path.join(o.home, 'AppData', 'Local'),
      ...(o.localAppData ? [o.localAppData] : []),
    ];
    roots.push(...roaming.flatMap((d) => APPDATA_SECRETS.flatMap((s) => both(o.path.join(d, s)))));
    roots.push(
      ...local.flatMap((d) => LOCALAPPDATA_SECRETS.flatMap((s) => both(o.path.join(d, s)))),
    );
  }
  const state = o.stateRoot ? both(o.stateRoot) : [];
  // Follow the state root, never a config file: a link must not whitelist its target.
  const configs = state.flatMap((root) =>
    (o.stateConfigs ?? []).map((name) => o.path.join(root, name)),
  );
  const readableConfigs = configs.filter((file) => {
    try {
      return lstatSync(file).isFile();
    } catch {
      return false;
    }
  });
  if (o.stateRoot) roots.push(...both(o.path.join(o.stateRoot, 'secrets')));
  const ownDir = o.ownDir;
  if (ownDir) roots.push(...(o.ownSecrets ?? []).flatMap((rel) => both(o.path.join(ownDir, rel))));
  const own = ownDir ? (o.ownReadable ?? []).flatMap((rel) => both(o.path.join(ownDir, rel))) : [];
  return { windows, roots, state, own, configs, readableConfigs, workspace: o.workspace };
}

export function sensitiveSet(o: SensitiveOptions): SensitiveSet {
  const set = sensitivePaths(o);
  return {
    ...set,
    roots: set.roots.map((p) => norm(p, set.windows)),
    state: set.state.map((p) => norm(p, set.windows)),
    own: set.own.map((p) => norm(p, set.windows)),
    configs: set.configs.map((p) => norm(p, set.windows)),
    workspace: norm(set.workspace, set.windows),
  };
}

/** Sandbox globs also block templates: a deny cannot safely subtract an allow on every backend. */
export const ENV_DENY_GLOBS = ['.[eE][nN][vV]', '.[eE][nN][vV].*'];

/**
 * Compare paths in one spelling: forward slashes and lower case (Windows and macOS ignore case,
 * and a false match only asks). Windows also drops trailing dots and spaces and `::$DATA`.
 */
function norm(p: string, windows: boolean): string {
  let n = p.toLowerCase();
  if (windows) {
    n = n
      .replaceAll('\\', '/')
      .replace(/^\/\/[?.]\//, '')
      .replace(/(?:::\$data|[. ])+(?=\/|$)/g, '');
  }
  n = n.replace(/\/+/g, '/').replace(/\/(?:\.\/)+/g, '/');
  if (n.length > 2 && n.endsWith('/.')) n = n.slice(0, -2);
  return n.length > 1 ? n.replace(/\/+$/, '') : n;
}

const inside = (p: string, dir: string) =>
  p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/');

/** Whether an absolute, symlink-free path is a secret or inside a secret directory. */
export function isSensitive(
  abs: string,
  set: SensitiveSet,
  access: 'read' | 'write' = 'read',
): boolean {
  const n = norm(abs, set.windows);
  if (isEnvFileName(n.slice(n.lastIndexOf('/') + 1))) return true;
  if (set.roots.some((r) => inside(n, r))) return true;
  if (isStateConfig(abs, set))
    return (
      access === 'write' ||
      !set.readableConfigs.some((file) => (set.windows ? norm(file, true) === n : file === abs))
    );
  if (!set.state.some((s) => inside(n, s))) return false;
  return !set.own.some((o) => inside(n, o)) && !inside(n, set.workspace);
}

export function isStateConfig(abs: string, set: SensitiveSet): boolean {
  return set.configs.includes(norm(abs, set.windows));
}

export function isReviewableStatePath(abs: string, set: SensitiveSet): boolean {
  const n = norm(abs, set.windows);
  return (
    set.state.some((root) => inside(n, root)) &&
    !isEnvFileName(n.slice(n.lastIndexOf('/') + 1)) &&
    !set.roots.some((root) => inside(n, root) || inside(root, n))
  );
}

/** State files may be reviewed; credentials and directories containing them may not. */
export function reviewableStatePath(abs: string, options: SensitiveOptions): boolean {
  const { ownDir: _ownDir, ...rest } = options;
  const set = sensitiveSet(rest);
  return isReviewableStatePath(options.physical(abs), set);
}

/** One path part of a glob as a regex. In a shell, a leading wildcard skips a leading dot. */
function partRegex(part: string, matchDot = false): RegExp {
  let re = !matchDot && /^[*?[]/.test(part) ? '(?!\\.)' : '';
  for (let i = 0; i < part.length; i++) {
    const c = part[i]!;
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const close = part.indexOf(']', i + 2);
      if (close < 0) re += '\\[';
      else {
        const body = part
          .slice(i + 1, close)
          .replace(/^!/, '^')
          .replaceAll('\\', '\\\\');
        re += `[${body}]`;
        i = close;
      }
    } else re += c.replace(/[.+^${}()|\]\\/]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return /^/; // A bracket we cannot read might match anything.
  }
}

const hasGlob = (part: string) => /[*?[]/.test(part);

function partMatchesEnv(part: string, matchDot: boolean): boolean {
  if (part.startsWith('.env.') && !ENV_TEMPLATES.has(part)) return true;
  const re = partRegex(part, matchDot);
  return ENV_NAMES.some((n) => re.test(n));
}

/** Whether glob segments `parts` could match a path prefix equal to or inside `want`. */
function globSegmentsReach(parts: readonly string[], want: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const match = (pi: number, wi: number): boolean => {
    // Reached the end of `want`: glob matches `want` itself or something under `want`.
    if (wi === want.length) return true;
    // Ran out of glob parts before reaching `want`: glob matches an ancestor directory of `want`.
    if (pi === parts.length) return true;
    const key = pi * (want.length + 1) + wi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let ok = false;
    const part = parts[pi]!;
    if (part === '**') {
      // `**` matches zero or more path segments.
      ok = match(pi + 1, wi) || match(pi, wi + 1);
    } else if (partRegex(part).test(want[wi]!)) {
      ok = match(pi + 1, wi + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return match(0, 0);
}

/** Whether a shell glob of an absolute path could match a secret, or a directory holding one. */
export function globIsSensitive(glob: string, set: SensitiveSet): boolean {
  const parts = norm(glob, set.windows).split('/');
  if (partMatchesEnv(parts.at(-1)!, false)) return true;
  const firstGlob = parts.findIndex(hasGlob);
  const literal = (firstGlob < 0 ? parts : parts.slice(0, firstGlob)).join('/') || '/';
  const inState = set.state.some((s) => inside(literal, s));
  if (inState && isSensitive(literal, set)) return true;
  const roots = inState ? set.roots : [...set.roots, ...set.state];
  return roots.some((root) => globSegmentsReach(parts, root.split('/')));
}

/**
 * Env files under a directory, or null when the tree is too big to tell. With `respectIgnore`,
 * files git ignores and node_modules are left out, for search tools that skip them too. Symlinks
 * count when `linkHit`, given for tools that follow them, says the link leads to a secret.
 */
export function envFilesUnder(
  root: string,
  respectIgnore: boolean,
  linkHit?: (link: string) => boolean,
): string[] | null {
  const found: string[] = [];
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // A file, or a directory the tool could not read either.
    }
    seen += entries.length;
    if (seen > WALK_LIMIT) return null;
    for (const e of entries) {
      const full = dir.replace(/[\\/]+$/, '') + '/' + e.name;
      // Env files that installed packages ship are published fixtures, not the user's secrets.
      const dependency = /[\\/]node_modules[\\/]/.test(full);
      if (e.isDirectory()) {
        if (e.name !== '.git' && !(respectIgnore && e.name === 'node_modules')) stack.push(full);
      } else if ((isEnvFileName(e.name) && !dependency) || (e.isSymbolicLink() && linkHit?.(full)))
        found.push(full);
    }
  }
  return respectIgnore && found.length ? notIgnored(root, found) : found;
}

function notIgnored(root: string, files: string[]): string[] {
  const git = spawnSync(
    'git',
    [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'safe.bareRepository=explicit',
      '-C',
      root,
      'check-ignore',
      '-z',
      '--',
      ...files,
    ],
    {
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  // 0 is some ignored, 1 is none ignored; anything else, such as no repository, ignores nothing.
  if (git.status !== 0) return files;
  const ignored = new Set(git.stdout.split('\0'));
  return files.filter((f) => !ignored.has(f));
}
