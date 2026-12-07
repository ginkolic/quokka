// Windows sandbox: one MXC ProcessContainer per call, built-in Windows PowerShell inside it.
// Ported from ginkolic/devbot@24976df src/policy/sandbox/sandbox-windows.ts.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { t } from '@quokka/strings';
import type { ExecOptions } from './host.ts';
import {
  physical,
  protectedWorkspacePaths,
  sandboxFailure,
  sandboxInstallationError,
  shellEnvironment,
  type SandboxBackend,
  type SandboxResult,
} from './sandbox.ts';
import { isEnvFileName } from '../platform/env-files.ts';

const require = createRequire(import.meta.url);
const SCAN_LIMIT = 200_000;
// Home matches the Linux globs: ~/.env, one directory down, and two down. Deeper is not covered.
const HOME_ENV_DEPTH = 2;

/** What the Windows sandbox does not cover, for the settings screen. */
export const windowsSandboxNote = () => t('sandbox.windowsNote');

export function nodeSandboxReady(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 24 || (major === 24 && minor >= 21);
}

/** Built-in Windows PowerShell 5.1 executable, or an explicit test override. */
export function powershellPath(): string {
  const override = process.env['QUOKKA_POWERSHELL_PATH']?.trim();
  if (override) return override;
  const systemRoot = process.env['SYSTEMROOT'] || process.env['WINDIR'] || 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function powershellError(file: string): string | undefined {
  if (!existsSync(file)) return t('sandbox.powershellMissing');
  return;
}

const pathOf = (entry: string | { path: string }) =>
  typeof entry === 'string' ? entry : entry.path;
const psQuote = (file: string) => "'" + file.replaceAll("'", "''") + "'";
const winQuote = (file: string) => '"' + file.replaceAll('"', '""') + '"';
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isGitPath = (file: string) =>
  file.split(/[\\/]/).some((part) => part.toLowerCase() === '.git');
const literal = (entry: string | { path: string }) => {
  const file = pathOf(entry);
  return !file.includes('*') && path.win32.isAbsolute(file) ? file : undefined;
};

/**
 * `readonlyPaths: ['C:\\']` plus the work scope; git stays readable, secrets are denied.
 * `tools` are folders we run from ourselves (PowerShell, Node); their drives are readable too so
 * the shell can launch and Node's realpath can lstat the drive root.
 */
export function toMxcPolicy(
  policy: SandboxRuntimeConfig,
  found: { denied: readonly string[]; readonly: readonly string[] },
  exists: (file: string) => boolean = existsSync,
  tools: readonly string[] = [],
): { readwritePaths: string[]; readonlyPaths: string[]; deniedPaths: string[] } {
  const readwritePaths = policy.filesystem.allowWrite.map(pathOf);
  const denyWrite = policy.filesystem.denyWrite.map(pathOf).filter((file) => exists(file));
  const denyRead = policy.filesystem.denyRead.flatMap((entry) => {
    const file = literal(entry);
    return file && exists(file) ? [file] : [];
  });
  const drives = [
    ...new Set([
      'C:\\',
      ...[...readwritePaths, ...tools]
        .map((file) => path.win32.parse(file).root.toUpperCase())
        .filter(Boolean),
    ]),
  ];
  return {
    readwritePaths,
    readonlyPaths: [...new Set([...drives, ...denyWrite.filter(isGitPath), ...found.readonly])],
    deniedPaths: [
      ...new Set([...denyRead, ...denyWrite.filter((file) => !isGitPath(file)), ...found.denied]),
    ],
  };
}

// `cd DIR &&`, `cd DIR;` or `cd DIR` and a newline at the start; DIR plain, '…' or "…" without shell expansion.
const LEADING_CD = /^\s*cd[ \t]+(?:"([^"\\$`]+)"|'([^']+)'|([^\s"'\\$`;&|<>()]+))[ \t]*(?:&&|;|\n)/;

/**
 * MXC can start a process in a read-only folder but cannot chdir into one (EPERM), so a leading
 * `cd` to a read-only folder becomes the starting folder. The policy is unchanged.
 */
export function startFolder(
  command: string,
  cwd: string,
  filesystem: { readwritePaths: readonly string[]; deniedPaths: readonly string[] },
  isDirectory: (dir: string) => boolean = (dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  },
): { command: string; cwd: string } {
  const match = LEADING_CD.exec(command);
  const target = match && (match[1] ?? match[2] ?? match[3]);
  if (!target || target.startsWith('~') || target === '-') return { command, cwd };
  const dir = path.win32.resolve(cwd, target);
  const under = (roots: readonly string[]) =>
    roots.some((root) => {
      const rel = path.win32.relative(root, dir);
      return (
        rel === '' ||
        (rel !== '..' &&
          !rel.startsWith('..\\') &&
          !rel.startsWith('../') &&
          !path.win32.isAbsolute(rel))
      );
    });
  if (under(filesystem.readwritePaths) || under(filesystem.deniedPaths) || !isDirectory(dir))
    return { command, cwd };
  return { command: command.slice(match[0].length), cwd: dir };
}

