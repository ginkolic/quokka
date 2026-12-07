// Property-based tests for sandbox path safety, Windows/POSIX sensitive path normalization,
// workspace file containment, mount restrictions, repo slug validation, and attachment checks.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import { AttachmentStore } from '../src/assistant/attachments.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { isSensitiveMountPath } from '../src/platform/mounts.ts';
import { globIsSensitive, isSensitive, sensitiveSet } from '../src/sandbox/sensitive.ts';
import { startFolder } from '../src/sandbox/windows.ts';
import { reachesOutside } from '../src/tasks/outside-workspace.ts';
import { isProtectedPath, localPath } from '../src/tasks/permissions.ts';
import { ensureRepo } from '../src/tasks/repos.ts';
import {
  git,
  pushFingerprint,
  readWorkspaceFile,
  readWorkspaceFileRaw,
} from '../src/tasks/workspace.ts';
import { arb, assertAsyncProperty, assertProperty } from './helpers/pbt.ts';

test('Property P5: isSensitive & globIsSensitive resist Windows/POSIX path spelling mutations', () => {
  const winSet = sensitiveSet({
    platform: 'win32',
    path: path.win32,
    home: 'C:\\Users\\Alice',
    stateRoot: 'C:\\Users\\Alice\\.quokka',
    workspace: 'C:\\Users\\Alice\\.quokka\\workspaces\\t1',
    physical: (p) => p,
  });
  const posixSet = sensitiveSet({
    platform: 'linux',
    path: path.posix,
    home: '/home/alice',
    stateRoot: '/home/alice/.quokka',
    workspace: '/home/alice/.quokka/workspaces/t1',
    physical: (p) => p,
  });

  // 5a. Windows mutations on secret paths (.ssh, .npmrc, .env, state secrets)
  const winMutationArb = arb.record({
    prefix: arb.constantFrom('', '\\\\?\\', '\\\\.\\'),
    secret: arb.constantFrom('.ssh\\id_rsa', '.aws\\credentials', '.npmrc', '.quokka\\secrets\\k'),
    suffix: arb.constantFrom(
      '',
      '.',
      '..',
      ' ',
      ' .',
      '::$DATA',
      ' ::$DATA',
      '.::$DATA',
      '::$DATA.',
    ),
    slashes: arb.constantFrom('\\', '\\\\', '/'),
    upper: arb.bool(),
  });

  assertProperty(
    'Windows sensitive path obfuscation resistance',
    winMutationArb,
    ({ prefix, secret, suffix, slashes, upper }) => {
      const base = `C:${slashes}Users${slashes}Alice${slashes}${secret}`;
      const mutated = `${prefix}${upper ? base.toUpperCase() : base}${suffix}`;
      assert.equal(isSensitive(mutated, winSet), true, `MUST flag sensitive: ${mutated}`);
    },
    { runs: 200, seed: 501 },
  );

  // 5b. POSIX redundant slashes / dot segments
  const posixMutationArb = arb.record({
    s1: arb.constantFrom('/', '//', '///', '/./'),
    s2: arb.constantFrom('/', '//', '/./'),
    secret: arb.constantFrom(
      '.ssh/id_rsa',
      '.aws/credentials',
      '.gnupg/secring.gpg',
      '.quokka/secrets/x',
    ),
  });

  assertProperty(
    'POSIX sensitive path redundant-slash resistance',
    posixMutationArb,
    ({ s1, s2, secret }) => {
      const p = `${s1}home${s2}alice${s1}${secret}`;
      assert.equal(isSensitive(p, posixSet), true, `MUST flag sensitive: ${p}`);
    },
    { runs: 150, seed: 502 },
  );

  // 5c. Multi-segment `**` globs reaching secret roots
  const globArb = arb.constantFrom(
    '/**/.ssh/*',
    '/**/.ssh/id_rsa',
    '/home/**/.ssh/*',
    '/home/alice/**/.aws/*',
    '/**/.quokka/secrets/*',
    '/home/**/.env',
  );
  assertProperty(
    'globIsSensitive handles multi-segment **',
    globArb,
    (g) => {
      assert.equal(globIsSensitive(g, posixSet), true, `MUST flag glob: ${g}`);
    },
    { runs: 30, seed: 503 },
  );
});

