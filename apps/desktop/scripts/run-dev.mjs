// Launches Electron against apps/desktop/dist/ in development.
import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureElectron } from './ensure-electron.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bin = ensureElectron();
const child = spawn(bin, [root, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_ENABLE_LOGGING: process.env['ELECTRON_ENABLE_LOGGING'] ?? '1',
  },
});

child.on('exit', (code) => process.exit(code ?? 0));
