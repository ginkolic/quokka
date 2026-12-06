// Downloads the pinned Electron binary on demand so regular `pnpm install` / `pnpm check` stays
// lightweight. Respects HTTPS_PROXY / HTTP_PROXY and enables @electron/get proxy support when set.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const electronDir = dirname(require.resolve('electron/package.json'));

function installedBinary() {
  const pathFile = join(electronDir, 'path.txt');
  if (!existsSync(pathFile)) return undefined;
  const rel = readFileSync(pathFile, 'utf8').trim();
  if (!rel) return undefined;
  const bin = join(electronDir, 'dist', rel);
  return existsSync(bin) ? bin : undefined;
}

/** Detect Windows user proxy when no proxy env var is explicitly set. */
function windowsSystemProxy() {
  if (process.platform !== 'win32') return undefined;
  const result = spawnSync(
    'reg',
    [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v',
      'ProxyEnable',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 2000 },
  );
  if (result.status !== 0 || !/0x1\b/i.test(result.stdout)) return undefined;
  const server = spawnSync(
    'reg',
    [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v',
      'ProxyServer',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 2000 },
  );
  if (server.status !== 0) return undefined;
  const match = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(server.stdout);
  const raw = match?.[1]?.trim();
  if (!raw) return undefined;
  return /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
}

export function ensureElectron() {
  const existing = installedBinary();
  if (existing) return existing;

  const env = { ...process.env };
  const proxy =
    env['HTTPS_PROXY'] ||
    env['https_proxy'] ||
    env['HTTP_PROXY'] ||
    env['http_proxy'] ||
    windowsSystemProxy();
  if (proxy) {
    env['HTTPS_PROXY'] ??= proxy;
    env['HTTP_PROXY'] ??= proxy;
    env['GLOBAL_AGENT_HTTPS_PROXY'] ??= proxy;
    env['ELECTRON_GET_USE_PROXY'] ??= 'true';
  }

  console.error('[desktop] downloading Electron binary...');
  const install = spawnSync(process.execPath, [join(electronDir, 'install.js')], {
    stdio: 'inherit',
    env,
  });
  if (install.status !== 0) {
    throw new Error(`Electron download failed (exit ${install.status ?? 'unknown'})`);
  }
  const bin = installedBinary();
  if (!bin) throw new Error('Electron binary missing after install');
  return bin;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(ensureElectron());
}
