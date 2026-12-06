// Ported from ginkolic/devbot@24976df test/backup.test.ts. Its tests of the Bot workspace skip, the
// backup CLI and the HTTP endpoint stay behind with those parts.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { backupToFile, writeBackup } from '../src/platform/backup.ts';
import { MANIFEST_NAME } from '../src/platform/backup-format.ts';
import { ChangedFileError, sameFile } from '../src/platform/tar.ts';
import { LAYOUT, statePaths } from './backup-layout.ts';
import { tempDir } from './helpers.ts';

async function collect(chunks: AsyncIterable<Buffer>): Promise<Buffer> {
  const all: Buffer[] = [];
  for await (const chunk of chunks) all.push(chunk);
  return Buffer.concat(all);
}

// Read the writer's ustar members and pax paths without invoking a system tar.
function entries(tar: Buffer) {
  const rows: { name: string; type: string; mode: number; data: Buffer }[] = [];
  let pax: string | undefined;
  for (let at = 0; at + 512 <= tar.length;) {
    const head = tar.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    const size = parseInt(head.toString('ascii', 124, 136), 8);
    const type = head.toString('ascii', 156, 157);
    const data = tar.subarray(at + 512, at + 512 + size);
    if (type === 'x') pax = / path=(.*)\n/.exec(data.toString())?.[1];
    else {
      rows.push({
        name: pax ?? head.toString('utf8', 0, 100).replace(/\0.*$/s, ''),
        type,
        mode: parseInt(head.toString('ascii', 100, 108), 8),
        data,
      });
      pax = undefined;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return rows;
}

/** A state directory with one Bot folder, as DevBot's ensureDefaultBot left it. */
function state(t: Parameters<typeof tempDir>[0]) {
  const paths = statePaths(tempDir(t));
  mkdirSync(join(paths.bots, 'dev', 'sessions'), { recursive: true });
  writeFileSync(join(paths.bots, 'dev', 'bot.toml'), 'name = "Dev"\n');
  return paths;
}

test('backup allowlist, manifest, directory order, modes, Chinese and long paths', async (t) => {
  const paths = state(t);
  for (const name of LAYOUT.files) writeFileSync(join(paths.root, name), '# saved');
  const bot = join(paths.bots, 'dev');
  const deep = join(bot, '中文', 'x'.repeat(90), 'y'.repeat(90));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, '说明.txt'), '内容');
  writeFileSync(join(bot, 'run.sh'), '#!/bin/sh\n');
  chmodSync(join(bot, 'run.sh'), 0o744);
  const { manifest, chunks } = await writeBackup(paths.root, LAYOUT);
  const rows = entries(await collect(chunks));
  assert.equal(rows[0]?.name, MANIFEST_NAME);
  assert.equal(rows[0]?.type, '0');
  assert.deepEqual(JSON.parse(rows[0]!.data.toString()), manifest);
  assert.equal(manifest.format, 'quokka-backup');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.stateDir, paths.root);
  assert.ok(Number.isFinite(Date.parse(manifest.created)));
  assert.deepEqual(manifest.optional, []);
  assert.deepEqual(manifest.excluded, [...LAYOUT.excluded, ...LAYOUT.optional].sort());
  assert.equal(manifest.files, rows.filter((r) => r.type === '0').length - 1);
  assert.deepEqual(manifest.skipped, { links: 0, sensitive: 0 });
  assert.equal(rows.find((r) => r.name.endsWith('说明.txt'))?.data.toString(), '内容');
  assert.equal(
    rows.find((r) => r.name === 'bots/dev/run.sh')?.mode,
    0o644 | (lstatSync(join(bot, 'run.sh')).mode & 0o100),
  );
  const names = rows.map((r) => r.name);
  assert.deepEqual(names.slice(1, 1 + LAYOUT.files.length), LAYOUT.files);
  assert.ok(names.indexOf('bots/') < names.indexOf('bots/dev/'));
  for (const row of rows.slice(1)) {
    assert.ok(!row.name.startsWith('/') && !row.name.includes('\\'));
    const name = row.name.replace(/\/$/, '');
    const slash = name.lastIndexOf('/');
    if (slash >= 0) assert.ok(names.indexOf(name.slice(0, slash + 1)) < names.indexOf(row.name));
  }
});