async function readDir(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

/** Unreadable directories are skipped. The call still stays sandboxed; a skipped home directory is not a failure. */
async function envFiles(root: string, maxDepth: number, seen: { n: number }): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await readDir(dir);
    if (!entries) return;
    for (const entry of entries) {
      if (++seen.n > SCAN_LIMIT) throw new Error(t('sandbox.tooManyFiles'));
      if (isEnvFileName(entry.name)) found.push(path.join(dir, entry.name));
      if (entry.isDirectory() && depth < maxDepth)
        await walk(path.join(dir, entry.name), depth + 1);
    }
  };
  await walk(root, 0);
  return found;
}

function policyHomes(policy: SandboxRuntimeConfig): string[] {
  const homes: string[] = [];
  for (const entry of policy.filesystem.denyRead) {
    const file = literal(entry);
    if (!file || path.win32.basename(file).toLowerCase() !== '.ssh') continue;
    const home = path.win32.dirname(file);
    if (!homes.some((had) => same(had, home))) homes.push(home);
  }
  return homes;
}

async function listed(
  roots: string[],
  homes: string[],
): Promise<{ denied: string[]; readonly: string[]; all: string[] }> {
  const denied: string[] = [];
  const readonly: string[] = [];
  const seen = { n: 0 };
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const file of await protectedWorkspacePaths(root))
      (isGitPath(file) ? readonly : denied).push(file);
    denied.push(...(await envFiles(root, Number.POSITIVE_INFINITY, seen)));
  }
  for (const home of homes) {
    if (!existsSync(home)) continue;
    denied.push(...(await envFiles(home, HOME_ENV_DEPTH, seen)));
  }
  return { denied, readonly, all: [...denied, ...readonly] };
}

function absentProtected(
  policy: SandboxRuntimeConfig,
  exists: (file: string) => boolean,
): string[] {
  return [...policy.filesystem.denyRead, ...policy.filesystem.denyWrite].flatMap((entry) => {
    const file = literal(entry);
    return file && !exists(file) ? [file] : [];
  });
}

interface MxcProcess {
  id: number;
  standardOutput: NodeJS.ReadableStream | null;
  standardError: NodeJS.ReadableStream | null;
  wait(): Promise<{ exitCode: number; timedOut: boolean }>;
  kill(): void;
  dispose(): void;
}
interface MxcApi {
  getPlatformSupport(): { isSupported: boolean; reason?: string; availableMethods: string[] };
  run(request: Record<string, unknown>): Promise<{
    exitCode: number;
    timedOut: boolean;
    stdout: string;
    stderr: string;
  }>;
  spawn(request: Record<string, unknown>): Promise<MxcProcess>;
}

async function loadMxc(): Promise<MxcApi> {
  const spec = '@microsoft/mxc-sdk/v1';
  return import(spec) as Promise<MxcApi>;
}

function mxcPackage(): string | undefined {
  try {
    return require.resolve('@microsoft/mxc-sdk/package.json');
  } catch {
    return undefined;
  }
}

/** Shared by startup discovery and execution; never launches a workload. */
export async function windowsSandboxError(
  overrides: { shell?: string; node?: string; stateRoot?: string } = {},
): Promise<string | undefined> {
  const node = overrides.node ?? process.versions.node;
  if (!nodeSandboxReady(node)) return t('sandbox.nodeTooOld', { node });
  const error = powershellError(overrides.shell ?? powershellPath());
  if (error) return error;
  if (!mxcPackage()) return t('sandbox.mxcMissing');
  const support = (await loadMxc()).getPlatformSupport();
  if (!support.isSupported || !support.availableMethods.includes('processcontainer'))
    return support.reason
      ? t('sandbox.mxcUnsupportedBecause', { reason: support.reason })
      : t('sandbox.mxcUnsupported');
  return;
}

/**
 * One-shot launch probe matching Linux `bwrap /bin/true` and macOS `sandbox-exec /usr/bin/true`.
 * Catches sessions where MXC reports OS support but cannot start PowerShell (for example
 * non-interactive services or nested isolated desktops hitting STATUS_DLL_INIT_FAILED 0xC0000142).
 */
export async function probeWindowsSandboxLaunch(
  overrides: { shell?: string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const shell = overrides.shell ?? powershellPath();
  const mxc = await loadMxc();
  const result = await mxc.run({
    command: `${winQuote(shell)} -NoProfile -NonInteractive -Command "exit 0"`,
    containment: { type: 'processcontainer' },
    filesystem: { readonlyPaths: ['C:\\'] },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: false, clipboard: 'none', allowInputInjection: false },
    inheritDefaultEnvironment: true,
    timeoutMs: overrides.timeoutMs ?? 4000,
  });
  if (result.timedOut) return t('sandbox.probeTimeout', { detail: 'ETIMEDOUT' });
  if (result.exitCode !== 0) {
    const code = '0x' + (result.exitCode >>> 0).toString(16).toUpperCase();
    return t('sandbox.mxcUnsupportedBecause', { reason: `exit ${code}` });
  }
  return;
}

