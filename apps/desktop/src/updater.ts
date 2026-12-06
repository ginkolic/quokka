// Desktop release checker and Windows one-click NSIS updater (zero hosted backend; fetches
// signed-free GitHub Releases rolling/stable manifests, verifies SHA-256 before launching NSIS).
import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { t } from '@quokka/strings';
import { resolveDaemonEnv } from './shell-path.ts';

const execFileAsync = promisify(execFile);
const GITHUB_TAG_DOWNLOAD_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases\/download\/([^/]+)\/([^/]+)$/;
const GITHUB_LATEST_DOWNLOAD_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases\/latest\/download\/([^/]+)$/;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export const DEFAULT_RELEASES_API = 'https://api.github.com/repos/ginkolic/quokka/releases/latest';
export const DEFAULT_ROLLING_MANIFEST_URL =
  'https://github.com/ginkolic/quokka/releases/download/desktop-latest/desktop-manifest.json';
export const DEFAULT_STABLE_MANIFEST_URL =
  'https://github.com/ginkolic/quokka/releases/latest/download/desktop-manifest.json';
export const ALLOWED_DOWNLOAD_PREFIX = 'https://github.com/ginkolic/quokka/releases/download/';
export const ALLOWED_RELEASE_URL_PREFIX = 'https://github.com/ginkolic/quokka/releases/';
export const WINDOWS_NSIS_UPDATE_ARGS = ['/S', '--updated', '--force-run'] as const;

const MAX_INSTALLER_BYTES = 512 * 1024 * 1024;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const VALID_ARTIFACT_KINDS = new Set<DesktopUpdateArtifactKind>([
  'nsis',
  'portable',
  'dmg',
  'appimage',
  'deb',
]);

export type DesktopUpdateArtifactKind = 'nsis' | 'portable' | 'dmg' | 'appimage' | 'deb';

export interface DesktopBuildInfo {
  version: string;
  commit?: string;
  builtAt?: string;
}

export interface DesktopUpdateArtifact {
  kind: DesktopUpdateArtifactKind;
  filename: string;
  url: string;
  sha256: string;
  size?: number;
}

export type DesktopUpdateProgress =
  | {
      phase: 'downloading';
      receivedBytes: number;
      totalBytes?: number;
      percent?: number;
    }
  | { phase: 'verifying' }
  | { phase: 'launching' };

export type DesktopUpdateInstallResult =
  { ok: true; installerPath: string } | { ok: false; message: string };

export type UpdateCheckResult =
  | {
      status: 'up-to-date';
      currentVersion: string;
      currentCommit?: string;
      latestVersion: string;
      latestCommit?: string;
    }
  | {
      status: 'available';
      currentVersion: string;
      currentCommit?: string;
      latestVersion: string;
      latestCommit?: string;
      builtAt?: string;
      releaseUrl: string;
      canInstall: boolean;
      artifact?: DesktopUpdateArtifact;
    }
  | {
      status: 'error';
      currentVersion: string;
      currentCommit?: string;
      message: string;
    };

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
  body?: ReadableStream<Uint8Array> | null;
}

export type ReleasesFetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export type GhAssetReader = (
  repo: string,
  tag: string | undefined,
  asset: string,
) => Promise<Buffer | undefined>;

export interface GhDownloadStream {
  stream: Readable;
  done: Promise<void>;
}

export type GhStreamDownloader = (
  repo: string,
  tag: string | undefined,
  asset: string,
  signal?: AbortSignal,
) => GhDownloadStream;

export interface ParsedGitHubReleaseUrl {
  repo: string;
  tag?: string;
  asset: string;
}

export function parseGitHubReleaseDownloadUrl(url: string): ParsedGitHubReleaseUrl | undefined {
  const tagMatch = GITHUB_TAG_DOWNLOAD_RE.exec(url);
  if (tagMatch) {
    return { repo: tagMatch[1]!, tag: tagMatch[2]!, asset: tagMatch[3]! };
  }
  const latestMatch = GITHUB_LATEST_DOWNLOAD_RE.exec(url);
  if (latestMatch) {
    return { repo: latestMatch[1]!, asset: latestMatch[2]! };
  }
  return undefined;
}

