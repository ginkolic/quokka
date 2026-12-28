// Per-turn loopback MCP tools owned by TaskRunner (ARCHITECTURE 1 & 4):
// - `quokka_context_index`: read-only overview of daemon-materialized `.quokka/context/` (INDEX.md,
//   state.yaml, and available context files).
// - `quokka_context_read`: read-only bounded line-range slice reader strictly confined to
//   `<workspace>/.quokka/context/` via `realpathSync` containment.
// - `quokka_submit_result`: structured end-of-turn delivery receipt whose declared artifact paths
//   are mechanically verified by the host inside the task workspace sandbox.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { GatewayOwnTool } from '../mcp/gateway.ts';
import { redact } from '../shared/redact.ts';

const QFS_REL_DIR = '.quokka/context';
const INDEX_SECTION_MAX = 4_000;
const READ_DEFAULT_LIMIT = 120;
const READ_MAX_LIMIT = 400;
const READ_MAX_CHARS = 16_000;
const RECEIPT_SUMMARY_MAX = 500;
const RECEIPT_MAX_ARTIFACTS = 20;
const RECEIPT_MAX_CHECKS = 12;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;

export interface SubmittedReceiptCheck {
  name: string;
  command?: string;
  status: 'pass' | 'fail';
  note?: string;
}

export interface SubmittedTurnReceipt {
  summary: string;
  verifiedArtifacts: string[];
  rejectedArtifacts: { path: string; reason: string }[];
  checks: SubmittedReceiptCheck[];
}

export interface TurnContextToolset {
  tools: GatewayOwnTool[];
  getReceipt: () => SubmittedTurnReceipt | undefined;
}