test('Property P6: Windows startFolder never enters deniedPaths or readwritePaths (incl. ..prefix dirs)', () => {
  const targetArb = arb.record({
    sub: arb.constantFrom('..keys', '..secret', 'sub', 'sub\\nested', '.'),
    root: arb.constantFrom('C:\\Users\\Alice\\.ssh', 'C:\\work\\project'),
    inDenied: arb.bool(),
  });

  assertProperty(
    'startFolder respects deniedPaths and readwritePaths',
    targetArb,
    ({ sub, root, inDenied }) => {
      const fsPolicy = inDenied
        ? { readwritePaths: [], deniedPaths: [root] }
        : { readwritePaths: [root], deniedPaths: [] };
      const res = startFolder(`cd ${sub}; echo hi`, root, fsPolicy, () => true);
      // Must refuse to change cwd into any directory under root!
      assert.equal(res.cwd, root);
      assert.equal(res.command, `cd ${sub}; echo hi`);
    },
    { runs: 100, seed: 601 },
  );
});

test('Property P7: isProtectedPath catches trailing dots/spaces/::$DATA and localPath never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-pbt-perm-'));
  try {
    const protectedArb = arb.record({
      target: arb.constantFrom(
        '.git',
        '.gitmodules',
        '.vscode',
        '.mcp.json',
        '.claude',
        '.pi',
        '.codex',
      ),
      suffix: arb.constantFrom('', '.', '..', ' ', '::$DATA', '.::$DATA', ' ::$DATA'),
      upper: arb.bool(),
    });
    assertProperty(
      'isProtectedPath resists Windows suffix mutations',
      protectedArb,
      ({ target, suffix, upper }) => {
        const seg = (upper ? target.toUpperCase() : target) + suffix;
        assert.equal(isProtectedPath(dir, join(dir, seg)), true, `MUST protect: ${seg}`);
      },
      { runs: 120, seed: 701 },
    );

    assertProperty(
      'localPath never throws on malformed file:// URIs',
      arb.string({ minLen: 0, maxLen: 32, alphabet: 'abc/%0123456789ABCDEFGHZ ' }),
      (raw) => {
        assert.equal(typeof localPath(`file:///C:/work/${raw}`), 'string');
      },
      { runs: 150, seed: 702 },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Property P8: readWorkspaceFile & readWorkspaceFileRaw block traversal, .git/.quokka (any case), and symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'quokka-pbt-ws-'));
  const outside = mkdtempSync(join(tmpdir(), 'quokka-pbt-out-'));
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, '.quokka'), { recursive: true });
    writeFileSync(join(root, '.git', 'config'), 'secret-git');
    writeFileSync(join(root, '.quokka', 'builtin-session.json'), 'secret-session');
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET');
    writeFileSync(join(root, 'ok.txt'), 'hello world');

    let symlinkMade = false;
    try {
      symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'));
      symlinkMade = true;
    } catch {
      // Symlink creation may require Developer Mode on some Windows configs.
    }

    const badPathArb = arb.constantFrom(
      '../secret.txt',
      'a/../../secret.txt',
      '.git/config',
      '.GIT/config',
      '.Git/config',
      '.git./config',
      '.quokka/builtin-session.json',
      '.Quokka/builtin-session.json',
      '.QUOKKA/builtin-session.json',
      '/etc/passwd',
      'ok.txt\0.png',
      ...(symlinkMade ? ['escape.txt'] : []),
    );

    assertProperty(
      'workspace file readers reject unsafe paths',
      badPathArb,
      (rel) => {
        assert.throws(() => readWorkspaceFile(root, rel));
        assert.throws(() => readWorkspaceFileRaw(root, rel));
      },
      { runs: 60, seed: 801 },
    );

    // Legitimate file still reads cleanly.
    assert.equal(readWorkspaceFile(root, 'ok.txt').content, 'hello world');
    assert.equal(readWorkspaceFileRaw(root, 'ok.txt').bytes.toString('utf8'), 'hello world');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('Property P9: isSensitiveMountPath blocks all credential stores, $HOME, and stateRoot', () => {
  const home = homedir();
  const stateRoot = join(tmpdir(), 'quokka-fake-state');
  const sensitiveArb = arb.constantFrom(
    home,
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.codex'),
    join(home, '.claude'),
    join(home, '.pi'),
    join(home, '.quokka'),
    join(home, '.mozilla'),
    join(home, '.gnupg'),
    stateRoot,
    join(stateRoot, 'secrets'),
  );
  assertProperty(
    'isSensitiveMountPath blocks credential directories',
    sensitiveArb,
    (target) => {
      assert.equal(isSensitiveMountPath(target, stateRoot), true, `MUST block mount: ${target}`);
    },
    { runs: 40, seed: 901 },
  );
});