export async function readAssetWithGh(
  repo: string,
  tag: string | undefined,
  asset: string,
): Promise<Buffer | undefined> {
  try {
    const args = ['release', 'download'];
    if (tag) args.push(tag);
    args.push('--repo', repo, '--pattern', asset, '--output', '-');
    const { stdout } = await execFileAsync('gh', args, {
      encoding: 'buffer',
      maxBuffer: MAX_MANIFEST_BYTES,
      timeout: 15_000,
      windowsHide: true,
      env: resolveDaemonEnv(process.env),
    });
    return stdout.byteLength > 0 ? stdout : undefined;
  } catch {
    return undefined;
  }
}

export function streamDownloadWithGh(
  repo: string,
  tag: string | undefined,
  asset: string,
  signal?: AbortSignal,
): GhDownloadStream {
  const args = ['release', 'download'];
  if (tag) args.push(tag);
  args.push('--repo', repo, '--pattern', asset, '--output', '-');
  const child = spawn('gh', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: resolveDaemonEnv(process.env),
  });
  const onAbort = () => {
    child.kill();
  };
  if (signal) {
    if (signal.aborted) {
      child.kill();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`gh release download exited with code ${code ?? 'unknown'}`));
      }
    });
  });
  return { stream: child.stdout, done };
}

export interface CheckLatestReleaseOptions {
  currentCommit?: string;
  currentBuiltAt?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isPackaged?: boolean;
  isPortable?: boolean;
  manifestUrl?: string;
  stableManifestUrl?: string;
  apiUrl?: string;
  allowedDownloadPrefix?: string;
  fetch?: ReleasesFetchLike;
  ghReadAsset?: GhAssetReader | undefined;
}

interface ManifestArtifactEntry {
  kind?: unknown;
  filename?: unknown;
  url?: unknown;
  sha256?: unknown;
  size?: unknown;
  version?: unknown;
  commit?: unknown;
  builtAt?: unknown;
}

interface ParsedCandidate {
  channel: 'stable' | 'rolling';
  version: string;
  commit?: string;
  builtAt?: string;
  releaseUrl: string;
  artifact?: DesktopUpdateArtifact;
}

export function normalizeCommit(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return COMMIT_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export function shortCommit(commit: string | undefined): string | undefined {
  const normalized = normalizeCommit(commit);
  return normalized ? normalized.slice(0, 7) : undefined;
}

export function readDesktopBuildInfo(appDir: string, fallbackVersion: string): DesktopBuildInfo {
  const filePath = join(appDir, 'build-info.json');
  try {
    if (!existsSync(filePath)) return { version: fallbackVersion };
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const version =
      typeof parsed['version'] === 'string' && parseSemver(parsed['version'])
        ? parsed['version'].trim().replace(/^v/, '')
        : fallbackVersion;
    const commit = normalizeCommit(parsed['commit']);
    const builtAt =
      typeof parsed['builtAt'] === 'string' && !Number.isNaN(Date.parse(parsed['builtAt']))
        ? parsed['builtAt']
        : undefined;
    return {
      version,
      ...(commit ? { commit } : {}),
      ...(builtAt ? { builtAt } : {}),
    };
  } catch {
    return { version: fallbackVersion };
  }
}

/** Parse `v1.2.3` or `1.2.3-beta.1` into numeric major/minor/patch tuple. */
export function parseSemver(raw: string): [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Returns >0 if `a > b`, 0 if equal, <0 if `a < b`. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!;
  }
  return 0;
}

export function canAutoInstallUpdate(input: {
  platform: NodeJS.Platform;
  artifact?: DesktopUpdateArtifact | undefined;
  isPackaged: boolean;
  isPortable: boolean;
}): boolean {
  return (
    input.platform === 'win32' &&
    input.artifact?.kind === 'nsis' &&
    input.isPackaged &&
    !input.isPortable
  );
}

export function validateUpdateArtifact(
  raw: unknown,
  allowedDownloadPrefix = ALLOWED_DOWNLOAD_PREFIX,
): DesktopUpdateArtifact | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const entry = raw as ManifestArtifactEntry;
  if (
    typeof entry.kind !== 'string' ||
    !VALID_ARTIFACT_KINDS.has(entry.kind as DesktopUpdateArtifactKind)
  ) {
    return undefined;
  }
  const kind = entry.kind as DesktopUpdateArtifactKind;
  if (typeof entry.filename !== 'string') return undefined;
  const filename = entry.filename.trim();
  if (!SAFE_FILENAME_RE.test(filename) || filename.includes('..')) return undefined;
  if (kind === 'nsis' && !filename.toLowerCase().endsWith('.exe')) return undefined;

  if (typeof entry.url !== 'string') return undefined;
  const url = entry.url.trim();
  if (!url.startsWith(allowedDownloadPrefix)) return undefined;

  if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256.trim())) return undefined;
  const sha256 = entry.sha256.trim().toLowerCase();

  let size: number | undefined;
  if (entry.size !== undefined) {
    if (
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > MAX_INSTALLER_BYTES
    ) {
      return undefined;
    }
    size = entry.size;
  }

  return { kind, filename, url, sha256, ...(size !== undefined ? { size } : {}) };
}