function cleanLine(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n…[truncated]`, truncated: true };
}

function isInsideRoot(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** List regular files strictly under `rootDir` (POSIX relative paths, max depth 4). */
function listRelativeFiles(rootDir: string, maxFiles = 64): string[] {
  if (!existsSync(rootDir)) return [];
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 4 || out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (entry.isFile()) {
        try {
          if (isInsideRoot(realpathSync(full), realRoot)) {
            out.push(rel);
          }
        } catch {
          // Skip unreadable files.
        }
      }
    }
  };
  walk(rootDir, '', 0);
  return out;
}

/** Resolve and validate a relative path strictly inside `rootDir` (regular file, no symlink escape). */
function resolveContainedFile(
  rootDir: string,
  rawRelPath: string,
  options: { disallowQuokka?: boolean } = {},
): { ok: true; fullPath: string; relPath: string } | { ok: false; reason: string } {
  const normalized = rawRelPath.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) {
    return { ok: false, reason: 'path must be a non-empty relative path' };
  }
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    return { ok: false, reason: 'path traversal segments are not allowed' };
  }
  if (options.disallowQuokka && segments[0] === '.quokka') {
    return { ok: false, reason: 'internal .quokka files are not deliverable artifacts' };
  }
  if (!existsSync(rootDir)) {
    return { ok: false, reason: 'workspace directory does not exist' };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    return { ok: false, reason: 'workspace root is unreadable' };
  }
  const candidate = resolve(rootDir, ...segments);
  if (!existsSync(candidate)) {
    return { ok: false, reason: 'file does not exist' };
  }
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    return { ok: false, reason: 'file cannot be inspected' };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'symbolic links are not allowed' };
  }
  if (!st.isFile()) {
    return { ok: false, reason: 'path is not a regular file' };
  }
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return { ok: false, reason: 'file path cannot be resolved' };
  }
  if (!isInsideRoot(realCandidate, realRoot)) {
    return { ok: false, reason: 'path escapes allowed directory' };
  }
  return { ok: true, fullPath: realCandidate, relPath: segments.join('/') };
}

function readOptionalFile(rootDir: string, relPath: string, maxChars: number): string | undefined {
  const resolved = resolveContainedFile(rootDir, relPath);
  if (!resolved.ok) return undefined;
  try {
    const raw = readFileSync(resolved.fullPath, 'utf8');
    return clampText(redact(raw), maxChars).text;
  } catch {
    return undefined;
  }
}

/**
 * Create per-turn Loopback MCP tools for QFS context slicing and structured result submission.
 * - `quokka_context_index` & `quokka_context_read` are exposed whenever `.quokka/context/` exists.
 * - `quokka_submit_result` is exposed on every turn so workers can return host-verified deliverables.
 */
export function createTurnContextTools(options: {
  workspacePath: string;
  includeContextTools: boolean;
}): TurnContextToolset {
  const contextDir = join(options.workspacePath, ...QFS_REL_DIR.split('/'));
  let receipt: SubmittedTurnReceipt | undefined;
  const tools: GatewayOwnTool[] = [];

  if (options.includeContextTools) {
    tools.push(
      {
        descriptor: {
          name: 'quokka_context_index',
          description:
            'Read the daemon-verified Quokka Context FS index (INDEX.md, state.yaml, and available files under .quokka/context/). Read-only.',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        call: async () => {
          const files = listRelativeFiles(contextDir);
          const indexMd = readOptionalFile(contextDir, 'INDEX.md', INDEX_SECTION_MAX);
          const stateYaml = readOptionalFile(contextDir, 'state.yaml', INDEX_SECTION_MAX);
          return JSON.stringify(
            {
              root: QFS_REL_DIR,
              files,
              ...(indexMd ? { index: indexMd } : {}),
              ...(stateYaml ? { state: stateYaml } : {}),
            },
            null,
            2,
          );
        },
      },
      {
        descriptor: {
          name: 'quokka_context_read',
          description:
            'Read a bounded line slice from a file inside .quokka/context/ (for example commits/01-claude/reply.md or state.yaml). Read-only.',
          inputSchema: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description:
                  'Relative path inside .quokka/context/ (e.g. "state.yaml" or "commits/01-claude/reply.md").',
              },
              offset: {
                type: 'integer',
                minimum: 1,
                description: '1-based starting line number (default 1).',
              },
              limit: {
                type: 'integer',
                minimum: 1,
                maximum: READ_MAX_LIMIT,
                description: `Maximum lines to return (default ${READ_DEFAULT_LIMIT}, max ${READ_MAX_LIMIT}).`,
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        call: async (args) => {
          const rawPath = typeof args['path'] === 'string' ? args['path'] : '';
          const stripped = rawPath.replace(/^\.?\/?\.quokka\/context\/+/i, '');
          const resolved = resolveContainedFile(contextDir, stripped);
          if (!resolved.ok) {
            throw new Error(`Invalid context path: ${resolved.reason}`);
          }
          const offset =
            typeof args['offset'] === 'number' && Number.isFinite(args['offset'])
              ? Math.max(1, Math.floor(args['offset']))
              : 1;
          const limit =
            typeof args['limit'] === 'number' && Number.isFinite(args['limit'])
              ? Math.min(READ_MAX_LIMIT, Math.max(1, Math.floor(args['limit'])))
              : READ_DEFAULT_LIMIT;
          const raw = redact(readFileSync(resolved.fullPath, 'utf8'));
          const allLines = raw.split(/\r?\n/);
          const startIdx = Math.min(offset - 1, allLines.length);
          const slice = allLines.slice(startIdx, startIdx + limit);
          const joined = slice.join('\n');
          const clamped = clampText(joined, READ_MAX_CHARS);
          const returnedLines = clamped.truncated ? clamped.text.split('\n').length : slice.length;
          const hasMore = startIdx + slice.length < allLines.length || clamped.truncated;
          return JSON.stringify(
            {
              path: `${QFS_REL_DIR}/${resolved.relPath}`,
              offset,
              totalLines: allLines.length,
              hasMore,
              ...(hasMore ? { nextOffset: offset + Math.max(1, returnedLines) } : {}),
              content: clamped.text,
            },
            null,
            2,
          );
        },
      },
    );
  }

  tools.push({
    descriptor: {
      name: 'quokka_submit_result',
      description:
        'Submit a structured end-of-turn delivery receipt (concise summary, workspace-relative artifact paths, and verification check notes). Quokka verifies every artifact path inside the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description: 'Concise factual summary of what this turn delivered (1-3 sentences).',
          },
          artifacts: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional workspace-relative paths of files created or updated.',
          },
          checks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                command: { type: 'string' },
                status: { type: 'string', enum: ['pass', 'fail'] },
                note: { type: 'string' },
              },
              required: ['name', 'status'],
              additionalProperties: false,
            },
            description: 'Optional verification checks run during this turn.',
          },
        },
        required: ['summary'],
        additionalProperties: false,
      },
    },
    call: async (args) => {
      const summary = cleanLine(args['summary'], RECEIPT_SUMMARY_MAX);
      if (!summary) {
        throw new Error('summary is required and must be a non-empty string');
      }

      const rawArtifacts = Array.isArray(args['artifacts']) ? args['artifacts'] : [];
      const verifiedArtifacts: string[] = [];
      const rejectedArtifacts: { path: string; reason: string }[] = [];
      const seenArtifacts = new Set<string>();
      for (const item of rawArtifacts) {
        if (verifiedArtifacts.length + rejectedArtifacts.length >= RECEIPT_MAX_ARTIFACTS) break;
        if (typeof item !== 'string') continue;
        const checked = resolveContainedFile(options.workspacePath, item, {
          disallowQuokka: true,
        });
        if (checked.ok) {
          if (!seenArtifacts.has(checked.relPath)) {
            seenArtifacts.add(checked.relPath);
            verifiedArtifacts.push(checked.relPath);
          }
        } else {
          rejectedArtifacts.push({
            path: cleanLine(item, 180) ?? '(invalid)',
            reason: checked.reason,
          });
        }
      }

      const rawChecks = Array.isArray(args['checks']) ? args['checks'] : [];
      const checks: SubmittedReceiptCheck[] = [];
      for (const item of rawChecks) {
        if (checks.length >= RECEIPT_MAX_CHECKS) break;
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const name = cleanLine(rec['name'], 100);
        const status = rec['status'] === 'pass' || rec['status'] === 'fail' ? rec['status'] : null;
        if (!name || !status) continue;
        const command = cleanLine(rec['command'], 180);
        const note = cleanLine(rec['note'], 200);
        checks.push({
          name,
          status,
          ...(command ? { command } : {}),
          ...(note ? { note } : {}),
        });
      }

      receipt = {
        summary,
        verifiedArtifacts,
        rejectedArtifacts,
        checks,
      };

      return JSON.stringify(
        {
          recorded: true,
          summary,
          verifiedArtifacts,
          ...(rejectedArtifacts.length > 0 ? { rejectedArtifacts } : {}),
          ...(checks.length > 0 ? { checksRecorded: checks.length } : {}),
        },
        null,
        2,
      );
    },
  });

  return {
    tools,
    getReceipt: () => receipt,
  };
}
