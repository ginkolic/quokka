// Safe runtime/interpreter probe for the built-in sandboxed micro-worker (`builtin`).
// Detects which local interpreters (node, python3/python, rg, powershell/bash) are actually installed so
// neither the main assistant nor the builtin worker wastes turns guessing unavailable runtimes,
// and computes narrow read-only roots for `strictWorkspaceRead` ($HOME carving).
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { findCommand } from '../tasks/cli.ts';
import { powershellError, powershellPath } from './windows.ts';

export interface SandboxInterpreter {
  /** Logical name shown to prompts, such as `node`, `python3`, or `rg`. */
  name: string;
  /** Command to invoke inside the sandbox shell. */
  command: string;
  /** Short version string when detected. */
  version?: string;
  /** Narrow read-only install root needed if the runtime lives inside `$HOME`. */
  readRoot?: string;
}

export interface SandboxToolchain {
  shell: 'powershell' | 'bash' | 'sh';
  /** False when the expected shell binary (such as Windows PowerShell) is missing. */
  shellAvailable?: boolean;
  interpreters: SandboxInterpreter[];
  /** Deduplicated narrow read-only roots safe to carve out of `$HOME` under `strictWorkspaceRead`. */
  runtimeReadRoots: string[];
}

const PROBE_TIMEOUT_MS = 2500;

/** User personal folders that must never be treated as a safe runtime read root. */
const UNSAFE_HOME_SUBDIRS = new Set([
  'documents',
  'desktop',
  'downloads',
  'pictures',
  'videos',
  'music',
  'onedrive',
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.config',
  '.quokka',
]);

function physical(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
}

function isWithin(child: string, parent: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const c = fold ? child.toLowerCase() : child;
  const p = fold ? parent.toLowerCase() : parent;
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * Only return a narrow install root when it is strictly inside `$HOME` (outside personal data
 * directories) and never `$HOME` itself. Paths outside `$HOME` (e.g. `/usr`, `C:\Program Files`)
 * remain readable without carving `$HOME`.
 */
export function safeHomeRuntimeRoot(candidate: string, homeDir = homedir()): string | undefined {
  const root = physical(candidate);
  const home = physical(homeDir);
  if (!isWithin(root, home) || root.toLowerCase() === home.toLowerCase()) return undefined;
  const rel = root.slice(home.length).replace(/^[\\/]+/, '');
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return undefined;
  if (UNSAFE_HOME_SUBDIRS.has(parts[0]!.toLowerCase())) return undefined;
  return root;
}

function runQuick(
  command: string,
  args: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolveRun) => {
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
      (err, stdout) => {
        if (err) return resolveRun({ ok: false, stdout: '' });
        resolveRun({ ok: true, stdout: String(stdout ?? '').trim() });
      },
    );
  });
}

async function probeNode(homeDir: string): Promise<SandboxInterpreter | undefined> {
  const cmd = findCommand('node');
  if (!cmd) return undefined;
  const res = await runQuick(cmd, ['--version']);
  if (!res.ok || !res.stdout) return undefined;
  const version = res.stdout.split(/\r?\n/)[0]?.trim();
  const exeDir = dirname(physical(cmd));
  // For standard layouts like `.../v24.x/bin/node`, carve the version root (`.../v24.x`).
  const candidateRoot = exeDir.toLowerCase().endsWith(`${sep}bin`) ? dirname(exeDir) : exeDir;
  const readRoot = safeHomeRuntimeRoot(candidateRoot, homeDir);
  return {
    name: 'node',
    command: 'node',
    ...(version ? { version } : {}),
    ...(readRoot ? { readRoot } : {}),
  };
}

async function probePython(homeDir: string): Promise<SandboxInterpreter | undefined> {
  for (const name of ['python3', 'python']) {
    const cmd = findCommand(name);
    if (!cmd) continue;
    // Skip Windows Store execution alias stub (`Microsoft\WindowsApps\python*.exe`) which is not a real interpreter.
    if (process.platform === 'win32' && /[\\/]windowsapps[\\/]/i.test(cmd)) continue;
    const res = await runQuick(cmd, [
      '-c',
      'import sys; print(sys.version.split()[0]); print(sys.base_prefix)',
    ]);
    if (!res.ok || !res.stdout) continue;
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const version = lines[0];
    const basePrefix = lines[1];
    if (!version) continue;
    const readRoot = basePrefix
      ? safeHomeRuntimeRoot(basePrefix, homeDir)
      : safeHomeRuntimeRoot(dirname(physical(cmd)), homeDir);
    return {
      name,
      command: name,
      version,
      ...(readRoot ? { readRoot } : {}),
    };
  }
  return undefined;
}

async function probeRipgrep(homeDir: string): Promise<SandboxInterpreter | undefined> {
  const cmd = findCommand('rg');
  if (!cmd) return undefined;
  const res = await runQuick(cmd, ['--version']);
  if (!res.ok || !res.stdout) return undefined;
  const version = res.stdout
    .split(/\r?\n/)[0]
    ?.replace(/^ripgrep\s+/i, '')
    .trim();
  const readRoot = safeHomeRuntimeRoot(dirname(physical(cmd)), homeDir);
  return {
    name: 'rg',
    command: 'rg',
    ...(version ? { version } : {}),
    ...(readRoot ? { readRoot } : {}),
  };
}

let cachedToolchain: SandboxToolchain | undefined;

export function resetSandboxToolchainCache(): void {
  cachedToolchain = undefined;
}

export function getCachedSandboxToolchain(): SandboxToolchain {
  return (
    cachedToolchain ?? {
      shell: process.platform === 'win32' ? 'powershell' : 'bash',
      interpreters: [],
      runtimeReadRoots: [],
    }
  );
}

/** Probe installed interpreters usable inside the sandbox and cache the result. */
export async function probeSandboxToolchain(
  options: { stateRoot?: string; homeDir?: string; force?: boolean } = {},
): Promise<SandboxToolchain> {
  if (!options.force && cachedToolchain) return cachedToolchain;
  const homeDir = options.homeDir ?? homedir();
  const shell: SandboxToolchain['shell'] =
    process.platform === 'win32' ? 'powershell' : existsSync('/bin/bash') ? 'bash' : 'sh';
  let shellAvailable = process.platform !== 'win32';

  const runtimeReadRoots: string[] = [];
  if (process.platform === 'win32') {
    const ps = powershellPath();
    if (!powershellError(ps)) {
      shellAvailable = true;
      const root = safeHomeRuntimeRoot(dirname(ps), homeDir);
      if (root) runtimeReadRoots.push(root);
    }
  }

  const found = (
    await Promise.all([probeNode(homeDir), probePython(homeDir), probeRipgrep(homeDir)])
  ).filter((item): item is SandboxInterpreter => item !== undefined);

  for (const item of found) {
    if (item.readRoot && !runtimeReadRoots.includes(item.readRoot)) {
      runtimeReadRoots.push(item.readRoot);
    }
  }

  const toolchain: SandboxToolchain = {
    shell,
    shellAvailable,
    interpreters: found,
    runtimeReadRoots,
  };
  cachedToolchain = toolchain;
  return toolchain;
}

/** Format a concise, deterministic summary of sandbox interpreters for model prompts. */
export function formatSandboxToolchain(toolchain: SandboxToolchain): string {
  const parts = [
    ...(toolchain.shellAvailable === false ? [] : [toolchain.shell]),
    ...toolchain.interpreters.map((i) => (i.version ? `${i.name} ${i.version}` : i.name)),
  ];
  return parts.join(', ');
}
