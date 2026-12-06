// OS isolation is independent of approval: every allowed shell call still passes this boundary.
// Ported from ginkolic/devbot@24976df src/policy/sandbox/sandbox.ts. DevBot's Computer became the
// narrower SandboxHost, its agent folder became options, and the bash tool and git hooks check that
// tie the sandbox to DevBot's approvals stay behind for the approval gate.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { t } from '@quokka/strings';
import { DEFAULT_SANDBOX_DOMAINS, sandboxDomains } from './domains.ts';
import type { ExecOptions, SandboxHost } from './host.ts';
import { ENV_DENY_GLOBS, reviewableStatePath, sensitivePaths } from './sensitive.ts';
export { DEFAULT_SANDBOX_DOMAINS, sandboxDomains } from './domains.ts';

/** Paths editors, agents and git may later run on their own: never writable from the sandbox. */
export const PROTECTED_WRITES = ['.git', '.gitmodules', '.vscode', '.mcp.json', '.claude'];
/** Config for every git run outside the sandbox: workspace contents must not run. */
export const GIT_GUARD = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];

/** Allowlist rather than a secret-name blacklist: also excludes BASH_ENV, NODE_OPTIONS and agents. */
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

export const within = (file: string, root: string) => {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};
export function physical(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(physical(parent), path.basename(file));
  }
}
const literal = (file: string) => ({ path: file, literal: true as const });
const caseGlob = (name: string) =>
  [...name].map((c) => (/[a-z]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c)).join('');

/** Carve state exceptions without allowRead: broad re-allows would expose secrets beneath them. */
function stateDenies(root: string, exceptions: string[]): string[] {
  if (exceptions.some((p) => within(root, p))) return [];
  if (!exceptions.some((p) => within(p, root))) return [root];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [root];
  }
  return entries.flatMap((name) => stateDenies(path.join(root, name), exceptions));
}

const SCAN_DEPTH = 6;
const SCAN_LIMITS = { entries: 200_000, denies: 1_000 };

/**
 * The runtime's own nested scan reads process.cwd(), the daemon's directory, not the workspace.
 * Any failure or overflow throws: the call then asks rather than runs with unknown protection.
 */
export async function protectedWorkspacePaths(
  workspace: string,
  limits = SCAN_LIMITS,
): Promise<string[]> {
  const names = new Set<string>(PROTECTED_WRITES);
  const found: string[] = [];
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++entries > limits.entries) throw new Error(t('sandbox.tooManyFiles'));
      const file = path.join(dir, entry.name);
      if (names.has(entry.name)) {
        found.push(file);
        if (found.length > limits.denies) throw new Error(t('sandbox.tooManyProtected'));
      } else if (entry.isDirectory() && entry.name !== 'node_modules' && depth < SCAN_DEPTH) {
        await walk(file, depth + 1);
      }
    }
  };
  await walk(workspace, 1);
  return found;
}

export interface SandboxPolicyOptions {
  workspace: string;
  directories?: string[];
  /** Reviewed state reads, for this invocation only; hard credential denies stay in force. */
  readPaths?: string[];
  stateRoot?: string;
  /** See SensitiveOptions. */
  stateConfigs?: readonly string[];
  ownDir?: string;
  ownSecrets?: readonly string[];
  ownReadable?: readonly string[];
  home?: string;
  temp?: string;
  /** Windows `%APPDATA%` / `%LOCALAPPDATA%` when they are not under the home directory. */
  appData?: string;
  localAppData?: string;
  platform?: NodeJS.Platform;
  domains?: readonly string[];
  /**
   * Restrict host filesystem reads by denying the user's home directory (`$HOME`), carving out
   * only the task workspace, isolated temp directory, explicit directories/readPaths, and narrow
   * runtime interpreter roots. Used by `builtin` `readonly-compute` sandbox execution.
   */
  strictWorkspaceRead?: boolean;
  /** Narrow read-only runtime/interpreter install roots carved out when `strictWorkspaceRead` is on. */
  runtimeReadRoots?: readonly string[];
}

