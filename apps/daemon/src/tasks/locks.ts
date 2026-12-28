// Concurrency primitives for TaskRunner and git worktrees (ARCHITECTURE 2):
// - `withRepoLock`: per-repository FIFO mutex serializing git worktree mutations so parallel tasks,
//   copy workers, and cleanup never race on `.git/index.lock` or `.git/worktrees`.
// - `DirectoryLeasePool`: atomic exclusive leases for in-place writable folders (with ancestor /
//   descendant overlap detection and AbortSignal cancellation while waiting).
// - `TaskConcurrencyLimiter`: bounded FIFO slot limiter preventing runaway worker fan-out.
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export const DEFAULT_MAX_CONCURRENT_TASKS = 6;

export function canonicalPath(rawPath: string): string {
  const abs = resolve(rawPath);
  let target = abs;
  try {
    target = realpathSync(abs);
  } catch {
    target = abs;
  }
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** True when two canonical paths are identical or one is an ancestor of the other. */
export function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function makeAbortError(): Error {
  const err = new Error('Operation aborted while waiting for lock');
  err.name = 'AbortError';
  return err;
}

const repoLocks = new Map<string, Promise<void>>();

/**
 * Serialize async git worktree operations (`add`, `remove`, `prune`) that mutate the same git
 * repository's shared `.git/worktrees` metadata.
 */
export async function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key = canonicalPath(repoPath);
  const previous = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const chained = previous.then(() => current);
  repoLocks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (repoLocks.get(key) === chained) {
      repoLocks.delete(key);
    }
  }
}

interface LeaseWaiter {
  paths: readonly string[];
  grant: () => void;
  reject: (err: Error) => void;
}

/**
 * Atomic exclusive lease pool for writable in-place directories.
 * Acquiring multiple directories succeeds only when none overlap any active lease, preventing
 * deadlocks and concurrent `.quokka/` or file trampling on shared local folders.
 */
export class DirectoryLeasePool {
  private readonly held = new Set<string>();
  private readonly waiters: LeaseWaiter[] = [];

  private hasConflict(paths: readonly string[]): boolean {
    for (const candidate of paths) {
      for (const active of this.held) {
        if (pathsOverlap(candidate, active)) return true;
      }
    }
    return false;
  }

  private drain(): void {
    let idx = 0;
    while (idx < this.waiters.length) {
      const waiter = this.waiters[idx]!;
      if (!this.hasConflict(waiter.paths)) {
        this.waiters.splice(idx, 1);
        for (const p of waiter.paths) this.held.add(p);
        waiter.grant();
      } else {
        idx += 1;
      }
    }
  }

  async acquire(
    rawPaths: readonly string[],
    options: { signal?: AbortSignal; onWait?: () => void } = {},
  ): Promise<() => void> {
    const normalized = [...new Set(rawPaths.filter(Boolean).map(canonicalPath))].sort();
    if (normalized.length === 0) return () => {};
    if (options.signal?.aborted) throw makeAbortError();

    if (!this.hasConflict(normalized)) {
      for (const p of normalized) this.held.add(p);
    } else {
      options.onWait?.();
      await new Promise<void>((resolveWait, rejectWait) => {
        const waiter: LeaseWaiter = {
          paths: normalized,
          grant: () => {
            options.signal?.removeEventListener('abort', onAbort);
            resolveWait();
          },
          reject: (err) => {
            options.signal?.removeEventListener('abort', onAbort);
            rejectWait(err);
          },
        };
        const onAbort = () => {
          const pos = this.waiters.indexOf(waiter);
          if (pos >= 0) this.waiters.splice(pos, 1);
          rejectWait(makeAbortError());
        };
        if (options.signal?.aborted) {
          rejectWait(makeAbortError());
          return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(waiter);
      });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const p of normalized) this.held.delete(p);
      this.drain();
    };
  }

  get heldCount(): number {
    return this.held.size;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }
}

interface SlotWaiter {
  grant: () => void;
  reject: (err: Error) => void;
}

/**
 * Bounded FIFO concurrency limiter for active task executions.
 * Supports AbortSignal cancellation while a task waits for an execution slot.
 */
export class TaskConcurrencyLimiter {
  private readonly limit: number;
  private active = 0;
  private readonly waiters: SlotWaiter[] = [];

  constructor(limit = DEFAULT_MAX_CONCURRENT_TASKS) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  async acquire(options: { signal?: AbortSignal; onWait?: () => void } = {}): Promise<() => void> {
    if (options.signal?.aborted) throw makeAbortError();

    if (this.active < this.limit) {
      this.active += 1;
    } else {
      options.onWait?.();
      await new Promise<void>((resolveWait, rejectWait) => {
        const waiter: SlotWaiter = {
          grant: () => {
            options.signal?.removeEventListener('abort', onAbort);
            resolveWait();
          },
          reject: (err) => {
            options.signal?.removeEventListener('abort', onAbort);
            rejectWait(err);
          },
        };
        const onAbort = () => {
          const pos = this.waiters.indexOf(waiter);
          if (pos >= 0) this.waiters.splice(pos, 1);
          rejectWait(makeAbortError());
        };
        if (options.signal?.aborted) {
          rejectWait(makeAbortError());
          return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(waiter);
      });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.grant();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }
}
