// Self-hosted Expo Updates Protocol v1 server for Quokka Mobile.
// Serves exported JS bundles and assets directly from the user's own Quokka daemon over their
// existing authenticated HTTPS (or dev loopback) connection — no Expo cloud account required.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const GITHUB_RELEASE_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases\/download\/([^/]+)$/;

export const DEFAULT_MOBILE_UPDATES_DIR = fileURLToPath(
  new URL('../../../mobile/dist', import.meta.url),
);
export const DEFAULT_MOBILE_OTA_BASE_URL =
  'https://github.com/ginkolic/quokka/releases/download/mobile-ota-latest';
const SYNC_INTERVAL_MS = 5 * 60_000;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const PROTOCOL_HEADERS = {
  'expo-protocol-version': '1',
  'expo-sfv-version': '0',
  'cache-control': 'private, max-age=0',
} as const;

interface ExportAsset {
  path: string;
  ext: string;
}

interface ExportPlatformMetadata {
  bundle: string;
  assets?: ExportAsset[];
}

interface ExportMetadata {
  fileMetadata?: Partial<Record<'android' | 'ios', ExportPlatformMetadata>>;
}

interface RuntimeStamp {
  runtimeVersion?: string;
  createdAt?: string;
}

const MIME: Record<string, string> = {
  '.js': 'application/javascript',
  '.hbc': 'application/javascript',
  '.bundle': 'application/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

function mimeOf(filePath: string, extHint?: string): string {
  const ext = (
    extHint ? (extHint.startsWith('.') ? extHint : `.${extHint}`) : extname(filePath)
  ).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

function sha256Base64Url(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('base64url');
}

function md5Hex(buf: Buffer): string {
  return createHash('md5').update(buf).digest('hex');
}

/** Deterministic canonical lowercase UUID derived from SHA-256 of the bundle bytes. */
function bundleUuid(buf: Buffer): string {
  const hex = createHash('sha256').update(buf).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function normalizeRel(rel: string): string {
  return rel.replaceAll('\\', '/');
}

function safeResolve(root: string, rel: string): string | undefined {
  const norm = normalizeRel(rel);
  if (!norm || norm.includes('\0') || norm.startsWith('/') || norm.startsWith('..'))
    return undefined;
  const base = resolve(root);
  const full = resolve(base, norm);
  if (full !== base && !full.startsWith(base + sep)) return undefined;
  return full;
}

function bundleTimestamp(dir: string): number {
  const stampPath = resolve(dir, 'runtime.json');
  if (existsSync(stampPath)) {
    try {
      const parsed = JSON.parse(readFileSync(stampPath, 'utf8')) as RuntimeStamp;
      const ms = parsed.createdAt ? Date.parse(parsed.createdAt) : NaN;
      if (Number.isFinite(ms)) return ms;
    } catch {
      // Fall back to metadata.json mtime.
    }
  }
  try {
    return statSync(resolve(dir, 'metadata.json')).mtimeMs;
  } catch {
    return 0;
  }
}

/** Pick the newest valid export directory among candidates (so local exports or newer OTA syncs win). */
function pickUpdatesDir(candidates: (string | undefined)[]): string | undefined {
  let bestDir: string | undefined;
  let bestTime = -1;
  for (const dir of candidates) {
    if (!dir) continue;
    const full = resolve(dir);
    if (!existsSync(resolve(full, 'metadata.json'))) continue;
    const ts = bundleTimestamp(full);
    if (bestDir === undefined || ts > bestTime) {
      bestDir = full;
      bestTime = ts;
    }
  }
  return bestDir;
}

/** Parse PAX extended header records to recover long paths (`path=...`). */
function parsePaxPath(buf: Buffer): string | undefined {
  const text = buf.toString('utf8');
  for (const line of text.split('\n')) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const kv = line.slice(space + 1);
    if (kv.startsWith('path=')) return kv.slice(5);
  }
  return undefined;
}

/**
 * Extract a gzipped ustar archive into `destDir` in pure Node.
 * Only regular files and directories are extracted; symlinks, hardlinks and path escapes are rejected.
 */
export function extractUstarGz(gzBytes: Buffer, destDir: string): void {
  const tar = gunzipSync(gzBytes);
  mkdirSync(destDir, { recursive: true });
  let offset = 0;
  let paxPath: string | undefined;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeOct = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeOct ? parseInt(sizeOct, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    if (!Number.isFinite(size) || size < 0 || offset + size > tar.length) {
      throw new Error('Invalid tar archive');
    }
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      paxPath = parsePaxPath(content);
      continue;
    }
    const combined = paxPath ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = undefined;
    const rel = combined.replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (!rel || rel === '.') continue;

    if (typeFlag === '5') {
      const dirPath = safeResolve(destDir, rel);
      if (!dirPath) throw new Error(`Unsafe tar directory path: ${rel}`);
      mkdirSync(dirPath, { recursive: true });
      continue;
    }
    if (typeFlag !== '0' && typeFlag !== '\0') continue;

    const filePath = safeResolve(destDir, rel);
    if (!filePath) throw new Error(`Unsafe tar file path: ${rel}`);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }
}

interface ReleaseOtaManifest {
  sha256?: string;
  archive?: string;
}

export type GhReleaseDownloader = (
  repo: string,
  tag: string,
  asset: string,
) => Promise<Buffer | undefined>;

async function downloadWithGh(
  repo: string,
  tag: string,
  asset: string,
): Promise<Buffer | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      ['release', 'download', tag, '--repo', repo, '--pattern', asset, '--output', '-'],
      {
        encoding: 'buffer',
        maxBuffer: MAX_ARCHIVE_BYTES + 1024,
        timeout: 30_000,
        windowsHide: true,
      },
    );
    return stdout.byteLength > 0 ? stdout : undefined;
  } catch {
    return undefined;
  }
}