export async function sandboxPolicy(
  host: SandboxHost,
  o: SandboxPolicyOptions,
): Promise<SandboxRuntimeConfig> {
  const workspace = physical(path.resolve(o.workspace));
  const temp = physical(o.temp ?? tmpdir());
  const roots = [
    ...new Set([workspace, ...(o.directories ?? []).map((p) => physical(path.resolve(p)))]),
  ];
  // Shared temp stays writable, but only explicit workspace/directory roots are scanned.
  const scope = [...new Set([workspace, temp, ...roots])];
  const platform = o.platform ?? process.platform;
  const home = o.home ?? homedir();
  const appData = o.appData ?? (platform === 'win32' ? process.env.APPDATA : undefined);
  const localAppData =
    o.localAppData ?? (platform === 'win32' ? process.env.LOCALAPPDATA : undefined);
  const sensitiveOptions = {
    path,
    platform,
    home,
    workspace,
    physical,
    ...(appData ? { appData } : {}),
    ...(localAppData ? { localAppData } : {}),
    ...(o.stateRoot ? { stateRoot: o.stateRoot } : {}),
    ...(o.stateConfigs ? { stateConfigs: o.stateConfigs } : {}),
    ...(o.ownDir ? { ownDir: o.ownDir } : {}),
    ...(o.ownSecrets ? { ownSecrets: o.ownSecrets } : {}),
    ...(o.ownReadable ? { ownReadable: o.ownReadable } : {}),
  };
  const secrets = sensitivePaths(sensitiveOptions);
  const reads = (o.readPaths ?? []).map(physical);
  if (reads.some((p) => !reviewableStatePath(p, sensitiveOptions)))
    throw new Error(t('sandbox.readGrantOutside'));
  const carve = (root: string, exceptions: string[]) =>
    existsSync(root) ? stateDenies(root, exceptions) : [root];
  const hardRoots = secrets.roots.filter((root) => !reviewableStatePath(root, sensitiveOptions));
  const strictHomeDenies = o.strictWorkspaceRead
    ? carve(physical(home), [
        workspace,
        temp,
        ...roots,
        ...reads,
        ...(o.runtimeReadRoots ?? []).map((p) => physical(path.resolve(p))),
      ])
    : [];
  const denyRead = [
    ...new Set([
      ...hardRoots,
      ...secrets.roots
        .filter((root) => !hardRoots.includes(root))
        .flatMap((root) => carve(root, reads)),
      ...secrets.state.flatMap((root) =>
        carve(root, [workspace, ...secrets.own, ...secrets.readableConfigs, ...reads]),
      ),
      ...strictHomeDenies,
    ]),
  ].map(literal);
  const secretGlobs = hardRoots
    .filter((root) => platform !== 'linux' || within(root, home))
    .map((root) =>
      within(root, home)
        ? home + '/' + path.relative(home, root).split(path.sep).map(caseGlob).join('/')
        : path.dirname(root) + '/' + caseGlob(path.basename(root)),
    );
  // Linux expands globs by walking the host. Bound home to two directory levels;
  // only the workspace and allowed directories get a recursive walk, never shared temp.
  const envGlobs = ENV_DENY_GLOBS.flatMap((g) =>
    platform === 'linux'
      ? [
          ...roots.map((root) => `${root}/**/${g}`),
          ...['', '*/', '*/*/'].map((depth) => `${home}/${depth}${g}`),
        ]
      : [`/**/${g}`],
  );
  const gitDirs: string[] = [];
  for (const root of roots)
    for (const flag of ['--absolute-git-dir', '--git-common-dir']) {
      const result = await host.run(
        ['git', ...GIT_GUARD, 'rev-parse', '--path-format=absolute', flag],
        root,
      );
      if (result.code === 0) gitDirs.push(physical(path.resolve(root, result.stdout.trim())));
      else if (existsSync(path.join(root, '.git'))) throw new Error(t('sandbox.gitDirUnknown'));
    }
  const deniedWrites = [
    ...gitDirs,
    ...secrets.configs,
    ...secrets.configs.map(physical),
    ...roots.filter((root) =>
      root.split(path.sep).some((part) => PROTECTED_WRITES.includes(part.toLowerCase())),
    ),
    ...roots.flatMap((root) => PROTECTED_WRITES.map((n) => path.join(root, n))),
  ];
  // Missing root paths get runtime mount placeholders. bwrap takes no patterns, so nested
  // paths are found here; ones created during a command remain a documented Linux limit.
  if (platform === 'linux')
    for (const root of roots)
      if (existsSync(root)) deniedWrites.push(...(await protectedWorkspacePaths(root)));
  for (const extra of [
    path.join(home, '.npm', '_logs'),
    path.join(home, '.claude', 'debug'),
    '/tmp/claude',
  ]) {
    if (!scope.some((root) => within(extra, root))) deniedWrites.push(extra);
  }
  return {
    network: {
      allowedDomains: sandboxDomains(o.domains ?? DEFAULT_SANDBOX_DOMAINS),
      deniedDomains: ['localhost', '*.localhost', 'metadata.google.internal', 'metadata.goog'],
      deniedResolvedAddresses: [
        '127.0.0.0/8',
        '169.254.0.0/16',
        '100.100.100.200/32',
        '::1/128',
        'fe80::/10',
        'fd00:ec2::254/128',
      ],
      // Never inherit an upstream proxy: it would resolve names outside our address guard.
      parentProxy: { http: '', https: '', noProxy: '' },
      strictAllowlist: true,
      allowLocalBinding: false,
      allowAllUnixSockets: false,
      allowUnixSockets: [],
    },
    filesystem: {
      allowWrite: scope.map(literal),
      denyRead: [...denyRead, ...secretGlobs, ...envGlobs],
      denyWrite: [
        ...[...new Set(deniedWrites)].map(literal),
        ...(platform === 'darwin'
          ? roots.flatMap((root) => PROTECTED_WRITES.map((name) => `${root}/**/${caseGlob(name)}`))
          : []),
      ],
    },
  };
}