function parseManifestCandidate(
  body: unknown,
  platformKey: string,
  allowedDownloadPrefix: string,
): ParsedCandidate | 'legacy' | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) {
    return typeof record['tag_name'] === 'string' ? 'legacy' : undefined;
  }
  const channel = record['channel'] === 'stable' ? 'stable' : 'rolling';
  const releaseUrl = typeof record['releaseUrl'] === 'string' ? record['releaseUrl'].trim() : '';
  if (!releaseUrl.startsWith(ALLOWED_RELEASE_URL_PREFIX)) return undefined;

  const artifactsRaw =
    record['artifacts'] && typeof record['artifacts'] === 'object'
      ? (record['artifacts'] as Record<string, unknown>)
      : undefined;
  const rawEntry = artifactsRaw?.[platformKey] as ManifestArtifactEntry | undefined;
  const artifact = rawEntry ? validateUpdateArtifact(rawEntry, allowedDownloadPrefix) : undefined;

  // Rolling builds may only package a subset of platforms (e.g. Windows-only on main pushes).
  // Do not advertise a rolling update to platforms that have no matching artifact in the manifest.
  if (channel === 'rolling' && !artifact) {
    return undefined;
  }

  const rawVersion =
    typeof rawEntry?.version === 'string'
      ? rawEntry.version
      : typeof record['version'] === 'string'
        ? record['version']
        : '';
  const version = rawVersion.trim().replace(/^v/, '');
  if (!parseSemver(version)) return undefined;

  const commit = normalizeCommit(rawEntry?.commit) ?? normalizeCommit(record['commit']);
  const rawBuiltAt =
    typeof rawEntry?.builtAt === 'string'
      ? rawEntry.builtAt
      : typeof record['builtAt'] === 'string'
        ? record['builtAt']
        : undefined;
  const builtAt = rawBuiltAt && !Number.isNaN(Date.parse(rawBuiltAt)) ? rawBuiltAt : undefined;

  return {
    channel,
    version,
    ...(commit ? { commit } : {}),
    ...(builtAt ? { builtAt } : {}),
    releaseUrl,
    ...(artifact ? { artifact } : {}),
  };
}

function compareCandidates(a: ParsedCandidate, b: ParsedCandidate): number {
  const semverDiff = compareSemver(a.version, b.version);
  if (semverDiff !== 0) return semverDiff;
  const aTime = a.builtAt ? Date.parse(a.builtAt) : 0;
  const bTime = b.builtAt ? Date.parse(b.builtAt) : 0;
  if (aTime !== bTime) return aTime - bTime;
  if (a.channel !== b.channel) return a.channel === 'stable' ? 1 : -1;
  return 0;
}

function isCandidateNewer(current: DesktopBuildInfo, candidate: ParsedCandidate): boolean {
  const semverDiff = compareSemver(candidate.version, current.version);
  if (semverDiff > 0) return true;
  if (semverDiff < 0) return false;

  if (!candidate.commit) return false;
  if (current.commit && candidate.commit === current.commit) return false;

  if (current.builtAt && candidate.builtAt) {
    return Date.parse(candidate.builtAt) > Date.parse(current.builtAt);
  }
  return true;
}

function evaluateLegacyRelease(
  body: unknown,
  currentVersion: string,
  currentCommit?: string,
): UpdateCheckResult {
  const record = (body && typeof body === 'object' ? body : {}) as {
    tag_name?: unknown;
    html_url?: unknown;
  };
  const tag = typeof record.tag_name === 'string' ? record.tag_name.trim() : '';
  const releaseUrl = typeof record.html_url === 'string' ? record.html_url.trim() : '';
  const latest = tag.replace(/^v/, '');
  if (!parseSemver(latest)) {
    return {
      status: 'up-to-date',
      currentVersion,
      ...(currentCommit ? { currentCommit } : {}),
      latestVersion: currentVersion,
      ...(currentCommit ? { latestCommit: currentCommit } : {}),
    };
  }
  if (compareSemver(latest, currentVersion) > 0 && /^https:\/\//.test(releaseUrl)) {
    return {
      status: 'available',
      currentVersion,
      ...(currentCommit ? { currentCommit } : {}),
      latestVersion: latest,
      releaseUrl,
      canInstall: false,
    };
  }
  return {
    status: 'up-to-date',
    currentVersion,
    ...(currentCommit ? { currentCommit } : {}),
    latestVersion: latest,
  };
}

