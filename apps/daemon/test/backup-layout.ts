// A backup layout shaped like DevBot's state directory, so its backup and restore tests carry over.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupLayout } from '../src/platform/backup-format.ts';

export const LAYOUT: BackupLayout = {
  files: ['config.toml', 'providers.toml', 'usage.json', 'ledger.sqlite'],
  dirs: ['bots'],
  optional: ['workspaces'],
  required: ['bots'],
  excluded: ['secrets', 'worktrees', 'trash', 'device-id'],
  snapshots: { 'ledger.sqlite': (path) => (existsSync(path) ? readFileSync(path) : undefined) },
  secrets: 'secrets',
};

/** The paths of a state directory in that layout. */
export function statePaths(root: string) {
  return {
    root,
    config: join(root, 'config.toml'),
    providers: join(root, 'providers.toml'),
    usage: join(root, 'usage.json'),
    ledger: join(root, 'ledger.sqlite'),
    auth: join(root, 'secrets', 'auth.json'),
    deviceId: join(root, 'device-id'),
    bots: join(root, 'bots'),
    workspaces: join(root, 'workspaces'),
    worktrees: join(root, 'worktrees'),
    trash: join(root, 'trash'),
  };
}
