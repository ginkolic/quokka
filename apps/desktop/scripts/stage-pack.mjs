// Prepares a clean, symlink-free staging tree under apps/desktop/dist/stage/ for electron-builder:
//   dist/stage/app/         -> packaged into app.asar (main.mjs, preload.cjs, assets/, package.json)
//   dist/stage/resources/   -> copied as real files under process.resourcesPath:
//     web/                  -> built @quokka/web static assets
//     daemon/               -> bundled daemon.mjs, catalog/official.json, and flattened external
//                              sandbox packages (@anthropic-ai/sandbox-runtime, @microsoft/mxc-sdk)
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function resolvePackageJson(pkgName, fromDir) {
  const req = createRequire(join(fromDir, 'package.json'));
  try {
    return req.resolve(`${pkgName}/package.json`);
  } catch {
    // Packages with strict `exports` (e.g. `koffi`, `commander`) omit `./package.json`.
  }
  try {
    let cur = dirname(req.resolve(pkgName));
    while (true) {
      const candidate = join(cur, 'package.json');
      if (existsSync(candidate)) {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
        if (parsed.name === pkgName) return candidate;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // Package may be ESM-only without CJS entry; walk node_modules below.
  }
  let cur = resolve(fromDir);
  while (true) {
    const candidate = join(cur, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

export function copyPackageTree(
  pkgName,
  fromDir,
  targetNodeModules,
  copied = new Set(),
  optional = false,
) {
  const pkgJsonPath = resolvePackageJson(pkgName, fromDir);
  if (!pkgJsonPath) {
    if (optional) return copied;
    throw new Error(`Failed to resolve required runtime dependency "${pkgName}" from ${fromDir}`);
  }
  const pkgDir = dirname(pkgJsonPath);
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const key = `${pkgName}@${pkgJson.version ?? ''}`;
  if (copied.has(key)) return copied;
  copied.add(key);

  const destDir = join(targetNodeModules, ...pkgName.split('/'));
  if (!existsSync(destDir)) {
    mkdirSync(dirname(destDir), { recursive: true });
    cpSync(pkgDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => !src.endsWith(`${join('', 'node_modules')}`),
    });
  }

  for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
    copyPackageTree(depName, pkgDir, targetNodeModules, copied, false);
  }
  for (const depName of Object.keys(pkgJson.optionalDependencies ?? {})) {
    copyPackageTree(depName, pkgDir, targetNodeModules, copied, true);
  }
  return copied;
}

function runStagePack() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const repoRoot = dirname(dirname(root));
  const distDir = join(root, 'dist');
  const stageDir = join(distDir, 'stage');
  const appStageDir = join(stageDir, 'app');
  const resStageDir = join(stageDir, 'resources');
  const webDistDir = join(repoRoot, 'apps', 'web', 'dist');

  if (
    !existsSync(join(distDir, 'main.mjs')) ||
    !existsSync(join(distDir, 'daemon', 'daemon.mjs'))
  ) {
    throw new Error(
      'Desktop build artifacts missing; run `pnpm --filter @quokka/desktop build` first.',
    );
  }
  if (!existsSync(join(webDistDir, 'index.html'))) {
    throw new Error('Web build artifacts missing; run `pnpm --filter @quokka/web build` first.');
  }

  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(appStageDir, { recursive: true });
  mkdirSync(join(resStageDir, 'daemon', 'node_modules'), { recursive: true });

  // 1. Minimal app.asar payload (zero node_modules — main.mjs & preload.cjs are bundled).
  const desktopPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const buildInfoPath = join(distDir, 'build-info.json');
  const existingBuildInfo = existsSync(buildInfoPath)
    ? JSON.parse(readFileSync(buildInfoPath, 'utf8'))
    : {};
  const versionOverride = process.env['QUOKKA_DESKTOP_VERSION']?.trim().replace(/^v/, '');
  const resolvedVersion =
    versionOverride && /^\d+\.\d+\.\d+/.test(versionOverride)
      ? versionOverride
      : typeof existingBuildInfo.version === 'string' && existingBuildInfo.version.length > 0
        ? existingBuildInfo.version
        : desktopPkg.version === '0.0.0'
          ? '0.1.0'
          : desktopPkg.version;

  const stageAppPkg = {
    name: 'quokka',
    productName: 'Quokka',
    version: resolvedVersion,
    description: rootPkg.description ?? 'Quokka personal assistant',
    author: 'Quokka',
    license: rootPkg.license ?? 'Apache-2.0',
    type: 'module',
    main: 'main.mjs',
  };
  writeFileSync(join(appStageDir, 'package.json'), JSON.stringify(stageAppPkg, null, 2) + '\n');
  const stageBuildInfo = {
    ...existingBuildInfo,
    version: resolvedVersion,
    builtAt:
      typeof existingBuildInfo.builtAt === 'string'
        ? existingBuildInfo.builtAt
        : new Date().toISOString(),
  };
  writeFileSync(
    join(appStageDir, 'build-info.json'),
    JSON.stringify(stageBuildInfo, null, 2) + '\n',
  );
  cpSync(join(distDir, 'main.mjs'), join(appStageDir, 'main.mjs'));
  cpSync(join(distDir, 'preload.cjs'), join(appStageDir, 'preload.cjs'));
  cpSync(join(distDir, 'assets'), join(appStageDir, 'assets'), { recursive: true });

  // 2. Built web app static files served by the daemon.
  cpSync(webDistDir, join(resStageDir, 'web'), { recursive: true });

  // 3. Bundled daemon (entry + code-split ESM chunks) + static plugin catalog + dereferenced
  //    external sandbox packages.
  for (const entry of readdirSync(join(distDir, 'daemon'))) {
    if (!entry.endsWith('.mjs')) continue;
    cpSync(join(distDir, 'daemon', entry), join(resStageDir, 'daemon', entry));
  }
  cpSync(join(distDir, 'daemon', 'catalog'), join(resStageDir, 'daemon', 'catalog'), {
    recursive: true,
  });

  const copied = new Set();
  const externalRoots = ['@anthropic-ai/sandbox-runtime'];
  if (process.platform === 'win32') {
    externalRoots.push('@microsoft/mxc-sdk');
  }
  for (const pkgName of externalRoots) {
    copyPackageTree(pkgName, root, join(resStageDir, 'daemon', 'node_modules'), copied, false);
  }

  console.log(
    `[desktop] staged app + resources (${copied.size} external runtime packages flattened)`,
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runStagePack();
}