export async function checkLatestRelease(
  currentVersion: string,
  options: CheckLatestReleaseOptions = {},
): Promise<UpdateCheckResult> {
  const fetchFn: ReleasesFetchLike =
    options.fetch ?? ((url, init) => fetch(url, init) as Promise<FetchResponseLike>);
  const ghReadAsset: GhAssetReader | undefined =
    options.ghReadAsset !== undefined
      ? options.ghReadAsset
      : options.fetch
        ? undefined
        : readAssetWithGh;
  const currentCommit = normalizeCommit(options.currentCommit);
  const currentBuiltAt =
    options.currentBuiltAt && !Number.isNaN(Date.parse(options.currentBuiltAt))
      ? options.currentBuiltAt
      : undefined;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformKey = `${platform}-${arch}`;
  const isPackaged = options.isPackaged ?? false;
  const isPortable = options.isPortable ?? Boolean(process.env['PORTABLE_EXECUTABLE_FILE']);
  const allowedDownloadPrefix = options.allowedDownloadPrefix ?? ALLOWED_DOWNLOAD_PREFIX;
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': `quokka-desktop/${currentVersion}`,
  };

  // Explicit legacy API override without manifest override.
  if (options.apiUrl && !options.manifestUrl && !options.stableManifestUrl) {
    try {
      const res = await fetchFn(options.apiUrl, { headers });
      if (res.status === 404) {
        return {
          status: 'up-to-date',
          currentVersion,
          ...(currentCommit ? { currentCommit } : {}),
          latestVersion: currentVersion,
          ...(currentCommit ? { latestCommit: currentCommit } : {}),
        };
      }
      if (!res.ok) {
        return {
          status: 'error',
          currentVersion,
          ...(currentCommit ? { currentCommit } : {}),
          message: t('desktop.settings.updateFailed'),
        };
      }
      return evaluateLegacyRelease(await res.json(), currentVersion, currentCommit);
    } catch {
      return {
        status: 'error',
        currentVersion,
        ...(currentCommit ? { currentCommit } : {}),
        message: t('desktop.settings.updateFailed'),
      };
    }
  }

  const manifestUrls = options.manifestUrl
    ? [options.manifestUrl]
    : [options.stableManifestUrl ?? DEFAULT_STABLE_MANIFEST_URL, DEFAULT_ROLLING_MANIFEST_URL];

  const candidates: ParsedCandidate[] = [];
  let legacyBody: unknown;
  let sawValidManifestResponse = false;
  let all404 = true;
  let sawError = false;

  const responses = await Promise.all(
    manifestUrls.map(async (url) => {
      try {
        const res = await fetchFn(url, { headers });
        if ((res.status === 404 || res.status === 401 || res.status === 403) && ghReadAsset) {
          const parsedUrl = parseGitHubReleaseDownloadUrl(url);
          if (parsedUrl) {
            const bytes = await ghReadAsset(parsedUrl.repo, parsedUrl.tag, parsedUrl.asset);
            if (bytes) {
              return {
                ok: true as const,
                res: {
                  ok: true,
                  status: 200,
                  json: async () => JSON.parse(bytes.toString('utf8')) as unknown,
                },
              };
            }
          }
        }
        return { ok: true as const, res };
      } catch {
        return { ok: false as const };
      }
    }),
  );

  for (const outcome of responses) {
    if (!outcome.ok) {
      all404 = false;
      sawError = true;
      continue;
    }
    const { res } = outcome;
    if (res.status === 404) continue;
    all404 = false;
    if (!res.ok) {
      sawError = true;
      continue;
    }
    try {
      const body = await res.json();
      const parsed = parseManifestCandidate(body, platformKey, allowedDownloadPrefix);
      if (parsed === 'legacy') {
        legacyBody = body;
      } else if (parsed) {
        sawValidManifestResponse = true;
        candidates.push(parsed);
      } else {
        // Valid manifest response with no artifact for this platform (e.g. Windows-only rolling build).
        sawValidManifestResponse = true;
      }
    } catch {
      sawError = true;
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => compareCandidates(b, a));
    const best = candidates[0]!;
    const current: DesktopBuildInfo = {
      version: currentVersion,
      ...(currentCommit ? { commit: currentCommit } : {}),
      ...(currentBuiltAt ? { builtAt: currentBuiltAt } : {}),
    };
    if (isCandidateNewer(current, best)) {
      const canInstall = canAutoInstallUpdate({
        platform,
        artifact: best.artifact,
        isPackaged,
        isPortable,
      });
      return {
        status: 'available',
        currentVersion,
        ...(currentCommit ? { currentCommit } : {}),
        latestVersion: best.version,
        ...(best.commit ? { latestCommit: best.commit } : {}),
        ...(best.builtAt ? { builtAt: best.builtAt } : {}),
        releaseUrl: best.releaseUrl,
        canInstall,
        ...(best.artifact ? { artifact: best.artifact } : {}),
      };
    }
    return {
      status: 'up-to-date',
      currentVersion,
      ...(currentCommit ? { currentCommit } : {}),
      latestVersion: best.version,
      ...(best.commit ? { latestCommit: best.commit } : {}),
    };
  }

  if (legacyBody !== undefined) {
    return evaluateLegacyRelease(legacyBody, currentVersion, currentCommit);
  }

  if (sawValidManifestResponse) {
    return {
      status: 'up-to-date',
      currentVersion,
      ...(currentCommit ? { currentCommit } : {}),
      latestVersion: currentVersion,
      ...(currentCommit ? { latestCommit: currentCommit } : {}),
    };
  }

  if (all404) {
    try {
      const res = await fetchFn(options.apiUrl ?? DEFAULT_RELEASES_API, { headers });
      if (res.status === 404) {
        return {
          status: 'up-to-date',
          currentVersion,
          ...(currentCommit ? { currentCommit } : {}),
          latestVersion: currentVersion,
          ...(currentCommit ? { latestCommit: currentCommit } : {}),
        };
      }
      if (!res.ok) {
        return {
          status: 'error',
          currentVersion,
          ...(currentCommit ? { currentCommit } : {}),
          message: t('desktop.settings.updateFailed'),
        };
      }
      return evaluateLegacyRelease(await res.json(), currentVersion, currentCommit);
    } catch {
      return {
        status: 'error',
        currentVersion,
        ...(currentCommit ? { currentCommit } : {}),
        message: t('desktop.settings.updateFailed'),
      };
    }
  }

  if (sawError) {
    return {
      status: 'error',
      currentVersion,
      ...(currentCommit ? { currentCommit } : {}),
      message: t('desktop.settings.updateFailed'),
    };
  }

  return {
    status: 'up-to-date',
    currentVersion,
    ...(currentCommit ? { currentCommit } : {}),
    latestVersion: currentVersion,
    ...(currentCommit ? { latestCommit: currentCommit } : {}),
  };
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function pruneOldInstallers(downloadDir: string, keepName: string): void {
  try {
    for (const entry of readdirSync(downloadDir)) {
      if (entry === keepName) continue;
      rmSync(join(downloadDir, entry), { force: true });
    }
  } catch {
    // Non-fatal cleanup.
  }
}

