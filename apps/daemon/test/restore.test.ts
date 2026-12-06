// Ported from ginkolic/devbot@24976df test/restore.test.ts. Its tests of DevBot's own fix-ups
// (workspace paths, session headers, routine markers, groups/, the ledger's effects queue) and of a
// running daemon stay behind; the prepare hook that replaces the fix-ups has its own tests here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { BACKUP_FORMAT, BACKUP_VERSION, MANIFEST_NAME } from '../src/platform/backup-format.ts';
import type { BackupManifest } from '../src/platform/backup-format.ts';
import { backupToFile } from '../src/platform/backup.ts';
import { memberParts, restoreBackup } from '../src/platform/restore.ts';
import { lockState } from '../src/platform/state-lock.ts';
import { UserError } from '../src/shared/errors.ts';
import { LAYOUT, statePaths } from './backup-layout.ts';
import { tempDir } from './helpers.ts';

const BLOCK = 512;

interface Raw {
  name: string;
  type?: string;
  body?: string | Buffer;
  linkname?: string;
  prefix?: string;
  /** Declared size, when it should differ from the body. */
  size?: number;
  mode?: number;
  breakChecksum?: boolean;
  /** Pax records to put before this member. */
  pax?: string;
}

function header(m: Raw, size: number): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, width: number) =>
    block.write(value.toString(8).padStart(width - 1, '0') + '\0', at, 'latin1');
  block.write(m.name, 0, 100, 'utf8');
  octal(m.mode ?? 0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(1_700_000_000, 136, 12);
  block.fill(' ', 148, 156);
  block.write(m.type ?? '0', 156, 'latin1');
  if (m.linkname) block.write(m.linkname, 157, 100, 'utf8');
  block.write('ustar\0' + '00', 257, 'latin1');
  if (m.prefix) block.write(m.prefix, 345, 155, 'utf8');
  octal(block.reduce((sum, byte) => sum + byte, 0) + (m.breakChecksum ? 1 : 0), 148, 7);
  return block;
}

const pad = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

function record(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body);
  }
  return `${length}${body}`;
}

function tarOf(members: Raw[], end: Buffer = Buffer.alloc(BLOCK * 2)): Buffer {
  const parts: Buffer[] = [];
  for (const m of members) {
    if (m.pax !== undefined) {
      const pax = Buffer.from(m.pax);
      parts.push(header({ name: 'PaxHeader', type: 'x' }, pax.length), pax, pad(pax.length));
    }
    const body = Buffer.from(m.body ?? '');
    parts.push(header(m, m.size ?? body.length), body, pad(body.length));
  }
  parts.push(end);
  return Buffer.concat(parts);
}

function manifestMember(over: Record<string, unknown> = {}): Raw {
  return {
    name: MANIFEST_NAME,
    body: JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      created: '2026-10-30T00:00:00.000Z',
      stateDir: '/old/state',
      optional: [],
      excluded: ['secrets'],
      files: 2,
      skipped: { links: 0, sensitive: 0 },
      ...over,
    }),
  };
}

const goodMembers = (): Raw[] => [
  { name: 'config.toml', body: 'restored = true\n' },
  { name: 'bots/', type: '5' },
  { name: 'bots/dev/', type: '5' },
  { name: 'bots/dev/bot.toml', body: 'name = "Restored"\n' },
];

/** A state directory holding one thing of every kind, and a file an escape would reach. */
function fixture(t: Parameters<typeof tempDir>[0]) {
  const base = tempDir(t);
  const stateDir = join(base, 'state');
  const paths = statePaths(stateDir);
  mkdirSync(dirname(paths.auth), { recursive: true });
  writeFileSync(paths.auth, '{"key":"current"}');
  writeFileSync(paths.deviceId, 'current-device\n');
  writeFileSync(paths.config, 'current = true\n');
  mkdirSync(join(paths.bots, 'dev', 'sessions'), { recursive: true });
  writeFileSync(join(paths.bots, 'dev', 'bot.toml'), 'name = "Current"\n');
  mkdirSync(join(paths.workspaces, 'dev'), { recursive: true });
  writeFileSync(join(paths.workspaces, 'dev', 'work.txt'), 'current work');
  mkdirSync(join(paths.worktrees, 'repo', 'branch'), { recursive: true });
  mkdirSync(paths.trash, { recursive: true });
  writeFileSync(join(paths.trash, 'deleted'), 'x');
  const write = (bytes: Buffer, raw = false) => {
    const file = join(base, 'backup.tar.gz');
    writeFileSync(file, raw ? bytes : gzipSync(bytes));
    return file;
  };
  return { base, stateDir, paths, write };
}

