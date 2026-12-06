import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { MobileUpdatesSync } from '../src/api/mobile-updates.ts';
import { startDaemon } from '../src/daemon.ts';
import { tarChunks } from '../src/platform/tar.ts';
import { tempDir } from './helpers.ts';

test('mobile-updates serves Expo Updates v1 manifest & assets with auth and path-traversal protection', async (t) => {
  const base = tempDir(t);
  const stateDir = join(base, 'state');
  const updatesDir = join(stateDir, 'mobile-updates');
  mkdirSync(join(updatesDir, '_expo', 'static', 'js', 'android'), { recursive: true });
  mkdirSync(join(updatesDir, 'assets'), { recursive: true });

  const bundleBytes = Buffer.from('console.log("quokka-ota-bundle");');
  const assetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFileSync(join(updatesDir, '_expo', 'static', 'js', 'android', 'entry.hbc'), bundleBytes);
  writeFileSync(join(updatesDir, 'assets', 'iconhash'), assetBytes);
  writeFileSync(
    join(updatesDir, 'metadata.json'),
    JSON.stringify({
      version: 0,
      bundler: 'metro',
      fileMetadata: {
        android: {
          bundle: '_expo/static/js/android/entry.hbc',
          // Simulate Windows backslashes in expo export metadata.json.
          assets: [{ path: 'assets\\iconhash', ext: 'png' }],
        },
      },
    }),
  );
  writeFileSync(
    join(updatesDir, 'runtime.json'),
    JSON.stringify({ runtimeVersion: '0.1.0', createdAt: '2026-11-28T22:00:00.000Z' }),
  );
  writeFileSync(join(stateDir, 'secret.txt'), 'do-not-leak');

  const running = await startDaemon({
    createBrief: false,
    stateDir,
    webRoot: join(base, 'no-web'),
    mobileUpdatesDirs: [updatesDir],
  });
  t.after(() => running.stop());
  const token = readFileSync(running.paths.apiToken, 'utf8').trim();
  const auth = { authorization: `Bearer ${token}` };

  // Unauthenticated requests are rejected.
  const unauth = await fetch(`${running.url}/api/mobile-updates/manifest`, {
    headers: { 'expo-platform': 'android', 'expo-runtime-version': '0.1.0' },
  });
  assert.equal(unauth.status, 401);

  // Missing platform header returns 400.
  const badPlat = await fetch(`${running.url}/api/mobile-updates/manifest`, { headers: auth });
  assert.equal(badPlat.status, 400);

  // Mismatched runtimeVersion returns 204 No Content with protocol headers.
  const mismatch = await fetch(`${running.url}/api/mobile-updates/manifest`, {
    headers: { ...auth, 'expo-platform': 'android', 'expo-runtime-version': '0.2.0' },
  });
  assert.equal(mismatch.status, 204);
  assert.equal(mismatch.headers.get('expo-protocol-version'), '1');
  assert.equal(mismatch.headers.get('expo-sfv-version'), '0');

  // Matching manifest returns valid Expo Updates v1 payload and headers.
  const ok = await fetch(`${running.url}/api/mobile-updates/manifest`, {
    headers: { ...auth, 'expo-platform': 'android', 'expo-runtime-version': '0.1.0' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('expo-protocol-version'), '1');
  assert.equal(ok.headers.get('expo-sfv-version'), '0');
  const manifest = (await ok.json()) as {
    id: string;
    createdAt: string;
    runtimeVersion: string;
    launchAsset: { hash: string; url: string; contentType: string };
    assets: { hash: string; url: string; contentType: string; fileExtension: string }[];
  };
  assert.match(manifest.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(manifest.runtimeVersion, '0.1.0');
  assert.equal(manifest.createdAt, '2026-11-28T22:00:00.000Z');
  assert.equal(
    manifest.launchAsset.hash,
    createHash('sha256').update(bundleBytes).digest('base64url'),
  );
  assert.equal(manifest.assets.length, 1);
  assert.equal(manifest.assets[0]!.fileExtension, '.png');
  assert.equal(manifest.assets[0]!.contentType, 'image/png');
  assert.ok(!manifest.assets[0]!.url.includes('%5C'));

  // Launch bundle and asset URLs serve exact bytes.
  const bundleRes = await fetch(manifest.launchAsset.url, { headers: auth });
  assert.equal(bundleRes.status, 200);
  assert.equal(bundleRes.headers.get('content-type'), 'application/javascript');
  assert.deepEqual(Buffer.from(await bundleRes.arrayBuffer()), bundleBytes);

  const assetRes = await fetch(manifest.assets[0]!.url, { headers: auth });
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await assetRes.arrayBuffer()), assetBytes);

  // Path traversal is blocked.
  const traversal = await fetch(
    `${running.url}/api/mobile-updates/assets?path=${encodeURIComponent('../secret.txt')}`,
    { headers: auth },
  );
  assert.equal(traversal.status, 404);
});

test('MobileUpdatesSync downloads, SHA-256 verifies, extracts rolling release, and rejects tampered archives', async (t) => {
  const base = tempDir(t);
  const bundleBytes = Buffer.from('console.log("synced-from-release");');
  const metadataBytes = Buffer.from(
    JSON.stringify({
      version: 0,
      bundler: 'metro',
      fileMetadata: {
        android: {
          bundle: '_expo/static/js/android/synced.hbc',
          assets: [],
        },
      },
    }),
  );
  const runtimeBytes = Buffer.from(
    JSON.stringify({ runtimeVersion: '0.1.0', createdAt: '2026-11-29T00:00:00.000Z' }),
  );

  const now = new Date();
  const tarParts: Buffer[] = [];
  for await (const chunk of tarChunks([
    { name: 'metadata.json', data: metadataBytes, size: metadataBytes.byteLength, mtime: now },
    { name: 'runtime.json', data: runtimeBytes, size: runtimeBytes.byteLength, mtime: now },
    {
      name: '_expo/static/js/android/synced.hbc',
      data: bundleBytes,
      size: bundleBytes.byteLength,
      mtime: now,
    },
  ])) {
    tarParts.push(chunk);
  }
  const gz = gzipSync(Buffer.concat(tarParts));
  let expectedSha = createHash('sha256').update(gz).digest('hex');

  const releaseServer = createServer((req, res) => {
    if (req.url === '/mobile-ota-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 1,
          runtimeVersion: '0.1.0',
          sha256: expectedSha,
          archive: 'mobile-ota-android.tar.gz',
        }),
      );
      return;
    }
    if (req.url === '/mobile-ota-android.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(gz);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => releaseServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => releaseServer.close(() => r())));
  const releaseBaseUrl = `http://127.0.0.1:${(releaseServer.address() as AddressInfo).port}`;

  const targetDir = join(base, 'mobile-updates');
  const syncer = new MobileUpdatesSync({
    targetDir,
    baseUrl: releaseBaseUrl,
    minIntervalMs: 0,
  });

  // First sync downloads and extracts.
  assert.equal(await syncer.sync(true), true);
  assert.deepEqual(
    readFileSync(join(targetDir, '_expo', 'static', 'js', 'android', 'synced.hbc')),
    bundleBytes,
  );

  // Second sync with identical SHA is a no-op.
  assert.equal(await syncer.sync(true), false);

  // Tampered SHA-256 is rejected and leaves existing bundle intact.
  expectedSha = '0'.repeat(64);
  assert.equal(await syncer.sync(true), false);
  assert.deepEqual(
    readFileSync(join(targetDir, '_expo', 'static', 'js', 'android', 'synced.hbc')),
    bundleBytes,
  );
});

test('MobileUpdatesSync falls back to gh release download for private GitHub repos', async (t) => {
  const base = tempDir(t);
  const bundleBytes = Buffer.from('console.log("private-repo-ota");');
  const metadataBytes = Buffer.from(
    JSON.stringify({
      version: 0,
      bundler: 'metro',
      fileMetadata: {
        android: {
          bundle: '_expo/static/js/android/private.hbc',
          assets: [],
        },
      },
    }),
  );
  const now = new Date();
  const tarParts: Buffer[] = [];
  for await (const chunk of tarChunks([
    { name: 'metadata.json', data: metadataBytes, size: metadataBytes.byteLength, mtime: now },
    {
      name: '_expo/static/js/android/private.hbc',
      data: bundleBytes,
      size: bundleBytes.byteLength,
      mtime: now,
    },
  ])) {
    tarParts.push(chunk);
  }
  const gz = gzipSync(Buffer.concat(tarParts));
  const sha256 = createHash('sha256').update(gz).digest('hex');

  const calls: string[] = [];
  const targetDir = join(base, 'mobile-updates-private');
  const syncer = new MobileUpdatesSync({
    targetDir,
    baseUrl:
      'https://github.com/quokka-test-nonexistent/private-repo/releases/download/mobile-ota-latest',
    minIntervalMs: 0,
    fetchImpl: async () => new Response('Not Found', { status: 404 }),
    ghDownload: async (repo, tag, asset) => {
      calls.push(`${repo}:${tag}:${asset}`);
      if (asset === 'mobile-ota-manifest.json') {
        return Buffer.from(
          JSON.stringify({ version: 1, sha256, archive: 'mobile-ota-android.tar.gz' }),
        );
      }
      if (asset === 'mobile-ota-android.tar.gz') return gz;
      return undefined;
    },
  });

  assert.equal(await syncer.sync(true), true);
  assert.deepEqual(calls, [
    'quokka-test-nonexistent/private-repo:mobile-ota-latest:mobile-ota-manifest.json',
    'quokka-test-nonexistent/private-repo:mobile-ota-latest:mobile-ota-android.tar.gz',
  ]);
  assert.deepEqual(
    readFileSync(join(targetDir, '_expo', 'static', 'js', 'android', 'private.hbc')),
    bundleBytes,
  );
});
