// The state directory: everything the daemon keeps, in one folder that backup and restore move as a
// whole. Paths come from here only.
// defaultStateDir is ported from ginkolic/devbot@24976df src/platform/state.ts; the layout is new.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { t } from '@quokka/strings';
import type { BackupLayout } from './backup-format.ts';
import { ledgerSnapshot } from './ledger.ts';
import { writeSecret } from './secret-file.ts';
import { UserError } from '../shared/errors.ts';

/** Default state directory under the user's home folder. */
export function defaultStateDir(): string {
  return join(homedir(), '.quokka');
}

export interface StatePaths {
  root: string;
  /** Settings people may edit by hand. No secrets. */
  config: string;
  /** The SQLite ledger: tasks, Needs you, approvals and the audit trail. */
  ledger: string;
  /** Owner-only; never backed up. */
  secrets: string;
  /** Authenticates `stop` to the running daemon. */
  stopToken: string;
  /** Authenticates clients to the daemon's API. */
  apiToken: string;
  /** Workers' isolated workspaces; backed up only when asked. */
  workspaces: string;
  /** Conversation image attachments; backed up alongside the ledger. */
  attachments: string;
  /** Managed declarative and user-installed skills; backed up alongside the ledger. */
  skills: string;
  /** Local copies of GitHub repositories for tasks; never backed up, cloned again when needed. */
  repos: string;
  logs: string;
  /** Local interaction traces (JSONL spans, optional payloads and worker wire logs). */
  traces: string;
}

export function statePaths(root: string): StatePaths {
  const abs = resolve(root);
  return {
    root: abs,
    config: join(abs, 'config.toml'),
    ledger: join(abs, 'ledger.sqlite'),
    secrets: join(abs, 'secrets'),
    stopToken: join(abs, 'secrets', 'stop-token'),
    apiToken: join(abs, 'secrets', 'api-token'),
    workspaces: join(abs, 'workspaces'),
    attachments: join(abs, 'attachments'),
    skills: join(abs, 'skills'),
    repos: join(abs, 'repos'),
    logs: join(abs, 'logs'),
    traces: join(abs, 'logs', 'traces'),
  };
}

/** What a backup of the state directory holds. */
export const STATE_LAYOUT: BackupLayout = {
  files: ['config.toml', 'ledger.sqlite'],
  dirs: ['attachments', 'skills'],
  optional: ['workspaces'],
  required: [],
  excluded: ['secrets', 'logs', 'repos', 'sessions', 'runtime'],
  // The daemon may be writing it, so it is copied from a consistent snapshot.
  snapshots: { 'ledger.sqlite': ledgerSnapshot },
  secrets: 'secrets',
};

const TOKEN = /^[\w-]{43}$/;

/** The stop token, created on first start. A malformed one fails closed rather than being replaced. */
export function ensureStopToken(paths: StatePaths): string {
  return ensureToken(paths.stopToken, () => t('state.stopTokenUnreadable'));
}

export function readStopToken(paths: StatePaths): string {
  return readToken(paths.stopToken, () => t('state.stopTokenUnreadable'));
}

/** The API token, created on first start, like the stop token. */
export function ensureApiToken(paths: StatePaths): string {
  return ensureToken(paths.apiToken, () => t('state.apiTokenUnreadable'));
}

export function readApiToken(paths: StatePaths): string {
  return readToken(paths.apiToken, () => t('state.apiTokenUnreadable'));
}

function ensureToken(path: string, unreadable: () => string): string {
  try {
    return readToken(path, unreadable);
  } catch (err) {
    if ((err as { cause?: NodeJS.ErrnoException }).cause?.code !== 'ENOENT') throw err;
  }
  writeSecret(path, randomBytes(32).toString('base64url') + '\n');
  return readToken(path, unreadable);
}

function readToken(path: string, unreadable: () => string): string {
  let token: string;
  try {
    token = readFileSync(path, 'utf8').trim();
  } catch (err) {
    throw new UserError(unreadable(), { cause: err });
  }
  if (!TOKEN.test(token)) throw new UserError(unreadable());
  return token;
}
