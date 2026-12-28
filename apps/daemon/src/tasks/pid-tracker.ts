// Tracks live external worker CLI child PIDs in a per-daemon JSON registry so orphaned worker
// subprocesses left behind by an abrupt daemon crash (SIGKILL / power loss) are safely reaped
// on the next startup without touching unrelated processes.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { killTree } from '../platform/process.ts';

export interface TrackedWorkerPid {
  pid: number;
  taskId: string;
  runtime: string;
  command?: string;
  daemonPid: number;
  startedAt: number;
}

export interface ReapOrphansOptions {
  /** Override liveness probe for deterministic unit tests. */
  isAlive?: (pid: number) => boolean;
  /** Override command verification for deterministic unit tests. */
  matchesCommand?: (entry: TrackedWorkerPid) => boolean;
  /** Override process-tree termination for deterministic unit tests. */
  kill?: (pid: number) => void;
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists under another UID; ESRCH means it does not exist.
    return code === 'EPERM';
  }
}

/**
 * Best-effort guard against PID reuse on Linux: when `/proc/<pid>/cmdline` is readable and a
 * command name was recorded, verify the command token appears before terminating the process.
 */
function defaultMatchesCommand(entry: TrackedWorkerPid): boolean {
  if (!entry.command || process.platform !== 'linux') return true;
  try {
    const cmdline = readFileSync(`/proc/${entry.pid}/cmdline`, 'utf8')
      .replaceAll('\0', ' ')
      .toLowerCase();
    if (!cmdline.trim()) return false;
    const base = entry.command.split(/[\\/]/).at(-1)?.toLowerCase() ?? entry.command.toLowerCase();
    return base.length === 0 || cmdline.includes(base);
  } catch {
    return false;
  }
}

export class WorkerPidTracker {
  readonly filePath: string;
  private readonly active = new Map<number, TrackedWorkerPid>();

  constructor(workspacesDir: string) {
    this.filePath = join(workspacesDir, '.worker-pids.json');
  }

  /** Record a live worker child PID; returns an idempotent unregister callback. */
  track(entry: { pid: number; taskId: string; runtime: string; command?: string }): () => void {
    const pid = Math.trunc(entry.pid);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      return () => {};
    }
    this.active.set(pid, {
      pid,
      taskId: entry.taskId,
      runtime: entry.runtime,
      ...(entry.command ? { command: entry.command } : {}),
      daemonPid: process.pid,
      startedAt: Date.now(),
    });
    this.persist();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.active.delete(pid)) {
        this.persist();
      }
    };
  }

  /** Read persisted entries from disk (ignoring missing or corrupt files). */
  readPersisted(): TrackedWorkerPid[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter((item): item is TrackedWorkerPid => {
        if (!item || typeof item !== 'object') return false;
        const rec = item as Record<string, unknown>;
        return (
          typeof rec['pid'] === 'number' &&
          Number.isInteger(rec['pid']) &&
          typeof rec['taskId'] === 'string' &&
          typeof rec['runtime'] === 'string' &&
          typeof rec['daemonPid'] === 'number' &&
          typeof rec['startedAt'] === 'number'
        );
      });
    } catch {
      return [];
    }
  }

  /**
   * Reap surviving orphaned worker PIDs left behind by a previous crashed daemon process, then
   * clear the persisted registry. Returns the list of reaped PIDs.
   */
  reapOrphans(options: ReapOrphansOptions = {}): number[] {
    const entries = this.readPersisted();
    if (entries.length === 0) return [];
    const isAlive = options.isAlive ?? defaultIsAlive;
    const matchesCommand = options.matchesCommand ?? defaultMatchesCommand;
    const kill = options.kill ?? killTree;
    const reaped: number[] = [];

    for (const entry of entries) {
      if (entry.pid <= 1 || entry.pid === process.pid || entry.pid === process.ppid) continue;
      if (entry.daemonPid === process.pid) continue;
      if (!isAlive(entry.pid)) continue;
      if (!matchesCommand(entry)) continue;
      try {
        kill(entry.pid);
        reaped.push(entry.pid);
      } catch {
        // Best-effort orphan cleanup must never block daemon startup.
      }
    }

    this.clearFile();
    return reaped;
  }

  private persist(): void {
    try {
      if (this.active.size === 0) {
        this.clearFile();
        return;
      }
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify([...this.active.values()])}\n`, { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      // Best-effort tracking must never break worker execution.
    }
  }

  private clearFile(): void {
    try {
      unlinkSync(this.filePath);
    } catch {
      // File already removed or inaccessible.
    }
  }
}
