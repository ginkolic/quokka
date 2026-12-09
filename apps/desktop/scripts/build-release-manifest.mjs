// Collects packaged desktop installers from CI artifact directories, copies them to deterministic
// release asset names, computes SHA-256 + byte sizes, and emits desktop-manifest.json.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** Map a raw electron-builder output filename to a stable release asset name + manifest slot. */
export function classifyInstallerFile(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.exe')) {
    if (lower.includes('setup')) {
      return {
        releaseName: 'quokka-desktop-win-x64-setup.exe',
        platformKey: 'win32-x64',
        kind: 'nsis',
      };
    }
    return {
      releaseName: 'quokka-desktop-win-x64-portable.exe',
    };
  }
  if (lower.endsWith('.dmg')) {
    const isArm64 = lower.includes('arm64');
    return {
      releaseName: isArm64 ? 'quokka-desktop-mac-arm64.dmg' : 'quokka-desktop-mac-x64.dmg',
      platformKey: isArm64 ? 'darwin-arm64' : 'darwin-x64',
      kind: 'dmg',
    };
  }
  if (lower.endsWith('.zip')) {
    const isArm64 = lower.includes('arm64');
    return {
      releaseName: isArm64 ? 'quokka-desktop-mac-arm64.zip' : 'quokka-desktop-mac-x64.zip',
      platformKey: isArm64 ? 'darwin-arm64' : 'darwin-x64',
      kind: 'zip',
    };
  }
  if (lower.endsWith('.appimage')) {
    return {
      releaseName: 'quokka-desktop-linux-x64.AppImage',
      platformKey: 'linux-x64',
      kind: 'appimage',
    };
  }
  if (lower.endsWith('.deb')) {
    return {
      releaseName: 'quokka-desktop-linux-x64.deb',
    };
  }
  return undefined;
}

export function buildReleaseManifest(options) {
  const {
    inDir,
    outDir,
    repo,
    tag,
    channel,
    commit,
    version: versionOverride,
    builtAt: builtAtOverride,
    existingManifestPath,
  } = options;

  mkdirSync(outDir, { recursive: true });
  const files = walkFiles(inDir);

  let detectedBuildInfo = {};
  for (const file of files) {
    if (basename(file) === 'build-info.json') {
      try {
        detectedBuildInfo = JSON.parse(readFileSync(file, 'utf8'));
        break;
      } catch {
        // Ignore malformed build-info.json.
      }
    }
  }

  const version =
    (versionOverride && versionOverride.trim().replace(/^v/, '')) ||
    (typeof detectedBuildInfo.version === 'string' ? detectedBuildInfo.version : '0.1.0');
  const resolvedCommit =
    (commit && commit.trim().toLowerCase()) ||
    (typeof detectedBuildInfo.commit === 'string' ? detectedBuildInfo.commit.toLowerCase() : '');
  const builtAt =
    builtAtOverride ||
    (typeof detectedBuildInfo.builtAt === 'string'
      ? detectedBuildInfo.builtAt
      : new Date().toISOString());

  let preservedArtifacts = {};
  if (channel === 'rolling' && existingManifestPath && existsSync(existingManifestPath)) {
    try {
      const prev = JSON.parse(readFileSync(existingManifestPath, 'utf8'));
      if (
        prev &&
        prev.schemaVersion === 1 &&
        prev.artifacts &&
        typeof prev.artifacts === 'object'
      ) {
        preservedArtifacts = { ...prev.artifacts };
      }
    } catch {
      // Ignore corrupt prior manifest.
    }
  }

  const downloadBase = `https://github.com/${repo}/releases/download/${tag}`;
  const releaseUrl = `https://github.com/${repo}/releases/tag/${tag}`;
  const artifacts = { ...preservedArtifacts };
  const stagedByPlatform = new Map();
  const copiedAssets = [];

  for (const file of files) {
    const name = basename(file);
    const classified = classifyInstallerFile(name);
    if (!classified) continue;

    const dest = join(outDir, classified.releaseName);
    copyFileSync(file, dest);
    copiedAssets.push(classified.releaseName);

    if (classified.platformKey && classified.kind) {
      const entry = {
        kind: classified.kind,
        filename: classified.releaseName,
        url: `${downloadBase}/${classified.releaseName}`,
        sha256: sha256File(dest),
        size: statSync(dest).size,
        version,
        ...(resolvedCommit ? { commit: resolvedCommit } : {}),
        builtAt,
      };
      const slot = stagedByPlatform.get(classified.platformKey) ?? {};
      if (classified.kind === 'zip') {
        slot.zip = entry;
      } else {
        slot.primary = entry;
      }
      stagedByPlatform.set(classified.platformKey, slot);
    }
  }

  for (const [platformKey, slot] of stagedByPlatform) {
    if (slot.primary && slot.zip) {
      // Keep `kind: 'dmg'` as the top-level entry for backwards compatibility with older clients,
      // while attaching the verified `.zip` archive for zero-mount macOS in-app updates.
      artifacts[platformKey] = {
        ...slot.primary,
        zip: {
          filename: slot.zip.filename,
          url: slot.zip.url,
          sha256: slot.zip.sha256,
          size: slot.zip.size,
        },
      };
    } else if (slot.primary) {
      artifacts[platformKey] = slot.primary;
    } else if (slot.zip) {
      artifacts[platformKey] = slot.zip;
    }
  }

  const manifest = {
    schemaVersion: 1,
    channel,
    tag,
    version,
    ...(resolvedCommit ? { commit: resolvedCommit } : {}),
    builtAt,
    releaseUrl,
    artifacts,
  };

  writeFileSync(join(outDir, 'desktop-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, copiedAssets };
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key?.startsWith('--')) continue;
    const val = argv[i + 1];
    if (val && !val.startsWith('--')) {
      args[key.slice(2)] = val;
      i++;
    }
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args['in'] || !args['out'] || !args['repo'] || !args['tag']) {
    console.error(
      'Usage: node build-release-manifest.mjs --in <dir> --out <dir> --repo <owner/repo> --tag <tag> [--channel rolling|stable] [--commit <sha>] [--version <ver>] [--existing <file>]',
    );
    process.exit(1);
  }
  const { manifest, copiedAssets } = buildReleaseManifest({
    inDir: args['in'],
    outDir: args['out'],
    repo: args['repo'],
    tag: args['tag'],
    channel: args['channel'] === 'stable' ? 'stable' : 'rolling',
    commit: args['commit'],
    version: args['version'],
    existingManifestPath: args['existing'],
  });
  console.log(
    `[desktop-release] staged ${copiedAssets.length} installer asset(s) + desktop-manifest.json (${manifest.tag}, version ${manifest.version})`,
  );
}
