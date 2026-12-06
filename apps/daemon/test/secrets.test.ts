// The ACL tests are ported from ginkolic/devbot@24976df test/windows-support.test.ts. Its tests
// that go through the loopback token, restore or daemon startup come back with those modules.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ENV_TEMPLATES, isEnvFileName } from '../src/platform/env-files.ts';
import { writeSecret } from '../src/platform/secret-file.ts';
import { privateDacls, restrictSecrets, SECRETS_WARNING } from '../src/platform/secrets-acl.ts';
import { tempDir } from './helpers.ts';

const windows = process.platform === 'win32';
const SID = 'S-1-5-21-123-456-789-1001';
const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');

function restoreMocks(t: TestContext) {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function icacls(args: string[]): void {
  const result = childProcess.spawnSync(join(system32, 'icacls.exe'), args, { windowsHide: true });
  assert.equal(result.status, 0, `icacls exit ${result.status}`);
}

function savedAcl(dir: string, output: string): string {
  icacls([dir, '/save', output, '/t', '/q', '/l']);
  return readFileSync(output, 'utf16le');
}

/** On failure, shows what the check saw: the current user's SID and the saved ACL. */
function assertRestricted(dir: string): void {
  if (restrictSecrets(dir) === undefined) return;
  const whoami = childProcess.spawnSync(join(system32, 'whoami.exe'), [
    '/user',
    '/fo',
    'csv',
    '/nh',
  ]);
  const listing = join(dir, '..', 'failed.acl');
  icacls([dir, '/save', listing, '/t', '/q', '/l']);
  assert.fail(`whoami: ${whoami.stdout.toString('latin1').trim()}
${readFileSync(listing, 'utf16le')}`);
}

function ownerSid(): string {
  const result = childProcess.spawnSync(join(system32, 'whoami.exe'), [
    '/user',
    '/fo',
    'csv',
    '/nh',
  ]);
  assert.equal(result.status, 0);
  return result.stdout.toString('latin1').match(/\bS-1-\d+(?:-\d+)+\b/)![0];
}

test('a secret replaces the whole file, creates its directory and leaves no partial file', (t) => {
  const path = join(tempDir(t), 'secrets', 'nested', 'token');
  writeSecret(path, 'first');
  writeSecret(path, 'second');
  assert.equal(readFileSync(path, 'utf8'), 'second');
  assert.equal(existsSync(`${path}.partial`), false);
  if (!windows) {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
  }
});

test('env files hold secrets in any case, but their templates do not', () => {
  for (const name of ['.env', '.ENV', '.env.local', '.env.production', '.Env.Test'])
    assert.equal(isEnvFileName(name), true, name);
  for (const name of [...ENV_TEMPLATES, '.ENV.EXAMPLE', 'env', '.envrc', 'x.env', '.environment'])
    assert.equal(isEnvFileName(name), false, name);
});

test('SDDL verification rejects inherited roots, other principals, denies, empty DACLs and partial output', () => {
  const dacl = `D:PAI(A;OICI;FA;;;${SID})`;
  assert.equal(privateDacls(`secrets\r\n${dacl}\r\n`, SID), true);
  assert.equal(
    privateDacls(`\uFEFFsecrets\r\n${dacl}\r\nsecrets\\file\r\nD:P(A;;FA;;;${SID})\r\n`, SID),
    true,
  );
  for (const bad of [
    dacl.replace('PAI', 'AI'),
    dacl + '(A;;FR;;;WD)',
    dacl.replace(SID, 'SY'),
    dacl.replace('(A;', '(D;'),
    'D:PAI',
    'D:NO_ACCESS_CONTROL',
  ])
    assert.equal(privateDacls(`secrets\r\n${bad}\r\n`, SID), false, bad);
  assert.equal(privateDacls('', SID), false);
  assert.equal(privateDacls(`secrets\n${dacl}\nunpaired`, SID), false);
});

test('SDDL verification accepts the alias LA only for the built-in Administrator account', () => {
  const admin = 'S-1-5-21-123-456-789-500';
  const root = 'D:PAI(A;OICI;FA;;;LA)';
  assert.equal(privateDacls(`secrets\r\n${root}\r\n`, admin), true);
  assert.equal(
    privateDacls(`secrets\r\n${root}\r\nsecrets\\f\r\nD:AI(A;ID;FA;;;LA)\r\n`, admin),
    true,
  );
  assert.equal(privateDacls(`secrets\r\nD:PAI(A;OICI;FA;;;${admin})\r\n`, admin), true);
  assert.equal(privateDacls(`secrets\r\n${root}\r\n`, SID), false);
  assert.equal(privateDacls(`secrets\r\n${root}\r\n`, 'S-1-5-21-123-456-789-1500'), false);
  assert.equal(privateDacls(`secrets\r\n${root}(A;;FR;;;WD)\r\n`, admin), false);
});

test('SDDL verification accepts inherited owner-only children, but requires a protected root', () => {
  const root = `D:PAI(A;OICI;FA;;;${SID})`;
  for (const child of [
    `D:AI(A;ID;FA;;;${SID})`,
    `D:AI(A;OICIID;FA;;;${SID})`,
    `D:PAI(A;ID;FA;;;${SID})`,
    `D:PAI(A;OICI;FA;;;${SID})(A;ID;FA;;;${SID})`,
  ]) {
    assert.equal(
      privateDacls(`secrets\r\n${root}\r\nsecrets\\file\r\n${child}\r\n`, SID),
      true,
      child,
    );
  }
  for (const child of [
    `D:AI(A;;FA;;;${SID})`,
    `D:AI(A;ID;FA;;;SY)`,
    `D:AI(A;ID;FA;;;${SID})(A;ID;FR;;;WD)`,
    `D:PAI(A;;FA;;;${SID})(A;;FR;;;WD)`,
    `D:AI(D;ID;FA;;;${SID})`,
    'D:AI',
  ]) {
    assert.equal(
      privateDacls(`secrets\r\n${root}\r\nsecrets\\file\r\n${child}\r\n`, SID),
      false,
      child,
    );
  }
  assert.equal(privateDacls(`secrets\r\nD:AI(A;OICIID;FA;;;${SID})\r\n`, SID), false);
});

for (const failure of ['command', 'sid', 'verification']) {
  test(`ACL ${failure} failure is a warning, using only exit codes and ASCII SIDs`, (t) => {
    const dir = tempDir(t);
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (message: string) => warnings.push(message));
    t.mock.method(
      childProcess,
      'spawnSync',
      (file: string, args: string[], options: { windowsHide?: boolean }) => {
        assert.ok(file.startsWith(system32));
        assert.equal(options.windowsHide, true);
        if (file.endsWith('whoami.exe'))
          return {
            status: 0,
            stdout: Buffer.from(failure === 'sid' ? 'invalid' : `"\xff\xfe","${SID}"`, 'latin1'),
          };
        if (failure === 'command')
          return { status: 5, stdout: Buffer.from('unparsed localized output') };
        if (args.includes('/save'))
          writeFileSync(
            args[args.indexOf('/save') + 1]!,
            `secrets\r\nD:AI(A;;FA;;;${SID})\r\n`,
            'utf16le',
          );
        return { status: 0, stdout: Buffer.from('unparsed localized output') };
      },
    );
    restoreMocks(t);
    assert.equal(restrictSecrets(join(dir, 'secrets'), 'win32'), SECRETS_WARNING);
    assert.deepEqual(warnings, [SECRETS_WARNING]);
  });
}