export function windowsSandbox(
  overrides: { shell?: string; node?: string; stateRoot?: string } = {},
): SandboxBackend {
  return {
    execute: (command, cwd, policy, options) =>
      runWindows(command, cwd, policy, options, overrides),
  };
}

async function runWindows(
  command: string,
  cwd: string,
  policy: SandboxRuntimeConfig,
  options: ExecOptions,
  overrides: { shell?: string; node?: string; stateRoot?: string },
): Promise<SandboxResult> {
  options.signal?.throwIfAborted();
  const availabilityError = await windowsSandboxError(overrides);
  if (availabilityError) throw new Error(availabilityError);
  const shell = overrides.shell ?? powershellPath();
  const pkg = mxcPackage()!;
  const writable = policy.filesystem.allowWrite.map(pathOf);
  const unsafe =
    sandboxInstallationError(cwd, tmpdir(), shell, writable) ??
    sandboxInstallationError(cwd, tmpdir(), pkg, writable);
  if (unsafe) throw new Error(unsafe);
  const mxc = await loadMxc();

  const temp = options.tempDir
    ? physical(path.resolve(options.tempDir))
    : (writable.find((file) => same(file, physical(tmpdir())) || same(file, tmpdir())) ??
      physical(tmpdir()));
  mkdirSync(temp, { recursive: true });
  const roots = writable.filter((file) => !same(file, temp));
  const homes = policyHomes(policy);
  const before = await listed(roots, homes);
  const missing = absentProtected(policy, existsSync);
  const filesystem = toMxcPolicy(policy, before, existsSync, [
    path.dirname(shell),
    path.dirname(process.execPath),
  ]);
  // After the installation check, which is about the work scope rather than the starting folder.
  const start = startFolder(command, cwd, filesystem);
  const dir = path.join(temp, 'quokka-sandbox-' + randomUUID());
  mkdirSync(dir);
  const outer = path.join(dir, 'run.ps1');
  // UTF-8 BOM guarantees Windows PowerShell 5.1 reads non-ASCII commands as UTF-8 instead of ANSI.
  const scriptBody = [
    "$ErrorActionPreference = 'Continue'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$env:TEMP = ${psQuote(temp)}`,
    `$env:TMP = ${psQuote(temp)}`,
    `$env:TMPDIR = ${psQuote(temp)}`,
    `$env:LOCALAPPDATA = ${psQuote(temp)}`,
    '$LASTEXITCODE = 0',
    start.command,
    '$__quokkaOk = $?',
    'if (-not $__quokkaOk) {',
    '  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
    '  exit 1',
    '}',
    'exit 0',
  ].join('\r\n');
  writeFileSync(outer, '\uFEFF' + scriptBody + '\r\n', 'utf8');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(shellEnvironment(options.env)))
    if (value !== undefined) env[key] = value;
  if (!env.SYSTEMROOT && process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  if (!env.WINDIR && process.env.WINDIR) env.WINDIR = process.env.WINDIR;
  if (!env.COMSPEC && process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  env.LOCALAPPDATA = temp;
  env.TEMP = temp;
  env.TMP = temp;
  env.TMPDIR = temp;

  let child: MxcProcess | undefined;
  const onAbort = () => {
    try {
      child?.kill();
    } catch {
      /* already gone */
    }
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    child = await mxc.spawn({
      command: `${winQuote(shell)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${winQuote(outer)}`,
      workingDirectory: start.cwd,
      filesystem,
      network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
      ui: { disable: false, clipboard: 'none', allowInputInjection: false },
      containment: { type: 'processcontainer' },
      environment: env,
      inheritDefaultEnvironment: false,
      ...(options.timeout !== undefined ? { timeoutMs: options.timeout * 1000 } : {}),
    });
    if (options.signal?.aborted) throw new Error('aborted');
    let outputTail = '';
    const onChunk = (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputTail = (outputTail + data.toString()).slice(-8192);
      options.onData(data);
    };
    child.standardOutput?.on('data', onChunk);
    child.standardError?.on('data', onChunk);
    const result = await child.wait();
    if (options.signal?.aborted) throw new Error('aborted');
    if (result.timedOut) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      throw new Error(`timeout:${options.timeout}`);
    }
    const after = await listed(roots, homes);
    const created = [
      ...after.all.filter((file) => !before.all.some((had) => same(had, file))),
      ...missing.filter((file) => existsSync(file)),
    ];
    const restriction = created[0]
      ? t('sandbox.protectedCreated', { path: created[0] })
      : result.exitCode !== 0
        ? sandboxFailure(outputTail)
        : undefined;
    return restriction ? { exitCode: result.exitCode, restriction } : { exitCode: result.exitCode };
  } catch (err) {
    if (options.signal?.aborted) throw new Error('aborted');
    throw err;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    try {
      child?.dispose();
    } catch {
      /* already settled */
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