function snapshot(dir: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const walk = (at: string, rel: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        seen[`${name}/`] = '';
        walk(path, name);
      } else seen[name] = readFileSync(path, 'latin1');
    }
  };
  walk(dir, '');
  return seen;
}

const HOSTILE: Record<string, Raw[]> = {
  'a parent segment': [...goodMembers(), { name: '../evil', body: 'x' }],
  'a parent segment inside a real directory': [
    ...goodMembers(),
    { name: 'bots/dev/../../../evil', body: 'x' },
  ],
  'a parent segment at the very end': [...goodMembers(), { name: 'bots/dev/../', type: '5' }],
  'a parent segment in a pax path': [
    ...goodMembers(),
    { name: 'ok', body: 'x', pax: record('path', 'bots/../../evil') },
  ],
  'an absolute path': [...goodMembers(), { name: '/tmp/quokka-evil', body: 'x' }],
  'an absolute path in a pax record': [
    ...goodMembers(),
    { name: 'ok', body: 'x', pax: record('path', '/tmp/quokka-evil') },
  ],
  'a drive path': [...goodMembers(), { name: 'C:/quokka-evil', body: 'x' }],
  'a backslash escape': [...goodMembers(), { name: 'bots\\..\\..\\evil', body: 'x' }],
  'a dot segment': [...goodMembers(), { name: 'bots/./dev/x', body: 'x' }],
  'an empty segment': [...goodMembers(), { name: 'bots//dev/x', body: 'x' }],
  'a symlink': [...goodMembers(), { name: 'bots/link', type: '2', linkname: '../..' }],
  'a symlink and a file through it': [
    ...goodMembers(),
    { name: 'bots/link', type: '2', linkname: '../..' },
    { name: 'bots/link/evil', body: 'x' },
  ],
  'a hard link': [...goodMembers(), { name: 'bots/hard', type: '1', linkname: 'config.toml' }],
  'a hard link to an absolute path': [
    ...goodMembers(),
    { name: 'bots/hard', type: '1', linkname: '/etc/passwd' },
  ],
  'a pax linkpath': [
    ...goodMembers(),
    { name: 'bots/x', body: 'x', pax: record('linkpath', '/etc/passwd') },
  ],
  'a pax size': [...goodMembers(), { name: 'bots/x', body: 'x', pax: record('size', '0') }],
  'a device': [...goodMembers(), { name: 'bots/dev/null', type: '3' }],
  'a fifo': [...goodMembers(), { name: 'bots/fifo', type: '6' }],
  'a GNU long name': [...goodMembers(), { name: '././@LongLink', type: 'L', body: '../evil' }],
  'a ustar prefix': [...goodMembers(), { name: 'evil', prefix: '..', body: 'x' }],
  'a file replacing a directory': [...goodMembers(), { name: 'bots/dev', body: 'x' }],
  'a directory replacing a file': [...goodMembers(), { name: 'config.toml/', type: '5' }],
  'a file under a file': [...goodMembers(), { name: 'config.toml/evil', body: 'x' }],
  'a duplicate file': [...goodMembers(), { name: 'config.toml', body: 'second' }],
  'a duplicate directory': [...goodMembers(), { name: 'bots/', type: '5' }],
  'a missing parent': [...goodMembers(), { name: 'bots/ghost/x', body: 'x' }],
  'a secret planted at its real path': [
    ...goodMembers(),
    { name: 'secrets/', type: '5' },
    { name: 'secrets/auth.json', body: '{}' },
  ],
  'a device id': [...goodMembers(), { name: 'device-id', body: 'x' }],
  'an excluded directory': [...goodMembers(), { name: 'pi/', type: '5' }],
  worktrees: [...goodMembers(), { name: 'worktrees/', type: '5' }],
  'a workspace the manifest does not declare': [
    ...goodMembers(),
    { name: 'workspaces/', type: '5' },
  ],
  'an unknown top-level file': [...goodMembers(), { name: 'evil.sh', body: 'x' }],
  'a second manifest': [...goodMembers(), manifestMember()],
  'a directory carrying data': [...goodMembers(), { name: 'bots/x/', type: '5', body: 'x' }],
  'a NUL byte in a pax path': [
    ...goodMembers(),
    { name: 'ok', body: 'x', pax: record('path', 'bots/x\0../../evil') },
  ],
  'a control character': [...goodMembers(), { name: 'bots/a\nb', body: 'x' }],
};

