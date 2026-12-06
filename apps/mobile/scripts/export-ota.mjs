// Exports the Android (or requested platform) OTA bundle into apps/mobile/dist and stamps
// runtime.json so the Quokka daemon can serve it over /api/mobile-updates/manifest.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const platform = process.argv[2] || 'android';
const runtimeVersion = '0.1.0';

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
execFileSync(npx, ['expo', 'export', '--platform', platform, '--output-dir', 'dist'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

writeFileSync(
  resolve(root, 'dist', 'runtime.json'),
  JSON.stringify({ runtimeVersion, createdAt: new Date().toISOString() }, null, 2) + '\n',
);
console.log(
  `OTA bundle exported to apps/mobile/dist (platform=${platform}, runtimeVersion=${runtimeVersion})`,
);