/** Checked before importing or initializing the runtime, and again before each call. */
export function sandboxInstallationError(
  workspace: string,
  temp = tmpdir(),
  runtimeFile = fileURLToPath(import.meta.resolve('@anthropic-ai/sandbox-runtime')),
  directories: string[] = [],
): string | undefined {
  const runtime = physical(runtimeFile);
  if ([workspace, temp, ...directories].some((root) => within(runtime, physical(root))))
    return t('sandbox.installWritable');
  return;
}

export interface SandboxResult {
  exitCode: number | null;
  restriction?: string;
}
/** Output evidence supplements runtime events; a failing test alone is not a sandbox denial. */
export function sandboxFailure(output: string): string | undefined {
  const hit =
    /permission denied|operation not permitted|access is denied|read-only file system|\b(?:EROFS|EACCES|EPERM|ENOTFOUND|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ERR_SRT_RESOLVED_ADDRESS_DENIED)\b|could not resolve|(?:proxy|CONNECT tunnel)[^\r\n]*(?:denied|refused|forbidden|403|407)|X-Proxy-Error|host is not on the allow list/i.exec(
      output,
    );
  return hit ? t('sandbox.restricted', { hit: hit[0] }) : undefined;
}
export interface SandboxBackend {
  execute(
    command: string,
    cwd: string,
    policy: SandboxRuntimeConfig,
    options: ExecOptions,
  ): Promise<SandboxResult>;
}
// The proxy reads global policy, even with customConfig. Hold this lock until every child is gone.
let tail: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const result = tail.then(fn, fn);
  tail = result.catch(() => {});
  return result;
}
type RuntimeManager = Pick<
  typeof import('@anthropic-ai/sandbox-runtime').SandboxManager,
  'initialize' | 'reset'
>;
/**
 * Start the runtime for a policy. On Linux, 0.0.81 gives its socat bridges about 600 ms to create
 * their sockets, which a busy or briefly stalled machine can miss; that failure is transient, so
 * reset and try again a few times. Any other failure is thrown at once.
 */