for (const [what, members] of Object.entries(HOSTILE)) {
  test(`restore refuses ${what} and changes nothing`, async (t) => {
    const { base, stateDir, write } = fixture(t);
    const before = snapshot(stateDir);
    const file = write(tarOf([manifestMember(), ...members]));
    // Refused for what it is: the file count at the end would catch an extra member too late.
    await assert.rejects(
      restoreBackup(file, stateDir, LAYOUT),
      (err) => err instanceof UserError && !err.message.includes('文件数'),
    );
    assert.deepEqual(snapshot(stateDir), before);
    assert.deepEqual(
      readdirSync(base).sort(),
      ['backup.tar.gz', 'state'],
      'nothing is left beside the state directory',
    );
    assert.equal(existsSync(join(dirname(base), 'evil')), false);
    await (await lockState(stateDir)).release();
  });
}

test('restore refuses Windows-only names on Windows and leaves them alone elsewhere', () => {
  for (const name of [
    'bots/CON',
    'bots/nul.txt',
    'bots/com1',
    'bots/x.',
    'bots/x ',
    'bots/x::$DATA',
    'bots/a\\b',
    'bots/a:b',
    'C:evil',
  ]) {
    assert.throws(() => memberParts(name, 'win32'), UserError, name);
  }
  assert.deepEqual(memberParts('bots/a:b', 'linux'), ['bots', 'a:b']);
  assert.deepEqual(memberParts('bots/会话.jsonl', 'win32'), ['bots', '会话.jsonl']);
});

test('restore refuses archives that are damaged or not ours', async (t) => {
  const { stateDir, write } = fixture(t);
  const before = snapshot(stateDir);
  const good = tarOf([manifestMember(), ...goodMembers()]);
  const zipped = gzipSync(good);
  const tampered = Buffer.from(zipped);
  tampered[tampered.length - 6]! ^= 0xff;
  const flipped = Buffer.from(good);
  flipped[BLOCK * 2 + 1]! ^= 0xff;
  const cases: Record<string, Buffer> = {
    'not gzip': Buffer.from('hello'),
    'cut gzip': zipped.subarray(0, zipped.length - 20),
    'bad crc': tampered,
    'empty tar': gzipSync(Buffer.alloc(BLOCK * 2)),
    'no end': gzipSync(good.subarray(0, good.length - BLOCK * 2)),
    'cut tar': gzipSync(good.subarray(0, BLOCK * 3 + 10)),
    'junk after end': gzipSync(Buffer.concat([good, Buffer.from('junk')])),
    'changed file header': gzipSync(flipped),
    'bad checksum': gzipSync(tarOf([{ ...manifestMember(), breakChecksum: true }])),
    'no manifest': gzipSync(tarOf(goodMembers())),
    'manifest not first': gzipSync(tarOf([...goodMembers(), manifestMember()])),
    'manifest not JSON': gzipSync(tarOf([{ name: MANIFEST_NAME, body: 'x' }, ...goodMembers()])),
    'manifest null': gzipSync(tarOf([{ name: MANIFEST_NAME, body: 'null' }, ...goodMembers()])),
    'manifest as directory': gzipSync(tarOf([{ name: MANIFEST_NAME, type: '5' }])),
    'manifest without optional': gzipSync(
      tarOf([manifestMember({ optional: 'workspaces' }), ...goodMembers()]),
    ),
    'huge manifest': gzipSync(
      tarOf([{ name: MANIFEST_NAME, body: Buffer.alloc(70_000, 32) }, ...goodMembers()]),
    ),
    'other format': gzipSync(tarOf([manifestMember({ format: 'other' }), ...goodMembers()])),
    'newer version': gzipSync(tarOf([manifestMember({ version: 2 }), ...goodMembers()])),
    'file count': gzipSync(tarOf([manifestMember({ files: 3 }), ...goodMembers()])),
    'no required directory': gzipSync(tarOf([manifestMember({ files: 1 }), goodMembers()[0]!])),
    'size past the end': gzipSync(
      tarOf([manifestMember(), { name: 'config.toml', size: 8 ** 11 - 1 }], Buffer.alloc(0)),
    ),
    'pax with no member': gzipSync(
      Buffer.concat([
        tarOf([manifestMember()], Buffer.alloc(0)),
        header({ name: 'PaxHeader', type: 'x' }, 10),
        Buffer.alloc(BLOCK * 3),
      ]),
    ),
  };
  for (const [what, bytes] of Object.entries(cases)) {
    const file = write(bytes, true);
    await assert.rejects(restoreBackup(file, stateDir, LAYOUT), UserError, what);
    assert.deepEqual(snapshot(stateDir), before, what);
  }
  await assert.rejects(restoreBackup(join(stateDir, 'missing'), stateDir, LAYOUT), UserError);
  await assert.rejects(restoreBackup(stateDir, stateDir, LAYOUT), UserError);
});

