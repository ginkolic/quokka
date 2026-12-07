// Test helpers. tempDir is ported from ginkolic/devbot@24976df test/helpers.ts.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export function tempDir(t: { after(fn: () => void | Promise<void>): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-test-'));
  t.after(() => rmTemp(dir));
  return dir;
}

/**
 * Temp dir under `$HOME` for local mount fixtures: on macOS `os.tmpdir()` resolves to
 * `/private/var/folders/...`, which `mounts.ts` intentionally rejects as a sensitive host path.
 */
export function mountTempDir(t: { after(fn: () => void | Promise<void>): void }): string {
  const parent = join(homedir(), 'quokka-test', 'mounts');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'mount-'));
  t.after(() => rmTemp(dir));
  return dir;
}

/** Directories Windows would not remove yet, removed again when the test process exits. */
const leftovers = new Set<string>();
process.on('exit', () => {
  for (const dir of leftovers) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Still held by another process; the system temp directory is cleaned eventually.
    }
  }
});

/**
 * Windows refuses to remove a file that is still open, such as one a just-exited process held.
 * Those wait until the test process exits.
 */
const rmTemp = (dir: string) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? ''))
      throw err;
    leftovers.add(dir);
  }
};