export class MobileUpdatesSync {
  private readonly targetDir: string;
  private readonly baseUrl: string;
  private readonly minIntervalMs: number;
  private readonly ghDownload: GhReleaseDownloader;
  private readonly fetchImpl: typeof fetch;
  private lastCheckedAt = 0;
  private inFlight: Promise<boolean> | undefined;

  constructor(options: {
    targetDir: string;
    baseUrl?: string;
    minIntervalMs?: number;
    ghDownload?: GhReleaseDownloader;
    fetchImpl?: typeof fetch;
  }) {
    this.targetDir = resolve(options.targetDir);
    this.baseUrl = (options.baseUrl ?? DEFAULT_MOBILE_OTA_BASE_URL).replace(/\/+$/, '');
    this.minIntervalMs = options.minIntervalMs ?? SYNC_INTERVAL_MS;
    this.ghDownload = options.ghDownload ?? downloadWithGh;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Check GitHub Release for a newer OTA bundle, verify SHA-256, and extract atomically. */
  sync(force = false): Promise<boolean> {
    if (!force && Date.now() - this.lastCheckedAt < this.minIntervalMs) {
      return Promise.resolve(false);
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run()
      .catch(() => false)
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private async fetchAsset(
    name: string,
    timeoutMs: number,
  ): Promise<{ bytes: Buffer; viaGh: boolean } | undefined> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/${name}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        return { bytes: Buffer.from(await res.arrayBuffer()), viaGh: false };
      }
    } catch {
      // Fall through to gh CLI for private repos or proxy-only environments.
    }
    const ghMatch = GITHUB_RELEASE_RE.exec(this.baseUrl);
    if (!ghMatch) return undefined;
    const bytes = await this.ghDownload(ghMatch[1]!, ghMatch[2]!, name);
    return bytes ? { bytes, viaGh: true } : undefined;
  }

  private async run(): Promise<boolean> {
    this.lastCheckedAt = Date.now();
    const manifestHit = await this.fetchAsset('mobile-ota-manifest.json', 10_000);
    if (!manifestHit) return false;
    const manifest = JSON.parse(manifestHit.bytes.toString('utf8')) as ReleaseOtaManifest;
    const sha256 = manifest.sha256?.toLowerCase();
    const archive = manifest.archive;
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return false;
    if (!archive || !/^[\w.-]+\.tar\.gz$/.test(archive)) return false;

    const stampFile = resolve(this.targetDir, '.synced-sha256');
    if (existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === sha256) {
      return false;
    }

    let bytes: Buffer | undefined;
    if (manifestHit.viaGh) {
      const ghMatch = GITHUB_RELEASE_RE.exec(this.baseUrl);
      if (ghMatch) bytes = await this.ghDownload(ghMatch[1]!, ghMatch[2]!, archive);
    } else {
      const archiveHit = await this.fetchAsset(archive, 30_000);
      bytes = archiveHit?.bytes;
    }
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) return false;

    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== sha256) return false;

    const staging = `${this.targetDir}.staging-${Date.now()}`;
    const backup = `${this.targetDir}.old-${Date.now()}`;
    try {
      extractUstarGz(bytes, staging);
      if (!existsSync(resolve(staging, 'metadata.json'))) {
        rmSync(staging, { recursive: true, force: true });
        return false;
      }
      writeFileSync(resolve(staging, '.synced-sha256'), `${sha256}\n`);
      mkdirSync(dirname(this.targetDir), { recursive: true });
      if (existsSync(this.targetDir)) renameSync(this.targetDir, backup);
      renameSync(staging, this.targetDir);
      rmSync(backup, { recursive: true, force: true });
      return true;
    } catch {
      rmSync(staging, { recursive: true, force: true });
      if (!existsSync(this.targetDir) && existsSync(backup)) renameSync(backup, this.targetDir);
      return false;
    }
  }
}