test('restore replaces settings and Bots, and keeps what the backup does not hold', async (t) => {
  const { stateDir, paths, write } = fixture(t);
  const file = write(tarOf([manifestMember(), ...goodMembers()]));
  const result = await restoreBackup(file, stateDir, LAYOUT);

  assert.equal(readFileSync(paths.config, 'utf8'), 'restored = true\n');
  assert.equal(readFileSync(join(paths.bots, 'dev', 'bot.toml'), 'utf8'), 'name = "Restored"\n');
  assert.equal(readFileSync(paths.auth, 'utf8'), '{"key":"current"}');
  assert.equal(readFileSync(paths.deviceId, 'utf8'), 'current-device\n');
  assert.equal(readFileSync(join(paths.workspaces, 'dev', 'work.txt'), 'utf8'), 'current work');
  assert.ok(existsSync(join(paths.worktrees, 'repo', 'branch')));
  assert.ok(existsSync(join(paths.trash, 'deleted')));
  assert.equal(existsSync(join(stateDir, MANIFEST_NAME)), false);
  assert.deepEqual(result.carried.sort(), [
    'device-id',
    'secrets',
    'trash',
    'workspaces',
    'worktrees',
  ]);

  // The old directory is kept, without a second copy of the secrets.
  assert.equal(readFileSync(join(result.kept!, 'config.toml'), 'utf8'), 'current = true\n');
  assert.equal(
    readFileSync(join(result.kept!, 'bots', 'dev', 'bot.toml'), 'utf8'),
    'name = "Current"\n',
  );
  assert.equal(existsSync(join(result.kept!, 'secrets')), false);
});

test('a file the backup does not hold is not mixed in from the current settings', async (t) => {
  const { stateDir, paths, write } = fixture(t);
  writeFileSync(paths.providers, 'current = true\n');
  const file = write(tarOf([manifestMember(), ...goodMembers()]));
  const result = await restoreBackup(file, stateDir, LAYOUT);
  assert.equal(existsSync(paths.providers), false);
  assert.equal(readFileSync(join(result.kept!, 'providers.toml'), 'utf8'), 'current = true\n');
});