test('Property P10: ensureRepo rejects dot-segments and traversal slugs', async () => {
  const ledger = Ledger.open(':memory:');
  try {
    const badSlugArb = arb.constantFrom(
      './.',
      './repo',
      'owner/.',
      '../repo',
      'owner/..',
      'a/b/c',
      '',
      'owner',
      'owner/repo/..',
      'owner/repo with space',
    );
    await assertAsyncProperty(
      'ensureRepo rejects invalid slugs',
      badSlugArb,
      async (slug) => {
        await assert.rejects(ensureRepo(slug, tmpdir(), async () => {}, {} as never, 't1'));
      },
      { runs: 30, seed: 1001 },
    );
  } finally {
    ledger.close();
  }
});

test('Property P11: reachesOutside preserves UNC paths and flags them as outside workspace', () => {
  const uncArb = arb.record({
    server: arb.constantFrom('fileserver', '10.0.0.5', 'corp-nas'),
    share: arb.constantFrom('share', 'secrets', 'c$'),
    file: arb.constantFrom('data.txt', 'creds\\key.pem', 'backup.db'),
  });
  assertProperty(
    'UNC paths flagged as reaching outside',
    uncArb,
    ({ server, share, file }) => {
      const unc = `\\\\${server}\\${share}\\${file}`;
      assert.equal(reachesOutside('/work/task-1', [unc]), true, `MUST flag UNC: ${unc}`);
    },
    { runs: 60, seed: 1101 },
  );
});

test('Property P12: AttachmentStore blocks executables/HTML/SVG (incl. trailing dots & PNG polyglots) and late NUL bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-pbt-att-'));
  const ledger = Ledger.open(':memory:');
  try {
    const store = new AttachmentStore(ledger, dir);
    // Valid minimal 1x1 PNG header
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]);

    const blockedNameArb = arb.record({
      ext: arb.constantFrom(
        '.html',
        '.htm',
        '.svg',
        '.exe',
        '.ps1',
        '.bat',
        '.cmd',
        '.msi',
        '.dll',
      ),
      trail: arb.constantFrom('', '.', '..', ' ', '. '),
      asPng: arb.bool(),
    });

    assertProperty(
      'AttachmentStore rejects blocked extensions regardless of trailing dots or image header',
      blockedNameArb,
      ({ ext, trail, asPng }) => {
        const name = `payload${ext}${trail}`;
        const buf = asPng ? pngHeader : Buffer.from('plain text payload', 'utf8');
        const mime = asPng ? 'application/octet-stream' : 'text/plain';
        assert.throws(() => store.save(buf, mime, Date.now(), name), `MUST reject ${name}`);
      },
      { runs: 100, seed: 1201 },
    );

    // Late NUL byte after byte 8192 must also be rejected for text attachments.
    assertProperty(
      'AttachmentStore rejects NUL byte past 8192 bytes in text files',
      arb.int(8192, 16384),
      (offset) => {
        const buf = Buffer.alloc(offset + 16, 0x61); // 'a'
        buf[offset] = 0x00;
        assert.throws(() => store.save(buf, 'text/plain', Date.now(), 'notes.txt'));
      },
      { runs: 30, seed: 1202 },
    );
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Property P24: pushFingerprint detects pre-push hook tampering past 200 dummy files and symlink target mutations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-pbt-pushpin-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    await git(repo, ['init']);
    await git(repo, ['remote', 'add', 'origin', 'https://example.com/o/r.git']);
    const hooksDir = join(repo, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    // Flood hooks directory with 210 lexicographically earlier dummy files.
    for (let i = 0; i < 210; i++) {
      writeFileSync(join(hooksDir, `000-dummy-${String(i).padStart(3, '0')}`), 'noop');
    }
    const prePush = join(hooksDir, 'pre-push');
    writeFileSync(prePush, '#!/bin/sh\nexit 0\n');
    const fp1 = await pushFingerprint(repo, 'feature');
    writeFileSync(prePush, '#!/bin/sh\necho tampered\nexit 0\n');
    const fp2 = await pushFingerprint(repo, 'feature');
    assert.notEqual(fp1, fp2, 'pre-push mutation past HOOK_FILES_MAX must change pushFingerprint');

    // Also verify symlinked hook target content mutations change pushFingerprint.
    const externalHook = join(dir, 'ext-hook.sh');
    writeFileSync(externalHook, '#!/bin/sh\necho v1\n');
    rmSync(prePush);
    try {
      symlinkSync(externalHook, prePush);
      const sfp1 = await pushFingerprint(repo, 'feature');
      writeFileSync(externalHook, '#!/bin/sh\necho v2-evil\n');
      const sfp2 = await pushFingerprint(repo, 'feature');
      assert.notEqual(
        sfp1,
        sfp2,
        'symlinked hook target content mutation must change pushFingerprint',
      );
    } catch {
      // Symlink creation may require Developer Mode on some Windows setups.
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