export async function initializeRuntime(
  runtime: RuntimeManager,
  policy: SandboxRuntimeConfig,
  attempts = 3,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await runtime.initialize(policy, async () => false);
      return;
    } catch (err) {
      const transient = err instanceof Error && /Failed to create bridge sockets/.test(err.message);
      if (!transient || attempt >= attempts) throw err;
      await runtime.reset();
    }
  }
}
let manager: typeof import('@anthropic-ai/sandbox-runtime').SandboxManager | undefined;
let cleanupFailed = false;
async function resetRuntime(): Promise<void> {
  try {
    await manager?.reset();
    cleanupFailed = false;
  } catch (err) {
    cleanupFailed = true;
    throw err;
  }
}
export function runtimeSandbox(
  host: SandboxHost,
  options?: { stateRoot?: string },
): SandboxBackend {
  if (process.platform === 'win32')
    return {
      execute: async (command, cwd, policy, execOptions) =>
        (await import('./windows.ts'))
          .windowsSandbox(options?.stateRoot ? { stateRoot: options.stateRoot } : {})
          .execute(command, cwd, policy, execOptions),
    };
  return {
    execute: (command, cwd, policy, options) =>
      exclusive(async () => {
        options.signal?.throwIfAborted();
        if (cleanupFailed) throw new Error(t('sandbox.cleanupFailed'));
        const writable = policy.filesystem.allowWrite.map((p) =>
          typeof p === 'string' ? p : p.path,
        );
        const unsafe = sandboxInstallationError(cwd, tmpdir(), undefined, writable);
        if (unsafe) throw new Error(unsafe);
        manager ??= (await import('@anthropic-ai/sandbox-runtime')).SandboxManager;
        const dependencies = await manager.checkDependenciesAsync();
        if (dependencies.errors.length) throw new Error(dependencies.errors.join('; '));
        // Without seccomp a Linux command can reach any Unix socket, such as docker.sock.
        if (process.platform === 'linux' && dependencies.warnings.length)
          throw new Error(dependencies.warnings.join('; '));
        // This runtime release doesn't check rg on macOS; we require it on both platforms.
        if (process.platform === 'darwin' && (await host.run(['rg', '--version'], cwd)).code !== 0)
          throw new Error(t('sandbox.noRipgrep'));
        // 0.0.81 grants are session-wide on Windows; POSIX wraps accept per-call policy.
        // Reinitialize after every reset so additions and revocations never reuse old grants.
        try {
          await initializeRuntime(manager, policy);
        } catch (err) {
          await resetRuntime();
          throw err;
        }
        const id = randomUUID();
        try {
          // A binary on PATH is not proof that AppArmor/user namespaces allow it to start.
          // Probe without the user's command so a launcher failure is an unavailable card.
          const probe = await manager.wrapWithSandboxArgv(
            'true',
            '/bin/bash',
            policy,
            options.signal,
            cwd,
            { commandId: randomUUID(), commandText: 'sandbox startup probe' },
          );
          let startupOutput = '';
          const started = await host
            .exec(probe.argv, cwd, {
              ...options,
              timeout: Math.min(options.timeout ?? 5, 5),
              onData: (data) => {
                startupOutput = (startupOutput + data.toString()).slice(-4000);
              },
              env: shellEnvironment(options.env ?? probe.env),
              killOnExit: true,
            })
            .catch((err: unknown) => {
              if (options.signal?.aborted) throw err;
              throw new Error(
                t('sandbox.probeFailed', {
                  detail: err instanceof Error ? err.message : String(err),
                }),
              );
            });
          if (started.exitCode !== 0)
            throw new Error(t('sandbox.probeFailed', { detail: startupOutput }));
          const wrapped = await manager.wrapWithSandboxArgv(
            command,
            '/bin/bash',
            policy,
            options.signal,
            cwd,
            { commandId: id, commandText: command },
          );
          const warnings = manager.getLinuxGlobPatternWarnings();
          if (warnings.length)
            throw new Error(t('sandbox.globsUnenforced', { detail: warnings.join(', ') }));
          let outputTail = '';
          let restriction: string | undefined;
          const result = await host.exec(wrapped.argv, cwd, {
            ...options,
            onData: (data) => {
              outputTail = (outputTail + data.toString()).slice(-8192);
              restriction ??= sandboxFailure(outputTail);
              options.onData(data);
            },
            env: shellEnvironment(options.env ?? wrapped.env),
            killOnExit: true,
          });
          const annotation = manager.annotateStderrWithSandboxFailures(id, '');
          const reason = annotation || (result.exitCode !== 0 ? restriction : undefined);
          if (reason) return { ...result, restriction: reason };
          return result;
        } finally {
          manager.cleanupAfterCommand();
          // Tear down the proxy too: a daemonized descendant must not inherit a later agent's domains.
          await resetRuntime();
        }
      }),
  };
}
export async function closeSandbox(): Promise<void> {
  await exclusive(resetRuntime);
}