test('a backup with workspaces replaces them; the old ones are kept', async (t) => {
  const { stateDir, paths, write } = fixture(t);
  const file = write(
    tarOf([
      manifestMember({ optional: ['workspaces'], files: 3 }),
      ...goodMembers(),
      { name: 'workspaces/', type: '5' },
      { name: 'workspaces/dev/', type: '5' },
      { name: 'workspaces/dev/run.sh', body: '#!/bin/sh\n', mode: 0o755 },
    ]),
  );
  const result = await restoreBackup(file, stateDir, LAYOUT);
  assert.equal(existsSync(join(paths.workspaces, 'dev', 'work.txt')), false);
  assert.ok(existsSync(join(paths.workspaces, 'dev', 'run.sh')));
  assert.equal(
    readFileSync(join(result.kept!, 'workspaces', 'dev', 'work.txt'), 'utf8'),
    'current work',
  );
  assert.ok(!result.carried.includes('workspaces'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(paths.workspaces, 'dev', 'run.sh')).mode & 0o777, 0o700);
    assert.equal(statSync(paths.config).mode & 0o777, 0o600);
  }
});

test('restore keeps times and long Chinese names', async (t) => {
  const { stateDir, paths, write } = fixture(t);
  const long = `bots/dev/${'会话'.repeat(30)}.jsonl`;
  const file = write(
    tarOf([
      manifestMember({ files: 3 }),
      ...goodMembers(),
      { name: 'ok', body: 'line\n', pax: record('path', long) },
    ]),
  );
  await restoreBackup(file, stateDir, LAYOUT);
  const restored = join(paths.root, ...long.split('/'));
  assert.equal(readFileSync(restored, 'utf8'), 'line\n');
  assert.equal(statSync(restored).mtimeMs, 1_700_000_000_000);
});

test('restore works with no state directory at all, which is how a new machine starts', async (t) => {
  const { base, write } = fixture(t);
  const stateDir = join(base, 'deep', 'new-state');
  const file = write(tarOf([manifestMember(), ...goodMembers()]));
  const result = await restoreBackup(file, stateDir, LAYOUT);
  assert.equal(result.kept, undefined);
  assert.deepEqual(result.carried, []);
  assert.equal(readFileSync(statePaths(stateDir).config, 'utf8'), 'restored = true\n');
});

test('the prepare hook adapts the checked copy before the swap, and its failure changes nothing', async (t) => {
  const { base, stateDir, paths, write } = fixture(t);
  const file = write(tarOf([manifestMember(), ...goodMembers()]));
  const before = snapshot(stateDir);
  const failing = {
    ...LAYOUT,
    prepare: async () => {
      throw new UserError('prepare failed');
    },
  };
  await assert.rejects(restoreBackup(file, stateDir, failing), /prepare failed/);
  assert.deepEqual(snapshot(stateDir), before);
  assert.deepEqual(readdirSync(base).sort(), ['backup.tar.gz', 'state']);

  const calls: { staged: string; manifest: BackupManifest; root: string }[] = [];
  const adapting = {
    ...LAYOUT,
    prepare: async (staged: string, manifest: BackupManifest, root: string) => {
      calls.push({ staged, manifest, root });
      assert.equal(readFileSync(join(staged, 'config.toml'), 'utf8'), 'restored = true\n');
      writeFileSync(join(staged, 'config.toml'), 'adapted = true\n');
    },
  };
  const result = await restoreBackup(file, stateDir, adapting);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.manifest.stateDir, '/old/state');
  assert.equal(calls[0]!.root, result.root);
  assert.equal(existsSync(calls[0]!.staged), false);
  assert.equal(readFileSync(paths.config, 'utf8'), 'adapted = true\n');
});

test('restore through a linked state directory leaves the link and keeps the real directory beside its target', async (t) => {
  const { base, stateDir, paths, write } = fixture(t);
  const link = join(base, 'link');
  symlinkSync(stateDir, link, 'junction');
  await restoreBackup(write(tarOf([manifestMember(), ...goodMembers()])), link, LAYOUT);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(paths.config, 'utf8'), 'restored = true\n');
  assert.equal(readFileSync(join(link, 'config.toml'), 'utf8'), 'restored = true\n');
  assert.ok(readdirSync(base).some((n) => n.startsWith('state.before-restore-')));
});

