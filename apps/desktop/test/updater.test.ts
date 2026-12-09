// Unit tests for desktop rolling/stable release manifest checks, SHA-256 verified installer
// downloads, Windows NSIS launcher flags, and CI release manifest generation.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_DOWNLOAD_PREFIX,
  checkLatestRelease,
  downloadDesktopUpdate,
  findValidMacAppBundle,
  isMacAppBundleUpdatable,
  launchMacAppUpdater,
  launchWindowsNsisInstaller,
  MAC_APP_UPDATER_SCRIPT,
  parseGitHubReleaseDownloadUrl,
  readDesktopBuildInfo,
  resolveMacAppBundlePath,
  stageMacAppUpdate,
  WINDOWS_NSIS_UPDATE_ARGS,
  type DesktopUpdateArtifact,
  type DesktopUpdateProgress,
} from '../src/updater.ts';

const manifestScript = join(
  dirname(dirname(fileURLToPath(import.meta.url))),
  'scripts',
  'build-release-manifest.mjs',
);

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

test('readDesktopBuildInfo parses version, commit, and builtAt with safe fallbacks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-build-info-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readDesktopBuildInfo(dir, '0.1.0'), { version: '0.1.0' });

  writeFileSync(
    join(dir, 'build-info.json'),
    JSON.stringify({
      version: '0.1.0',
      commit: 'ABCDEF1234567890',
      builtAt: '2026-12-01T10:00:00.000Z',
    }),
  );
  assert.deepEqual(readDesktopBuildInfo(dir, '0.0.0'), {
    version: '0.1.0',
    commit: 'abcdef1234567890',
    builtAt: '2026-12-01T10:00:00.000Z',
  });
});

