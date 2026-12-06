// Read-only parser for the user's ~/.ssh/config host aliases and strict input validation for SSH
// connection parameters. Never reads private keys or modifies SSH configuration.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const MAX_INCLUDE_DEPTH = 4;
const MAX_HOSTS = 100;

/** OpenSSH destination characters allowed in a host alias or user@host expression. */
const SAFE_HOST_RE = /^[A-Za-z0-9._@:[\]-]{1,253}$/;

/**
 * Validate a user-supplied SSH destination (`alias` or `user@host`). Rejects whitespace, control
 * characters, shell metacharacters, and leading `-` so it can never be parsed as an ssh option.
 */
export function validateSshHost(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-')) return undefined;
  if (!SAFE_HOST_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Validate a TCP port (1..65535 integer). Returns undefined when invalid. */
export function validatePort(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,5}$/.test(trimmed)) return undefined;
    const n = Number(trimmed);
    return n >= 1 && n <= 65535 ? n : undefined;
  }
  return undefined;
}

/** Strip inline comments and split an OpenSSH config directive line into tokens. */
function splitDirective(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return [];
  // Strip comments outside quotes.
  let clean = '';
  let inQuote = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (ch === '#' && !inQuote) break;
    clean += ch;
  }
  // OpenSSH allows `Key=Value` or whitespace-separated `Key Value`.
  return clean
    .trim()
    .split(/[\s=]+/)
    .filter(Boolean);
}

function expandTilde(filePath: string, home: string): string {
  if (filePath === '~') return home;
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(home, filePath.slice(2));
  }
  return filePath;
}

function collectHostsFromFile(
  filePath: string,
  sshDir: string,
  home: string,
  depth: number,
  visited: Set<string>,
  seen: Set<string>,
  hosts: string[],
): void {
  if (depth > MAX_INCLUDE_DEPTH || hosts.length >= MAX_HOSTS) return;
  const abs = resolve(filePath);
  if (visited.has(abs)) return;
  visited.add(abs);
  let text: string;
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > 512 * 1024) return;
    text = readFileSync(abs, 'utf8');
  } catch {
    return;
  }

  for (const rawLine of text.split(/\r?\n/)) {
    if (hosts.length >= MAX_HOSTS) break;
    const tokens = splitDirective(rawLine);
    if (tokens.length < 2) continue;
    const keyword = tokens[0]!.toLowerCase();
    if (keyword === 'include') {
      for (const pattern of tokens.slice(1)) {
        // Skip glob patterns here to stay zero-dependency and fast; concrete file includes resolve.
        if (pattern.includes('*') || pattern.includes('?')) continue;
        const expanded = expandTilde(pattern, home);
        const candidate = isAbsolute(expanded)
          ? expanded
          : existsSync(join(sshDir, expanded))
            ? join(sshDir, expanded)
            : join(dirname(abs), expanded);
        collectHostsFromFile(candidate, sshDir, home, depth + 1, visited, seen, hosts);
      }
      continue;
    }
    if (keyword === 'host') {
      for (const entry of tokens.slice(1)) {
        if (hosts.length >= MAX_HOSTS) break;
        if (entry.includes('*') || entry.includes('?') || entry.startsWith('!')) continue;
        const valid = validateSshHost(entry);
        if (!valid || seen.has(valid)) continue;
        seen.add(valid);
        hosts.push(valid);
      }
    }
  }
}

/**
 * List concrete `Host` aliases defined in the user's `~/.ssh/config` (preserving file order,
 * skipping wildcards and negated patterns). Returns an empty list if the file is missing.
 */
export function listSshConfigHosts(options?: { configPath?: string; homeDir?: string }): string[] {
  const home = options?.homeDir ?? homedir();
  const configPath = options?.configPath ?? join(home, '.ssh', 'config');
  const sshDir = dirname(configPath);
  const hosts: string[] = [];
  collectHostsFromFile(configPath, sshDir, home, 0, new Set(), new Set(), hosts);
  return hosts;
}