test('ACL repair removes explicit grants before inheritance, and never resets the root', (t) => {
  const dir = join(tempDir(t), 'secrets');
  mkdirSync(dir);
  const file = join(dir, 'token');
  writeFileSync(file, 'secret');
  const commands: string[][] = [];
  const before = `D:AI(D;OICIID;FA;;;WD)(A;OICI;FR;;;WD)(A;OICIID;FA;;;${SID})`;
  let saves = 0;
  t.mock.method(childProcess, 'spawnSync', (exe: string, args: string[]) => {
    if (exe.endsWith('whoami.exe')) return { status: 0, stdout: Buffer.from(`"user","${SID}"`) };
    commands.push(args);
    if (args.includes('/save')) {
      const dacl = saves++ === 0 ? before : `D:PAI(A;OICI;FA;;;${SID})`;
      writeFileSync(args[args.indexOf('/save') + 1]!, `secrets\r\n${dacl}\r\n`, 'utf16le');
    }
    return { status: 0, stdout: Buffer.alloc(0) };
  });
  restoreMocks(t);
  assert.equal(restrictSecrets(dir, 'win32'), undefined);
  assert.equal(saves, 2);
  assert.deepEqual(commands.slice(1, -1), [
    [dir, '/remove:g', '*WD', '/q', '/l'],
    [dir, '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`, '/q', '/l'],
    [dir, '/remove:d', '*WD', '/q', '/l'],
    [file, '/reset', '/t', '/q', '/l'],
  ]);
});

test('ACL handling is a complete no-op off Windows', (t) => {
  const dir = join(tempDir(t), 'not-created');
  t.mock.method(childProcess, 'spawnSync', () => {
    throw new Error('must not run');
  });
  restoreMocks(t);
  assert.equal(restrictSecrets(dir, 'darwin'), undefined);
  assert.equal(restrictSecrets(dir, 'linux'), undefined);
  assert.equal(existsSync(dir), false);
});

test(
  'real Windows ACLs cover empty directories, explicit ACEs, nested and renamed-in credentials',
  { skip: !windows },
  (t) => {
    const base = tempDir(t);
    const dir = join(base, 'secrets');
    assertRestricted(dir);
    const sid = ownerSid();
    assert.equal(privateDacls(savedAcl(dir, join(base, 'empty.acl')), sid), true);
    const incoming = join(base, 'incoming');
    mkdirSync(join(incoming, 'nested'), { recursive: true });
    writeFileSync(join(incoming, 'nested', '中文令牌'), 'secret');
    icacls([incoming, '/grant', '*S-1-1-0:(OI)(CI)R', '/t', '/q']);
    renameSync(incoming, join(dir, 'carried'));
    writeSecret(join(dir, 'auth.json'), '{}');
    writeSecret(join(dir, 'token'), 'a'.repeat(43));
    icacls([dir, '/grant', '*S-1-1-0:(OI)(CI)R', '/t', '/q']);
    assertRestricted(dir);
    const saved = savedAcl(dir, join(base, 'checked.acl'));
    assert.equal(privateDacls(saved, sid), true, saved);
    assert.ok(saved.includes('中文令牌'));
    assert.equal(readFileSync(join(dir, 'auth.json'), 'utf8'), '{}');
    assert.equal(readFileSync(join(dir, 'carried', 'nested', '中文令牌'), 'utf8'), 'secret');
  },
);

test(
  'real Windows ACLs are unchanged on later starts, including newly inherited files',
  { skip: !windows },
  (t) => {
    const base = tempDir(t);
    icacls([base, '/grant', '*S-1-1-0:(OI)(CI)R', '/q']);
    const dir = join(base, 'secrets');
    assertRestricted(dir);
    const original = childProcess.spawnSync;
    const commands: string[][] = [];
    t.mock.method(childProcess, 'spawnSync', (file: string, args: string[], options: object) => {
      if (file.endsWith('icacls.exe')) commands.push(args);
      return original(file, args, options);
    });
    restoreMocks(t);
    for (const newFile of [false, true]) {
      if (newFile) writeFileSync(join(dir, 'new-token'), 'secret');
      const before = savedAcl(dir, join(base, 'before.acl'));
      assert.equal(privateDacls(before, ownerSid()), true, before);
      commands.length = 0;
      assertRestricted(dir);
      assert.equal(commands.length, 1, 'already-private ACLs are only saved, never rewritten');
      assert.ok(commands[0]!.includes('/save'));
      assert.equal(savedAcl(dir, join(base, 'after.acl')), before);
    }
  },
);

test(
  'linked secrets warn rather than changing ACLs outside the secrets tree',
  { skip: !windows },
  (t) => {
    const base = tempDir(t);
    const outside = join(base, 'outside');
    const dir = join(base, 'secrets');
    mkdirSync(outside);
    mkdirSync(dir);
    symlinkSync(outside, join(dir, 'link'), 'junction');
    const before = savedAcl(outside, join(base, 'before.acl'));
    t.mock.method(console, 'warn', () => {});
    assert.equal(restrictSecrets(dir), SECRETS_WARNING);
    assert.equal(savedAcl(outside, join(base, 'after.acl')), before);
  },
);