function noUpdate(res: ServerResponse): void {
  res.writeHead(204, PROTOCOL_HEADERS).end();
}

export interface MobileUpdatesOptions {
  /** Candidate directories searched in order for an `expo export` output (`metadata.json`). */
  dirs?: (string | undefined)[] | undefined;
  /** Optional release syncer checked lazily on manifest requests. */
  sync?: MobileUpdatesSync | undefined;
}

export async function serveMobileUpdates(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
  origin: string,
  options?: MobileUpdatesOptions,
): Promise<void> {
  if (req.method !== 'GET') {
    res.writeHead(405).end();
    return;
  }
  if (path === '/mobile-updates/manifest' && options?.sync) {
    await options.sync.sync();
  }
  const dir = pickUpdatesDir(options?.dirs ?? [DEFAULT_MOBILE_UPDATES_DIR]);

  if (path === '/mobile-updates/manifest') {
    const platformHeader = req.headers['expo-platform'];
    const platform =
      typeof platformHeader === 'string' &&
      (platformHeader === 'android' || platformHeader === 'ios')
        ? platformHeader
        : undefined;
    if (!platform) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message: 'Missing or invalid expo-platform header' }));
      return;
    }
    if (!dir) return noUpdate(res);

    let metadata: ExportMetadata;
    try {
      metadata = JSON.parse(readFileSync(resolve(dir, 'metadata.json'), 'utf8')) as ExportMetadata;
    } catch {
      return noUpdate(res);
    }
    const plat = metadata.fileMetadata?.[platform];
    if (!plat?.bundle) return noUpdate(res);

    // If the export stamped a runtimeVersion, require it to match the requesting binary.
    let stamp: RuntimeStamp | undefined;
    const stampPath = resolve(dir, 'runtime.json');
    if (existsSync(stampPath)) {
      try {
        stamp = JSON.parse(readFileSync(stampPath, 'utf8')) as RuntimeStamp;
      } catch {
        stamp = undefined;
      }
    }
    const requestedRuntime =
      typeof req.headers['expo-runtime-version'] === 'string'
        ? req.headers['expo-runtime-version']
        : undefined;
    const runtimeVersion = stamp?.runtimeVersion ?? requestedRuntime ?? '0.1.0';
    if (stamp?.runtimeVersion && requestedRuntime && stamp.runtimeVersion !== requestedRuntime) {
      return noUpdate(res);
    }

    const bundlePath = safeResolve(dir, plat.bundle);
    if (!bundlePath || !existsSync(bundlePath)) return noUpdate(res);
    const bundleBytes = readFileSync(bundlePath);
    const createdAt = stamp?.createdAt ?? statSync(bundlePath).mtime.toISOString();

    const assets = (plat.assets ?? []).flatMap((asset) => {
      const rel = normalizeRel(asset.path);
      const full = safeResolve(dir, rel);
      if (!full || !existsSync(full)) return [];
      const bytes = readFileSync(full);
      const ext = asset.ext.startsWith('.') ? asset.ext : `.${asset.ext}`;
      return [
        {
          hash: sha256Base64Url(bytes),
          key: md5Hex(bytes),
          fileExtension: ext,
          contentType: mimeOf(full, ext),
          url: `${origin}/api/mobile-updates/assets?path=${encodeURIComponent(rel)}&ext=${encodeURIComponent(ext)}`,
        },
      ];
    });

    const bundleRel = normalizeRel(plat.bundle);
    const manifest = {
      id: bundleUuid(bundleBytes),
      createdAt,
      runtimeVersion,
      launchAsset: {
        hash: sha256Base64Url(bundleBytes),
        key: md5Hex(bundleBytes),
        fileExtension: '.bundle',
        contentType: 'application/javascript',
        url: `${origin}/api/mobile-updates/assets?path=${encodeURIComponent(bundleRel)}&ext=.bundle`,
      },
      assets,
      metadata: {},
      extra: {
        expoClient: {
          name: 'Quokka',
          slug: 'quokka',
          version: runtimeVersion,
        },
      },
    };

    res.writeHead(200, {
      ...PROTOCOL_HEADERS,
      'content-type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify(manifest));
    return;
  }

  if (path === '/mobile-updates/assets') {
    if (!dir) {
      res.writeHead(404).end();
      return;
    }
    const rel = url.searchParams.get('path') ?? '';
    const extHint = url.searchParams.get('ext') ?? undefined;
    const full = safeResolve(dir, rel);
    if (!full || !existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const bytes = readFileSync(full);
    res.writeHead(200, {
      'content-type': mimeOf(full, extHint),
      'content-length': String(bytes.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
    });
    res.end(bytes);
    return;
  }

  res.writeHead(404).end();
}