test('a failure at any step of the swap puts everything back', async (t) => {
  for (let failAt = 0; ; failAt++) {
    const { base, stateDir, write } = fixture(t);
    const file = write(tarOf([manifestMember(), ...goodMembers()]));
    const before = snapshot(stateDir);
    let calls = 0;
    const failing: typeof rename = async (from, to) => {
      if (calls++ === failAt) throw Object.assign(new Error('injected'), { code: 'EIO' });
      return rename(from, to);
    };
    const failed = await restoreBackup(file, stateDir, LAYOUT, { rename: failing }).then(
      () => false,
      (err: Error) => {
        assert.equal(err.message, 'injected');
        return true;
      },
    );
    if (!failed) {
      assert.equal(failAt, 7, 'two swaps and five carried entries');
      return;
    }
    assert.deepEqual(snapshot(stateDir), before, `failure at rename ${failAt}`);
    assert.deepEqual(readdirSync(base).sort(), ['backup.tar.gz', 'state']);
    await (await lockState(stateDir)).release();
  }
});

test('restore refuses while something holds the state directory, and a daemon cannot start during one', async (t) => {
  const { stateDir, write } = fixture(t);
  const before = snapshot(stateDir);
  const file = write(tarOf([manifestMember(), ...goodMembers()]));
  const held = await lockState(stateDir);
  await assert.rejects(restoreBackup(file, stateDir, LAYOUT), /正在被另一个 Quokka 使用/);
  assert.deepEqual(snapshot(stateDir), before);
  await assert.rejects(lockState(stateDir), UserError);
  await held.release();

  let during: Promise<unknown> | undefined;
  const watching: typeof rename = async (from, to) => {
    during ??= lockState(stateDir).then(
      (lock) => lock.release().then(() => 'taken'),
      () => 'refused',
    );
    await during;
    return rename(from, to);
  };
  await restoreBackup(file, stateDir, LAYOUT, { rename: watching });
  assert.equal(await during, 'refused');
  await (await lockState(stateDir)).release();
});

test('a lock dies with its process, whatever kills it', async (t) => {
  const stateDir = join(tempDir(t), 'state');
  const script = `import { lockState } from ${JSON.stringify(new URL('../src/platform/state-lock.ts', import.meta.url).href)};
await lockState(${JSON.stringify(stateDir)});
console.log('held');
setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise<void>((done, fail) => {
    child.stdout.once('data', () => done());
    child.once('exit', () => fail(new Error('child exited')));
  });
  await assert.rejects(lockState(stateDir), UserError);
  child.removeAllListeners('exit');
  const exited = new Promise((done) => child.once('exit', done));
  child.kill('SIGKILL');
  await exited;
  await (await lockState(stateDir)).release();
  assert.equal(basename(stateDir), 'state');
});

test('a backup written by backup.ts restores byte for byte, including snapshot files', async (t) => {
  const { base, stateDir, paths } = fixture(t);
  writeFileSync(paths.usage, '{"days":{}}\n');
  writeFileSync(paths.ledger, 'LEDGER_BYTES');
  mkdirSync(join(paths.bots, 'dev', '中文'));
  const long = `${'会话'.repeat(30)}.jsonl`;
  writeFileSync(join(paths.bots, 'dev', '中文', long), '{"a":1}\n');
  writeFileSync(join(paths.bots, 'dev', '.env'), 'SECRET');
  const out = join(base, 'real.tar.gz');
  await backupToFile(paths.root, LAYOUT, out);
  const before = snapshot(paths.bots);
  writeFileSync(join(paths.bots, 'dev', 'bot.toml'), 'name = "Changed"\n');
  writeFileSync(paths.ledger, 'CHANGED');
  const result = await restoreBackup(out, stateDir, LAYOUT);
  delete before['dev/.env'];
  assert.deepEqual(snapshot(paths.bots), before);
  assert.equal(readFileSync(paths.usage, 'utf8'), '{"days":{}}\n');
  assert.equal(readFileSync(paths.ledger, 'utf8'), 'LEDGER_BYTES');
  assert.equal(readFileSync(paths.auth, 'utf8'), '{"key":"current"}');
  assert.equal(result.manifest.skipped.sensitive, 1);
});