test('checkLatestRelease detects rolling commit updates, gates canInstall, and avoids downgrades', async () => {
  const installerSha = sha256Hex('fake-nsis-installer');
  const manifest = {
    schemaVersion: 1,
    channel: 'rolling',
    tag: 'desktop-latest',
    version: '0.1.0',
    commit: 'bbbbbbb111111111111111111111111111111111',
    builtAt: '2026-12-01T12:00:00.000Z',
    releaseUrl: 'https://github.com/ginkolic/quokka/releases/tag/desktop-latest',
    artifacts: {
      'win32-x64': {
        kind: 'nsis',
        filename: 'quokka-desktop-win-x64-setup.exe',
        url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-win-x64-setup.exe`,
        sha256: installerSha,
        size: 19,
        version: '0.1.0',
        commit: 'bbbbbbb111111111111111111111111111111111',
        builtAt: '2026-12-01T12:00:00.000Z',
      },
    },
  };

  const mockFetch = async (url: string) => {
    if (url.includes('/desktop-latest/desktop-manifest.json')) {
      return { ok: true, status: 200, json: async () => manifest };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  // Newer rolling commit on packaged Windows NSIS -> available + canInstall=true.
  const winUpdate = await checkLatestRelease('0.1.0', {
    currentCommit: 'aaaaaaa111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T10:00:00.000Z',
    platform: 'win32',
    arch: 'x64',
    isPackaged: true,
    isPortable: false,
    fetch: mockFetch,
  });
  assert.equal(winUpdate.status, 'available');
  assert.equal(winUpdate.canInstall, true);
  assert.equal(winUpdate.latestCommit, manifest.commit);
  assert.equal(winUpdate.artifact?.filename, 'quokka-desktop-win-x64-setup.exe');

  // Same commit -> up-to-date.
  const sameCommit = await checkLatestRelease('0.1.0', {
    currentCommit: manifest.commit,
    currentBuiltAt: '2026-12-01T12:00:00.000Z',
    platform: 'win32',
    arch: 'x64',
    isPackaged: true,
    isPortable: false,
    fetch: mockFetch,
  });
  assert.equal(sameCommit.status, 'up-to-date');

  // Local build newer than rolling build -> do not offer downgrade.
  const newerLocal = await checkLatestRelease('0.1.0', {
    currentCommit: 'ccccccc111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T14:00:00.000Z',
    platform: 'win32',
    arch: 'x64',
    isPackaged: true,
    isPortable: false,
    fetch: mockFetch,
  });
  assert.equal(newerLocal.status, 'up-to-date');

  // Portable Windows build -> available, but canInstall=false so user goes to download page.
  const portable = await checkLatestRelease('0.1.0', {
    currentCommit: 'aaaaaaa111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T10:00:00.000Z',
    platform: 'win32',
    arch: 'x64',
    isPackaged: true,
    isPortable: true,
    fetch: mockFetch,
  });
  assert.equal(portable.status, 'available');
  assert.equal(portable.canInstall, false);

  // macOS checking a Windows-only rolling manifest -> up-to-date (no mac artifact built).
  const macNoArtifact = await checkLatestRelease('0.1.0', {
    currentCommit: 'aaaaaaa111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T10:00:00.000Z',
    platform: 'darwin',
    arch: 'arm64',
    isPackaged: true,
    isPortable: false,
    fetch: mockFetch,
  });
  assert.equal(macNoArtifact.status, 'up-to-date');
});

test('downloadDesktopUpdate streams, verifies SHA-256, caches, and cleans up on mismatch', async (t) => {
  const downloadDir = mkdtempSync(join(tmpdir(), 'quokka-update-dl-'));
  t.after(() => rmSync(downloadDir, { recursive: true, force: true }));

  const payload = Buffer.from('mock-nsis-installer-payload-bytes');
  const expectedSha = sha256Hex(payload);
  const artifact: DesktopUpdateArtifact = {
    kind: 'nsis',
    filename: 'quokka-desktop-win-x64-setup.exe',
    url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-win-x64-setup.exe`,
    sha256: expectedSha,
    size: payload.byteLength,
  };

  const progressEvents: DesktopUpdateProgress[] = [];
  let fetchCalls = 0;

  const streamFetch = async () => {
    fetchCalls++;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 12));
        controller.enqueue(payload.subarray(12));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => (name === 'content-length' ? String(payload.length) : null),
      },
      json: async () => ({}),
      body,
    };
  };

  const first = await downloadDesktopUpdate(artifact, {
    downloadDir,
    fetch: streamFetch,
    onProgress: (p) => progressEvents.push(p),
  });
  assert.equal(first.cached, false);
  assert.equal(fetchCalls, 1);
  assert.equal(existsSync(first.installerPath), true);
  assert.deepEqual(readFileSync(first.installerPath), payload);
  assert.ok(progressEvents.some((p) => p.phase === 'downloading'));
  assert.ok(progressEvents.some((p) => p.phase === 'verifying'));

  // Second call reuses verified cached installer without re-downloading.
  const second = await downloadDesktopUpdate(artifact, {
    downloadDir,
    fetch: streamFetch,
  });
  assert.equal(second.cached, true);
  assert.equal(second.installerPath, first.installerPath);
  assert.equal(fetchCalls, 1);

  // Checksum mismatch deletes temp file and throws.
  const badArtifact: DesktopUpdateArtifact = {
    ...artifact,
    sha256: '0'.repeat(64),
  };
  await assert.rejects(
    downloadDesktopUpdate(badArtifact, {
      downloadDir,
      fetch: streamFetch,
    }),
    /校验未通过/,
  );
  // Original verified file should still exist and no .tmp files left behind.
  assert.equal(existsSync(first.installerPath), true);
});