export interface DownloadDesktopUpdateOptions {
  downloadDir?: string;
  currentVersion?: string;
  allowedDownloadPrefix?: string;
  fetch?: ReleasesFetchLike;
  ghDownloadStream?: GhStreamDownloader | undefined;
  signal?: AbortSignal;
  onProgress?: (progress: DesktopUpdateProgress) => void;
}

export async function downloadDesktopUpdate(
  artifact: DesktopUpdateArtifact,
  options: DownloadDesktopUpdateOptions = {},
): Promise<{ installerPath: string; cached: boolean }> {
  const verified = validateUpdateArtifact(
    artifact,
    options.allowedDownloadPrefix ?? ALLOWED_DOWNLOAD_PREFIX,
  );
  if (!verified) {
    throw new Error(t('desktop.settings.updateDownloadFailed'));
  }

  const downloadDir = options.downloadDir ?? join(tmpdir(), 'quokka-updates');
  mkdirSync(downloadDir, { recursive: true });
  const targetName = `${verified.sha256.slice(0, 12)}-${basename(verified.filename)}`;
  const dest = join(downloadDir, targetName);

  if (existsSync(dest)) {
    try {
      const sizeOk = verified.size === undefined || statSync(dest).size === verified.size;
      if (sizeOk) {
        options.onProgress?.({ phase: 'verifying' });
        const existingHash = await sha256File(dest);
        if (existingHash === verified.sha256) {
          pruneOldInstallers(downloadDir, targetName);
          return { installerPath: dest, cached: true };
        }
      }
    } catch {
      // Re-download corrupted cache file below.
    }
    rmSync(dest, { force: true });
  }

  const fetchFn: ReleasesFetchLike =
    options.fetch ?? ((url, init) => fetch(url, init) as Promise<FetchResponseLike>);
  const ghDownloadStream: GhStreamDownloader | undefined =
    options.ghDownloadStream !== undefined
      ? options.ghDownloadStream
      : options.fetch
        ? undefined
        : streamDownloadWithGh;
  const res = await fetchFn(verified.url, {
    headers: {
      'user-agent': `quokka-desktop/${options.currentVersion ?? '0.1.0'}`,
    },
    ...(options.signal ? { signal: options.signal } : {}),
  });

  let ghFallback: GhDownloadStream | undefined;
  if (!res.ok) {
    if ((res.status === 404 || res.status === 401 || res.status === 403) && ghDownloadStream) {
      const parsedUrl = parseGitHubReleaseDownloadUrl(verified.url);
      if (parsedUrl) {
        ghFallback = ghDownloadStream(
          parsedUrl.repo,
          parsedUrl.tag,
          parsedUrl.asset,
          options.signal,
        );
      }
    }
    if (!ghFallback) {
      throw new Error(t('desktop.settings.updateDownloadFailed'));
    }
  }

  const headerLen = Number(res.ok ? (res.headers?.get('content-length') ?? '') : '');
  const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : verified.size;

  const tmpPath = join(downloadDir, `${targetName}.tmp-${randomUUID()}`);
  const hash = createHash('sha256');
  let receivedBytes = 0;
  let lastPercent = -1;
  let lastReportAt = 0;

  const emitDownloadProgress = (force = false) => {
    const percent =
      totalBytes && totalBytes > 0
        ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100))
        : undefined;
    const now = Date.now();
    if (!force && percent === lastPercent && now - lastReportAt < 120) return;
    lastPercent = percent ?? lastPercent;
    lastReportAt = now;
    options.onProgress?.({
      phase: 'downloading',
      receivedBytes,
      ...(totalBytes !== undefined ? { totalBytes } : {}),
      ...(percent !== undefined ? { percent } : {}),
    });
  };

  try {
    emitDownloadProgress(true);
    const out = createWriteStream(tmpPath);
    const writeChunk = async (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      receivedBytes += chunk.byteLength;
      if (receivedBytes > MAX_INSTALLER_BYTES) {
        throw new Error(t('desktop.settings.updateChecksumMismatch'));
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
      emitDownloadProgress();
    };
    try {
      if (ghFallback) {
        for await (const rawChunk of ghFallback.stream) {
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          await writeChunk(buf);
        }
        await ghFallback.done;
      } else if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          await writeChunk(value);
        }
      } else if (res.arrayBuffer) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > MAX_INSTALLER_BYTES) {
          throw new Error(t('desktop.settings.updateChecksumMismatch'));
        }
        await writeChunk(buf);
        emitDownloadProgress(true);
      } else {
        throw new Error(t('desktop.settings.updateDownloadFailed'));
      }

      await new Promise<void>((resolve, reject) => {
        out.once('finish', resolve);
        out.once('error', reject);
        out.end();
      });
    } catch (err) {
      out.destroy();
      if (ghFallback) {
        ghFallback.stream.destroy();
        void ghFallback.done.catch(() => {});
      }
      throw err;
    }

    emitDownloadProgress(true);
    options.onProgress?.({ phase: 'verifying' });
    const actualHash = hash.digest('hex');
    if (
      receivedBytes === 0 ||
      (verified.size !== undefined && receivedBytes !== verified.size) ||
      actualHash !== verified.sha256
    ) {
      throw new Error(t('desktop.settings.updateChecksumMismatch'));
    }

    rmSync(dest, { force: true });
    renameSync(tmpPath, dest);
    pruneOldInstallers(downloadDir, targetName);
    return { installerPath: dest, cached: false };
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export type SpawnInstallerLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => { unref(): void };

export function launchWindowsNsisInstaller(
  installerPath: string,
  spawnFn: SpawnInstallerLike = (cmd, args, opts) => spawn(cmd, [...args], opts),
): void {
  if (!installerPath.toLowerCase().endsWith('.exe') || !existsSync(installerPath)) {
    throw new Error(t('desktop.settings.updateLaunchFailed'));
  }
  const child = spawnFn(installerPath, WINDOWS_NSIS_UPDATE_ARGS, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}
