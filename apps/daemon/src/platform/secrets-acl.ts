// Windows ignores POSIX modes. Keep the root private before resetting child ACEs.
// Ported from ginkolic/devbot@24976df src/platform/secrets-acl.ts.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '@quokka/strings';

export const SECRETS_WARNING = t('secrets.aclUnverified');

/** icacls /save contains alternating paths and SDDL, in UTF-16, not localized prose. */
export function privateDacls(saved: string, sid: string): boolean {
  const lines = saved
    .replace(/^\uFEFF/, '')
    .trimEnd()
    .split(/\r?\n/);
  // SDDL writes the built-in Administrator account (a local account's RID 500) as the alias LA.
  const owner = /^S-1-5-21-\d+-\d+-\d+-500$/.test(sid) ? `(?:${sid}|LA)` : sid;
  const protectedDacl = new RegExp(`^D:P(?:AI)?(?:\\(A;(?:OICI)?(?:ID)?;FA;;;${owner}\\))+$`);
  const inheritedDacl = new RegExp(`^D:(?:AI)?(?:\\(A;(?:OICI)?ID;FA;;;${owner}\\))+$`);
  return (
    lines.length >= 2 &&
    lines.length % 2 === 0 &&
    lines.every(
      (line, i) => i % 2 === 0 || protectedDacl.test(line) || (i > 1 && inheritedDacl.test(line)),
    )
  );
}

/** Shared by startup, URL printing and restore. Failure warns, but never blocks startup. */
export function restrictSecrets(dir: string, platform = process.platform): string | undefined {
  if (platform !== 'win32') return;
  let temp: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (
      lstatSync(dir).isSymbolicLink() ||
      readdirSync(dir, { recursive: true, withFileTypes: true }).some((entry) =>
        entry.isSymbolicLink(),
      )
    )
      throw new Error('Linked secrets');
    const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const run = (exe: string, args: string[]) => {
      const result = spawnSync(join(system32, exe), args, { windowsHide: true, timeout: 10_000 });
      if (result.error || result.status !== 0) throw new Error('Windows ACL command failed');
      return result.stdout.toString('latin1');
    };
    const sid = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(
      /,"(S-1-\d+(?:-\d+)+)"\s*$/,
    )?.[1];
    if (!sid) throw new Error('No SID');
    const acl = (args: string[]) => run('icacls.exe', args);
    temp = mkdtempSync(join(tmpdir(), 'quokka-acl-'));
    const saved = join(temp, 'acl');
    const check = () => {
      acl([dir, '/save', saved, '/t', '/q', '/l']);
      return privateDacls(readFileSync(saved, 'utf16le'), sid);
    };
    if (check()) return;
    const root = readFileSync(saved, 'utf16le').split(/\r?\n/)[1]!;
    const principals = [
      ...new Set(
        [...root.matchAll(/\([^;]+;([^;]*);[^;]*;[^;]*;[^;]*;([^)]+)\)/g)]
          .filter((match) => !match[1]!.includes('ID'))
          .map((match) => match[2]!),
      ),
    ];
    const others = principals.filter((principal) => principal !== sid);
    // Remove explicit grants first: dropping inherited denies while those remain could open access.
    if (others.length)
      acl([dir, '/remove:g', ...others.map((principal) => `*${principal}`), '/q', '/l']);
    acl([dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/q', '/l']);
    if (principals.length)
      acl([dir, '/remove:d', ...principals.map((principal) => `*${principal}`), '/q', '/l']);
    // Reset children AFTER the parent is private, including ACEs carried in by a rename.
    for (const name of readdirSync(dir)) acl([join(dir, name), '/reset', '/t', '/q', '/l']);
    if (!check()) throw new Error('ACL mismatch');
  } catch {
    console.warn(SECRETS_WARNING);
    return SECRETS_WARNING;
  } finally {
    if (temp) {
      try {
        rmSync(temp, { recursive: true, force: true });
      } catch {
        /* A temporary ACL listing must not block startup either. */
      }
    }
  }
}