test('excluded trees and sensitive files never enter either backup, links are counted', async (t) => {
  const paths = state(t);
  const put = (rel: string, value: string) => {
    const file = join(paths.root, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, value);
  };
  const sentinels = [
    'secrets/auth.json',
    'secrets/notify.json',
    'secrets/connectors/fake.json',
    'device-id',
    'trash/a',
    'worktrees/a',
    'pi/a',
    'unknown-file',
  ];
  sentinels.forEach((rel, i) => put(rel, `EXCLUDED_SENTINEL_${i}`));
  const sensitive = [
    '.env',
    '.ENV.local',
    '.npmrc',
    '.NETRC',
    '.pypirc',
    '.git-credentials',
    '.ssh/key',
    '.aws/config',
    '.gnupg/key',
    '.kube/config',
    '.docker/config.json',
    '.config/gh/hosts.yml',
    'id_rsa',
    'id_ed25519',
    'id_ecdsa',
    'cert.PEM',
    'private.KEY',
    'secrets/auth.json',
  ];
  sensitive.forEach((rel, i) => put(`bots/dev/nested/${rel}`, `SENSITIVE_SENTINEL_${i}`));
  put('workspaces/dev/.env', 'WORKSPACE_SECRET_SENTINEL');
  put('workspaces/dev/code.txt', 'WORKSPACE_INCLUDED_SENTINEL');
  put('bots/dev/.env.example', 'template');
  const outside = tempDir(t);
  writeFileSync(join(outside, 'secret'), 'LINK_SECRET_SENTINEL');
  symlinkSync(
    outside,
    join(paths.bots, 'dev', 'junction'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  let links = 1;
  try {
    symlinkSync(join(outside, 'secret'), join(paths.bots, 'dev', 'linked-file'), 'file');
    links++;
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
    t.diagnostic('File symlink requires Windows privilege; junction coverage still ran.');
  }
  for (const withWorkspaces of [false, true]) {
    const include = withWorkspaces ? ['workspaces'] : [];
    const { manifest, chunks } = await writeBackup(paths.root, LAYOUT, { include });
    const tar = await collect(chunks);
    assert.ok(!tar.includes(Buffer.from('EXCLUDED_SENTINEL')));
    assert.ok(!tar.includes(Buffer.from('SENSITIVE_SENTINEL')));
    assert.ok(!tar.includes(Buffer.from('WORKSPACE_SECRET_SENTINEL')));
    assert.ok(!tar.includes(Buffer.from('LINK_SECRET_SENTINEL')));
    assert.equal(tar.includes(Buffer.from('WORKSPACE_INCLUDED_SENTINEL')), withWorkspaces);
    assert.equal(manifest.skipped.links, links);
    assert.equal(manifest.skipped.sensitive, sensitive.length + Number(withWorkspaces));
    assert.ok(manifest.excluded.includes('unknown-file'));
    assert.equal(manifest.excluded.includes('workspaces'), !withWorkspaces);
    assert.deepEqual(manifest.optional, include);
    assert.ok(entries(tar).some((r) => r.name === 'bots/dev/.env.example'));
  }
});

test('snapshot files come from their snapshot, and only optional directories can be included', async (t) => {
  const paths = state(t);
  writeFileSync(paths.ledger, 'ON_DISK');
  const seen: string[] = [];
  const layout = {
    ...LAYOUT,
    snapshots: {
      'ledger.sqlite': (path: string) => {
        seen.push(path);
        return Buffer.from('SNAPSHOT');
      },
    },
  };
  const rows = entries(await collect((await writeBackup(paths.root, layout)).chunks));
  assert.deepEqual(seen, [paths.ledger]);
  const ledger = rows.find((r) => r.name === 'ledger.sqlite');
  assert.equal(ledger?.data.toString(), 'SNAPSHOT');
  assert.equal(ledger?.mode, 0o600);
  const none = { ...LAYOUT, snapshots: { 'ledger.sqlite': () => undefined } };
  const without = entries(await collect((await writeBackup(paths.root, none)).chunks));
  assert.ok(!without.some((r) => r.name === 'ledger.sqlite'));
  await assert.rejects(writeBackup(paths.root, LAYOUT, { include: ['bots'] }), /Not an optional/);
  await assert.rejects(writeBackup(join(paths.root, 'missing'), LAYOUT), /状态目录不存在/);
});

test('small files are captured and an appended session streams a clean prefix; shrinking fails', async (t) => {
  const paths = state(t);
  writeFileSync(paths.usage, '{"before":true}');
  const file = join(paths.bots, 'dev', 'sessions', 'large.jsonl');
  const prefix = Buffer.from('{"message":"before"}\n'.repeat(60_000));
  writeFileSync(file, prefix);
  const { chunks } = await writeBackup(paths.root, LAYOUT);
  writeFileSync(paths.usage, '{"after":true}');
  appendFileSync(file, '{"message":"after"}\n');
  const rows = entries(await collect(chunks));
  assert.equal(rows.find((r) => r.name === 'usage.json')?.data.toString(), '{"before":true}');
  assert.deepEqual(rows.find((r) => r.name.endsWith('large.jsonl'))?.data, prefix);
  const shrinking = await writeBackup(paths.root, LAYOUT);
  truncateSync(file, 0);
  await assert.rejects(
    collect(shrinking.chunks),
    (err: unknown) => err instanceof ChangedFileError && /large.jsonl.*变了/.test(err.message),
  );
});

test('file output is gzip, private, refuses overwrite, and cleans up a failed partial', async (t) => {
  const paths = state(t);
  const out = join(tempDir(t), 'backup.tar.gz');
  const manifest = await backupToFile(paths.root, LAYOUT, out);
  const original = readFileSync(out);
  assert.equal(JSON.parse(entries(gunzipSync(original))[0]!.data.toString()).files, manifest.files);
  if (process.platform !== 'win32') assert.equal(lstatSync(out).mode & 0o777, 0o600);
  assert.ok(!existsSync(out + '.partial'));
  await assert.rejects(backupToFile(paths.root, LAYOUT, out), /文件已存在/);
  assert.deepEqual(readFileSync(out), original);
  const huge = join(paths.bots, 'dev', 'huge');
  writeFileSync(huge, '');
  truncateSync(huge, 8 ** 11);
  const failed = join(tempDir(t), 'failed.tar.gz');
  await assert.rejects(backupToFile(paths.root, LAYOUT, failed), /超过 8 GB/);
  rmSync(huge);
  assert.ok(!existsSync(failed) && !existsSync(failed + '.partial'));
});

test('a file swapped after listing is never read through its old name', async (t) => {
  const paths = state(t);
  mkdirSync(join(paths.workspaces, 'dev'), { recursive: true });
  const file = join(paths.workspaces, 'dev', 'code.txt');
  writeFileSync(file, 'plain code');
  const { chunks } = await writeBackup(paths.root, LAYOUT, { include: ['workspaces'] });
  const other = join(paths.root, 'other');
  writeFileSync(other, 'SWAPPED_IN');
  rmSync(file);
  renameSync(other, file);
  await assert.rejects(collect(chunks), ChangedFileError);
});

test('file identity compares the whole 64-bit index, which a plain number would round', () => {
  // An NTFS file index keeps its reuse count in the top 16 bits, so real ones pass 2^53.
  const ino = 2n ** 54n + 4n;
  assert.equal(Number(ino), Number(ino + 1n), 'as numbers the two files look alike');
  assert.equal(sameFile({ dev: 1n, ino }, { dev: 1n, ino: ino + 1n }), false);
  assert.equal(sameFile({ dev: 1n, ino }, { dev: 1n, ino }), true);
});
