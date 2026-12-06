// Bundles the Electron main process, sandboxed preload, and the utilityProcess daemon entry into
// apps/desktop/dist/. Keeps native/asset-heavy sandbox packages external so they resolve from real
// files on disk rather than inside an ASAR archive.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(root));
const distDir = join(root, 'dist');
const daemonDistDir = join(distDir, 'daemon');

function resolveBuildVersion() {
  const override = process.env['QUOKKA_DESKTOP_VERSION']?.trim().replace(/^v/, '');
  if (override && /^\d+\.\d+\.\d+/.test(override)) return override;
  const desktopPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return desktopPkg.version === '0.0.0' ? '0.1.0' : desktopPkg.version;
}

function resolveGitCommit() {
  const fromEnv = process.env['GITHUB_SHA']?.trim();
  if (fromEnv && /^[0-9a-f]{7,40}$/i.test(fromEnv)) return fromEnv.toLowerCase();
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(out)) return out.toLowerCase();
  } catch {
    // Git metadata unavailable (e.g. source tarball build).
  }
  return undefined;
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(daemonDistDir, 'catalog'), { recursive: true });
mkdirSync(join(distDir, 'assets'), { recursive: true });

// Provide CJS globals (`require`, `__filename`, `__dirname`) for ESM bundles that wrap CJS
// transitive dependencies such as @larksuiteoapi/node-sdk.
const cjsShimBanner = [
  "import { createRequire as __quokkaCreateRequire } from 'node:module';",
  "import { dirname as __quokkaDirname } from 'node:path';",
  "import { fileURLToPath as __quokkaFileURLToPath } from 'node:url';",
  'const require = __quokkaCreateRequire(import.meta.url);',
  'const __filename = __quokkaFileURLToPath(import.meta.url);',
  'const __dirname = __quokkaDirname(__filename);',
  '',
].join('\n');

await Promise.all([
  esbuild.build({
    entryPoints: [join(root, 'src', 'main.ts')],
    outfile: join(distDir, 'main.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: true,
    external: ['electron'],
  }),
  esbuild.build({
    entryPoints: [join(root, 'src', 'preload.ts')],
    outfile: join(distDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    sourcemap: true,
    external: ['electron'],
  }),
  esbuild.build({
    entryPoints: { daemon: join(root, 'src', 'daemon-entry.ts') },
    outdir: daemonDistDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: true,
    banner: { js: cjsShimBanner },
    external: [
      'electron',
      '@microsoft/mxc-sdk',
      '@microsoft/mxc-sdk/*',
      '@anthropic-ai/sandbox-runtime',
    ],
  }),
]);

copyFileSync(
  join(repoRoot, 'apps', 'daemon', 'catalog', 'official.json'),
  join(daemonDistDir, 'catalog', 'official.json'),
);
copyFileSync(join(root, 'assets', 'icon.png'), join(distDir, 'assets', 'icon.png'));
copyFileSync(
  join(root, 'assets', 'monochrome-icon.png'),
  join(distDir, 'assets', 'monochrome-icon.png'),
);

const buildInfo = {
  version: resolveBuildVersion(),
  ...(resolveGitCommit() ? { commit: resolveGitCommit() } : {}),
  builtAt: new Date().toISOString(),
};
writeFileSync(join(distDir, 'build-info.json'), JSON.stringify(buildInfo, null, 2) + '\n');