test('launchWindowsNsisInstaller spawns detached NSIS with silent auto-relaunch flags', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-nsis-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exePath = join(dir, 'quokka-desktop-win-x64-setup.exe');
  writeFileSync(exePath, 'stub');

  let calledCmd = '';
  let calledArgs: readonly string[] = [];
  let detached = false;
  let unreffed = false;

  launchWindowsNsisInstaller(exePath, (cmd, args, opts) => {
    calledCmd = cmd;
    calledArgs = args;
    detached = Boolean(opts.detached);
    return {
      unref() {
        unreffed = true;
      },
    };
  });

  assert.equal(calledCmd, exePath);
  assert.deepEqual(calledArgs, WINDOWS_NSIS_UPDATE_ARGS);
  assert.equal(detached, true);
  assert.equal(unreffed, true);
});

test('buildReleaseManifest stages deterministic filenames and preserves prior platform entries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'quokka-manifest-script-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const inDir = join(root, 'in', 'quokka-desktop-windows');
  const outDir = join(root, 'out');
  mkdirSync(inDir, { recursive: true });
  writeFileSync(join(inDir, 'Quokka Setup 0.1.0.exe'), 'nsis-bytes');
  writeFileSync(join(inDir, 'Quokka 0.1.0.exe'), 'portable-bytes');
  writeFileSync(
    join(inDir, 'build-info.json'),
    JSON.stringify({
      version: '0.1.0',
      commit: '1234567890abcdef1234567890abcdef12345678',
      builtAt: '2026-12-01T15:00:00.000Z',
    }),
  );

  const existingManifest = join(root, 'existing.json');
  writeFileSync(
    existingManifest,
    JSON.stringify({
      schemaVersion: 1,
      channel: 'rolling',
      tag: 'desktop-latest',
      version: '0.1.0',
      artifacts: {
        'darwin-arm64': {
          kind: 'dmg',
          filename: 'quokka-desktop-mac-arm64.dmg',
          url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-mac-arm64.dmg`,
          sha256: 'a'.repeat(64),
          size: 123,
          version: '0.1.0',
          commit: '0000000000000000000000000000000000000001',
          builtAt: '2026-11-30T10:00:00.000Z',
        },
      },
    }),
  );

  execFileSync(
    process.execPath,
    [
      manifestScript,
      '--in',
      join(root, 'in'),
      '--out',
      outDir,
      '--repo',
      'ginkolic/quokka',
      '--tag',
      'desktop-latest',
      '--channel',
      'rolling',
      '--commit',
      '1234567890abcdef1234567890abcdef12345678',
      '--existing',
      existingManifest,
    ],
    { stdio: 'pipe' },
  );

  assert.equal(existsSync(join(outDir, 'quokka-desktop-win-x64-setup.exe')), true);
  assert.equal(existsSync(join(outDir, 'quokka-desktop-win-x64-portable.exe')), true);
  const manifestPath = join(outDir, 'desktop-manifest.json');
  assert.equal(existsSync(manifestPath), true);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    artifacts: Record<string, { sha256: string; kind: string; commit: string }>;
  };
  assert.equal(manifest.artifacts['win32-x64']?.sha256, sha256Hex('nsis-bytes'));
  assert.equal(manifest.artifacts['win32-x64']?.kind, 'nsis');
  // Prior macOS entry from rolling release is preserved intact.
  assert.equal(
    manifest.artifacts['darwin-arm64']?.commit,
    '0000000000000000000000000000000000000001',
  );
});

test('private repo fallback uses gh CLI when unauthenticated GitHub fetch returns 404', async (t) => {
  assert.deepEqual(
    parseGitHubReleaseDownloadUrl(
      'https://github.com/ginkolic/quokka/releases/download/desktop-latest/desktop-manifest.json',
    ),
    { repo: 'ginkolic/quokka', tag: 'desktop-latest', asset: 'desktop-manifest.json' },
  );
  assert.deepEqual(
    parseGitHubReleaseDownloadUrl(
      'https://github.com/ginkolic/quokka/releases/latest/download/desktop-manifest.json',
    ),
    { repo: 'ginkolic/quokka', asset: 'desktop-manifest.json' },
  );
  assert.equal(parseGitHubReleaseDownloadUrl('https://example.com/file.exe'), undefined);

  const payload = Buffer.from('private-repo-nsis-installer-payload');
  const expectedSha = sha256Hex(payload);
  const manifest = {
    schemaVersion: 1,
    channel: 'rolling',
    tag: 'desktop-latest',
    version: '0.1.0',
    commit: '95e8bb970cd8eb042f8e95e689c0bb56660d24ce',
    builtAt: '2026-12-01T16:35:28.351Z',
    releaseUrl: 'https://github.com/ginkolic/quokka/releases/tag/desktop-latest',
    artifacts: {
      'win32-x64': {
        kind: 'nsis',
        filename: 'quokka-desktop-win-x64-setup.exe',
        url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-win-x64-setup.exe`,
        sha256: expectedSha,
        size: payload.byteLength,
        version: '0.1.0',
        commit: '95e8bb970cd8eb042f8e95e689c0bb56660d24ce',
        builtAt: '2026-12-01T16:35:28.351Z',
      },
    },
  };

  const always404Fetch = async () => ({
    ok: false,
    status: 404,
    json: async () => ({}),
  });

  const checked = await checkLatestRelease('0.1.0', {
    currentCommit: '93d76135442cf06da500ea6d33cff61a2250791d',
    currentBuiltAt: '2026-12-01T16:21:57.121Z',
    platform: 'win32',
    arch: 'x64',
    isPackaged: true,
    isPortable: false,
    fetch: always404Fetch,
    ghReadAsset: async (repo, tag, asset) => {
      if (
        repo === 'ginkolic/quokka' &&
        tag === 'desktop-latest' &&
        asset === 'desktop-manifest.json'
      ) {
        return Buffer.from(JSON.stringify(manifest), 'utf8');
      }
      return undefined;
    },
  });

  assert.equal(checked.status, 'available');
  assert.equal(checked.canInstall, true);
  assert.equal(checked.latestCommit, manifest.commit);

  const downloadDir = mkdtempSync(join(tmpdir(), 'quokka-gh-dl-'));
  t.after(() => rmSync(downloadDir, { recursive: true, force: true }));
  const progressEvents: DesktopUpdateProgress[] = [];

  const downloaded = await downloadDesktopUpdate(checked.artifact!, {
    downloadDir,
    fetch: always404Fetch,
    ghDownloadStream: (repo, tag, asset) => {
      assert.equal(repo, 'ginkolic/quokka');
      assert.equal(tag, 'desktop-latest');
      assert.equal(asset, 'quokka-desktop-win-x64-setup.exe');
      return {
        stream: Readable.from([payload.subarray(0, 10), payload.subarray(10)]),
        done: Promise.resolve(),
      };
    },
    onProgress: (p) => progressEvents.push(p),
  });

  assert.equal(downloaded.cached, false);
  assert.deepEqual(readFileSync(downloaded.installerPath), payload);
  assert.ok(progressEvents.some((p) => p.phase === 'downloading' && p.percent === 100));
  assert.ok(progressEvents.some((p) => p.phase === 'verifying'));
});

function createFakeMacAppBundle(appPath: string, versionMarker = '1.0.0'): void {
  const macosDir = join(appPath, 'Contents', 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(
    join(appPath, 'Contents', 'Info.plist'),
    `<plist><dict><key>CFBundleShortVersionString</key><string>${versionMarker}</string></dict></plist>`,
  );
  writeFileSync(join(macosDir, 'Quokka'), `#!/bin/sh\necho ${versionMarker}\n`);
}

test('resolveMacAppBundlePath and isMacAppBundleUpdatable enforce bundle layout, translocation, and permissions', (t) => {
  assert.equal(
    resolveMacAppBundlePath('/Applications/Quokka.app/Contents/MacOS/Quokka'),
    '/Applications/Quokka.app',
  );
  assert.equal(
    resolveMacAppBundlePath('/Users/ginko/Applications/Quokka.app/Contents/MacOS/Quokka'),
    '/Users/ginko/Applications/Quokka.app',
  );
  assert.equal(
    resolveMacAppBundlePath(
      '/private/var/folders/ab/cd/T/AppTranslocation/1234-5678/d/Quokka.app/Contents/MacOS/Quokka',
    ),
    undefined,
  );
  assert.equal(resolveMacAppBundlePath('/usr/local/bin/node'), undefined);
  assert.equal(resolveMacAppBundlePath('/Applications/.app/Contents/MacOS/Quokka'), undefined);
  assert.equal(resolveMacAppBundlePath('Quokka.app/Contents/MacOS/Quokka'), undefined);

  assert.equal(
    isMacAppBundleUpdatable('/Applications/Quokka.app/Contents/MacOS/Quokka', () => true),
    true,
  );
  assert.equal(
    isMacAppBundleUpdatable(
      '/Applications/Quokka.app/Contents/MacOS/Quokka',
      (p) => p !== '/Applications',
    ),
    false,
  );

  if (process.platform !== 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'quokka-mac-perm-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const appDir = join(dir, 'Quokka.app');
    createFakeMacAppBundle(appDir);
    assert.equal(isMacAppBundleUpdatable(join(appDir, 'Contents', 'MacOS', 'Quokka')), true);

    const linkApp = join(dir, 'Linked.app');
    symlinkSync(appDir, linkApp);
    assert.equal(isMacAppBundleUpdatable(join(linkApp, 'Contents', 'MacOS', 'Quokka')), false);
  }
});

test('checkLatestRelease prefers nested macOS zip artifact, supports legacy dmg, and gates canInstall', async () => {
  const dmgSha = sha256Hex('fake-mac-dmg');
  const zipSha = sha256Hex('fake-mac-zip');
  const manifestWithZip = {
    schemaVersion: 1,
    channel: 'rolling',
    tag: 'desktop-latest',
    version: '0.1.0',
    commit: 'bbbbbbb111111111111111111111111111111111',
    builtAt: '2026-12-01T12:00:00.000Z',
    releaseUrl: 'https://github.com/ginkolic/quokka/releases/tag/desktop-latest',
    artifacts: {
      'darwin-arm64': {
        kind: 'dmg',
        filename: 'quokka-desktop-mac-arm64.dmg',
        url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-mac-arm64.dmg`,
        sha256: dmgSha,
        size: 12,
        version: '0.1.0',
        commit: 'bbbbbbb111111111111111111111111111111111',
        builtAt: '2026-12-01T12:00:00.000Z',
        zip: {
          filename: 'quokka-desktop-mac-arm64.zip',
          url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-mac-arm64.zip`,
          sha256: zipSha,
          size: 12,
        },
      },
    },
  };

  const mockFetchWithZip = async (url: string) => {
    if (url.includes('/desktop-latest/desktop-manifest.json')) {
      return { ok: true, status: 200, json: async () => manifestWithZip };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const macZipUpdate = await checkLatestRelease('0.1.0', {
    currentCommit: 'aaaaaaa111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T10:00:00.000Z',
    platform: 'darwin',
    arch: 'arm64',
    isPackaged: true,
    canUpdateMacApp: true,
    fetch: mockFetchWithZip,
  });
  assert.equal(macZipUpdate.status, 'available');
  assert.equal(macZipUpdate.canInstall, true);
  assert.equal(macZipUpdate.artifact?.kind, 'zip');
  assert.equal(macZipUpdate.artifact?.filename, 'quokka-desktop-mac-arm64.zip');
  assert.equal(macZipUpdate.artifact?.sha256, zipSha);

  // Translocated macOS bundle -> available, but canInstall=false.
  const translocated = await checkLatestRelease('0.1.0', {
    currentCommit: 'aaaaaaa111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T10:00:00.000Z',
    platform: 'darwin',
    arch: 'arm64',
    isPackaged: true,
    execPath:
      '/private/var/folders/aa/bb/T/AppTranslocation/UUID/d/Quokka.app/Contents/MacOS/Quokka',
    fetch: mockFetchWithZip,
  });
  assert.equal(translocated.status, 'available');
  assert.equal(translocated.canInstall, false);

  // Legacy dmg-only manifest (no nested zip) still allows one-click macOS update.
  const dmgOnlyManifest = {
    ...manifestWithZip,
    artifacts: {
      'darwin-arm64': {
        kind: 'dmg',
        filename: 'quokka-desktop-mac-arm64.dmg',
        url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-mac-arm64.dmg`,
        sha256: dmgSha,
        size: 12,
        version: '0.1.0',
        commit: 'bbbbbbb111111111111111111111111111111111',
        builtAt: '2026-12-01T12:00:00.000Z',
      },
    },
  };
  const macDmgUpdate = await checkLatestRelease('0.1.0', {
    currentCommit: 'aaaaaaa111111111111111111111111111111111',
    currentBuiltAt: '2026-12-01T10:00:00.000Z',
    platform: 'darwin',
    arch: 'arm64',
    isPackaged: true,
    canUpdateMacApp: true,
    fetch: async (url: string) =>
      url.includes('/desktop-latest/desktop-manifest.json')
        ? { ok: true, status: 200, json: async () => dmgOnlyManifest }
        : { ok: false, status: 404, json: async () => ({}) },
  });
  assert.equal(macDmgUpdate.status, 'available');
  assert.equal(macDmgUpdate.canInstall, true);
  assert.equal(macDmgUpdate.artifact?.kind, 'dmg');
});

test('buildReleaseManifest embeds macOS zip metadata alongside backwards-compatible dmg entry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'quokka-manifest-mac-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const inDir = join(root, 'in', 'quokka-desktop-macos');
  const outDir = join(root, 'out');
  mkdirSync(inDir, { recursive: true });
  writeFileSync(join(inDir, 'Quokka-0.1.0-arm64.dmg'), 'mac-arm64-dmg');
  writeFileSync(join(inDir, 'Quokka-0.1.0-arm64-mac.zip'), 'mac-arm64-zip');
  writeFileSync(join(inDir, 'Quokka-0.1.0-mac.zip'), 'mac-x64-zip-only');

  execFileSync(
    process.execPath,
    [
      manifestScript,
      '--in',
      join(root, 'in'),
      '--out',
      outDir,
      '--repo',
      'ginkolic/quokka',
      '--tag',
      'desktop-latest',
      '--channel',
      'rolling',
      '--commit',
      'abcdef1234567890abcdef1234567890abcdef12',
    ],
    { stdio: 'pipe' },
  );

  const manifest = JSON.parse(readFileSync(join(outDir, 'desktop-manifest.json'), 'utf8')) as {
    artifacts: Record<
      string,
      {
        kind: string;
        filename: string;
        sha256: string;
        zip?: { filename: string; url: string; sha256: string; size: number };
      }
    >;
  };

  // Both dmg + zip present -> top-level stays dmg for old clients, nested zip added for new clients.
  assert.equal(manifest.artifacts['darwin-arm64']?.kind, 'dmg');
  assert.equal(manifest.artifacts['darwin-arm64']?.filename, 'quokka-desktop-mac-arm64.dmg');
  assert.equal(manifest.artifacts['darwin-arm64']?.sha256, sha256Hex('mac-arm64-dmg'));
  assert.deepEqual(manifest.artifacts['darwin-arm64']?.zip, {
    filename: 'quokka-desktop-mac-arm64.zip',
    url: `${ALLOWED_DOWNLOAD_PREFIX}desktop-latest/quokka-desktop-mac-arm64.zip`,
    sha256: sha256Hex('mac-arm64-zip'),
    size: Buffer.byteLength('mac-arm64-zip'),
  });

  // Zip-only arch -> top-level kind is zip.
  assert.equal(manifest.artifacts['darwin-x64']?.kind, 'zip');
  assert.equal(manifest.artifacts['darwin-x64']?.filename, 'quokka-desktop-mac-x64.zip');
  assert.equal(manifest.artifacts['darwin-x64']?.sha256, sha256Hex('mac-x64-zip-only'));
});

test('stageMacAppUpdate extracts zip/dmg, validates bundle structure, and cleans up on failure', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'quokka-mac-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Symlink or incomplete app bundles are rejected by findValidMacAppBundle.
  const badDir = join(root, 'bad');
  mkdirSync(join(badDir, 'Quokka.app', 'Contents', 'MacOS'), { recursive: true });
  assert.equal(findValidMacAppBundle(badDir, 'Quokka.app'), undefined);
  if (process.platform !== 'win32') {
    const validReal = join(root, 'real.app');
    createFakeMacAppBundle(validReal, '2.0.0');
    const symDir = join(root, 'sym');
    mkdirSync(symDir, { recursive: true });
    symlinkSync(validReal, join(symDir, 'Quokka.app'));
    assert.equal(findValidMacAppBundle(symDir, 'Quokka.app'), undefined);
  }

  // Mocked zip extraction verifies ditto + xattr calls.
  const zipPath = join(root, 'quokka-desktop-mac-arm64.zip');
  writeFileSync(zipPath, 'stub-zip');
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const stagedZip = await stageMacAppUpdate(zipPath, '/Applications/Quokka.app', {
    stagingBaseDir: join(root, 'staging'),
    execFileFn: async (file, args) => {
      calls.push({ file, args });
      if (file === '/usr/bin/ditto' && args[0] === '-x') {
        createFakeMacAppBundle(join(args[3]!, 'Quokka.app'), '2.0.0');
      }
    },
  });
  assert.equal(existsSync(stagedZip.stagedAppPath), true);
  assert.equal(calls[0]?.file, '/usr/bin/ditto');
  assert.deepEqual(calls[0]?.args.slice(0, 3), ['-x', '-k', zipPath]);
  assert.equal(calls[1]?.file, '/usr/bin/xattr');

  // Mocked dmg extraction attaches, copies via ditto, and always detaches even on error.
  const dmgPath = join(root, 'quokka-desktop-mac-arm64.dmg');
  writeFileSync(dmgPath, 'stub-dmg');
  let detached = false;
  await assert.rejects(
    stageMacAppUpdate(dmgPath, '/Applications/Quokka.app', {
      stagingBaseDir: join(root, 'staging-fail'),
      execFileFn: async (file, args) => {
        if (file === '/usr/bin/hdiutil' && args[0] === 'attach') {
          // Leave mount point empty so bundle validation fails.
          return;
        }
        if (file === '/usr/bin/hdiutil' && args[0] === 'detach') {
          detached = true;
        }
      },
    }),
    /无法启动安装程序/,
  );
  assert.equal(detached, true);
});

test('launchMacAppUpdater spawns detached sh helper with positional args', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'quokka-mac-launch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const targetApp = join(root, 'Quokka.app');
  const stagingRoot = join(root, 'staging');
  const stagedApp = join(stagingRoot, 'Quokka.app');
  createFakeMacAppBundle(targetApp, '1.0.0');
  createFakeMacAppBundle(stagedApp, '2.0.0');

  let calledCmd = '';
  let calledArgs: readonly string[] = [];
  let detached = false;
  let unreffed = false;

  launchMacAppUpdater(
    {
      pid: 4242,
      targetAppPath: targetApp,
      stagedAppPath: stagedApp,
      stagingRoot,
    },
    (cmd, args, opts) => {
      calledCmd = cmd;
      calledArgs = args;
      detached = Boolean(opts.detached);
      return {
        unref() {
          unreffed = true;
        },
      };
    },
  );

  assert.equal(calledCmd, '/bin/sh');
  assert.equal(calledArgs[0], '-c');
  assert.equal(calledArgs[1], MAC_APP_UPDATER_SCRIPT);
  assert.equal(calledArgs[2], 'quokka-mac-updater');
  assert.equal(calledArgs[3], '4242');
  assert.equal(calledArgs[4], targetApp);
  assert.equal(calledArgs[5], stagedApp);
  assert.equal(calledArgs[6], stagingRoot);
  assert.equal(calledArgs[7], '/usr/bin/open');
  assert.equal(detached, true);
  assert.equal(unreffed, true);
});

test(
  'macOS end-to-end ditto extraction, PID-wait atomic replacement, relaunch, and rollback',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'quokka-mac-e2e-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    // Build a real macOS zip archive using ditto (matching electron-builder output).
    const srcDir = join(root, 'src');
    const srcApp = join(srcDir, 'Quokka.app');
    createFakeMacAppBundle(srcApp, '2.0.0');
    const zipPath = join(root, 'quokka-desktop-mac-arm64.zip');
    execFileSync('/usr/bin/ditto', [
      '-c',
      '-k',
      '--sequesterRsrc',
      '--keepParent',
      srcApp,
      zipPath,
    ]);

    // Install v1 bundle as target.
    const installDir = join(root, 'Applications');
    mkdirSync(installDir, { recursive: true });
    const targetApp = join(installDir, 'Quokka.app');
    createFakeMacAppBundle(targetApp, '1.0.0');

    // Stage update using real /usr/bin/ditto.
    const { stagedAppPath, stagingRoot } = await stageMacAppUpdate(zipPath, targetApp, {
      stagingBaseDir: join(root, 'staging'),
    });
    assert.equal(existsSync(stagedAppPath), true);

    // Fake `open` script that records the relaunched app path.
    const relaunchedLog = join(root, 'relaunched.txt');
    const fakeOpen = join(root, 'fake-open.sh');
    writeFileSync(fakeOpen, `#!/bin/sh\nprintf '%s' "$1" > "${relaunchedLog}"\n`);
    chmodSync(fakeOpen, 0o755);

    // Spawn a short-lived dummy process representing the currently running app.
    const dummyProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 250)'], {
      stdio: 'ignore',
    });
    assert.ok(dummyProc.pid);

    launchMacAppUpdater({
      pid: dummyProc.pid,
      targetAppPath: targetApp,
      stagedAppPath,
      stagingRoot,
      openCommand: fakeOpen,
    });

    // Wait up to 5s for the detached updater to finish swapping and call fakeOpen.
    const deadline = Date.now() + 5000;
    while (!existsSync(relaunchedLog) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(existsSync(relaunchedLog), true, 'expected updater to invoke relaunch command');
    assert.equal(readFileSync(relaunchedLog, 'utf8'), targetApp);
    assert.match(readFileSync(join(targetApp, 'Contents', 'Info.plist'), 'utf8'), /2\.0\.0/);
    assert.equal(existsSync(stagingRoot), false, 'expected staging root to be cleaned up');

    // Rollback verification: if staged app disappears before mv, backup must restore targetApp.
    const rollbackStaging = join(root, 'rollback-staging');
    mkdirSync(rollbackStaging, { recursive: true });
    const missingStaged = join(rollbackStaging, 'Missing.app');
    assert.throws(() => {
      execFileSync(
        '/bin/sh',
        [
          '-c',
          MAC_APP_UPDATER_SCRIPT,
          'quokka-mac-updater',
          '999999',
          targetApp,
          missingStaged,
          rollbackStaging,
          fakeOpen,
        ],
        { stdio: 'pipe' },
      );
    });
    assert.equal(existsSync(targetApp), true, 'expected rollback to restore original app');
    assert.match(readFileSync(join(targetApp, 'Contents', 'Info.plist'), 'utf8'), /2\.0\.0/);
    assert.equal(existsSync(rollbackStaging), false, 'expected rollback staging root cleaned up');
  },
);
