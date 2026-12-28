// Pure diff presentation utilities shared across clients:
// - Shortest-unique trailing path disambiguation (so colliding `index.ts` tabs show parent dir).
// - Side-by-side Split diff row pairing from parsed unified lines.
// - Zero-dependency, O(N) semantic syntax tokenizer mapped strictly to Quiet Ink design tokens.
import type { DiffLine } from './derived.ts';

export type SplitDiffRow =
  { kind: 'hunk'; text: string } | { kind: 'pair'; left?: DiffLine; right?: DiffLine };

export type CodeTokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type';

export interface CodeToken {
  text: string;
  kind: CodeTokenKind;
}

/**
 * Return the shortest unique trailing path label for each file in `paths`.
 * Unique basenames stay short (`README.md`), while colliding basenames expand just enough
 * parent directory segments to tell them apart (`web/index.ts` vs `mobile/index.ts`).
 */
export function disambiguateFilePaths(paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const normalized = paths.map((raw) => raw.replaceAll('\\', '/'));
  const segments = normalized.map((p) => p.split('/').filter((s) => s.length > 0));
  const depths = segments.map(() => 1);

  const labelAt = (i: number): string => {
    const parts = segments[i]!;
    if (parts.length === 0) return normalized[i]!;
    return parts.slice(-depths[i]!).join('/');
  };

  for (;;) {
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < paths.length; i += 1) {
      const label = labelAt(i);
      const list = buckets.get(label);
      if (list) list.push(i);
      else buckets.set(label, [i]);
    }
    let progressed = false;
    for (const indices of buckets.values()) {
      if (indices.length <= 1) continue;
      // Distinct raw paths colliding on the same trailing suffix each expand one directory up.
      const distinctRaw = new Set(indices.map((i) => normalized[i]));
      if (distinctRaw.size <= 1) continue;
      for (const i of indices) {
        if (depths[i]! < segments[i]!.length) {
          depths[i] = depths[i]! + 1;
          progressed = true;
        }
      }
    }
    if (!progressed) break;
  }

  return paths.map((_, i) => labelAt(i));
}

/**
 * Align parsed unified diff lines into side-by-side Split diff rows.
 * Adjacent `remove` and `add` runs are paired index-by-index so edits appear opposite each other;
 * `context` lines populate both sides and `hunk` headers span across both columns.
 */
export function buildSplitDiffRows(parsed: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < parsed.length) {
    const line = parsed[i]!;
    if (line.kind === 'hunk') {
      rows.push({ kind: 'hunk', text: line.text });
      i += 1;
      continue;
    }
    if (line.kind === 'context') {
      rows.push({ kind: 'pair', left: line, right: line });
      i += 1;
      continue;
    }
    if (line.kind === 'remove') {
      const removes: DiffLine[] = [];
      while (i < parsed.length && parsed[i]!.kind === 'remove') {
        removes.push(parsed[i]!);
        i += 1;
      }
      const adds: DiffLine[] = [];
      while (i < parsed.length && parsed[i]!.kind === 'add') {
        adds.push(parsed[i]!);
        i += 1;
      }
      const count = Math.max(removes.length, adds.length);
      for (let k = 0; k < count; k += 1) {
        const left = removes[k];
        const right = adds[k];
        rows.push({
          kind: 'pair',
          ...(left ? { left } : {}),
          ...(right ? { right } : {}),
        });
      }
      continue;
    }
    // Standalone `add` line not preceded by a `remove`.
    rows.push({ kind: 'pair', right: line });
    i += 1;
  }
  return rows;
}

type LangFamily = 'c-like' | 'python' | 'shell' | 'json' | 'yaml' | 'sql' | 'css' | 'plain';

const C_LIKE_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'defer',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'fn',
  'for',
  'from',
  'func',
  'function',
  'go',
  'if',
  'impl',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'loop',
  'match',
  'mod',
  'mut',
  'new',
  'nil',
  'null',
  'of',
  'package',
  'private',
  'protected',
  'pub',
  'public',
  'range',
  'readonly',
  'return',
  'select',
  'self',
  'static',
  'struct',
  'super',
  'switch',
  'this',
  'throw',
  'trait',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'unsafe',
  'use',
  'var',
  'void',
  'where',
  'while',
  'yield',
]);

const PYTHON_KEYWORDS = new Set([
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'False',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'None',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'True',
  'try',
  'while',
  'with',
  'yield',
]);

const SHELL_KEYWORDS = new Set([
  'case',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'export',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'local',
  'readonly',
  'return',
  'set',
  'then',
  'unset',
  'while',
]);

const SQL_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'TABLE',
  'INDEX',
  'ALTER',
  'DROP',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'ON',
  'GROUP',
  'ORDER',
  'BY',
  'LIMIT',
  'OFFSET',
  'AND',
  'OR',
  'NOT',
  'NULL',
  'AS',
  'DISTINCT',
  'UNION',
  'PRAGMA',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'PRIMARY',
  'KEY',
  'DEFAULT',
  'REFERENCES',
  'COALESCE',
]);

const JSON_KEYWORDS = new Set(['true', 'false', 'null']);

function detectLanguage(filePath: string): LangFamily {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return 'plain';
  const ext = lower.slice(dot + 1);
  switch (ext) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'go':
    case 'rs':
    case 'java':
    case 'kt':
    case 'swift':
    case 'c':
    case 'cc':
    case 'cpp':
    case 'h':
    case 'hpp':
    case 'tsp':
      return 'c-like';
    case 'py':
    case 'pyi':
      return 'python';
    case 'sh':
    case 'bash':
    case 'zsh':
      return 'shell';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'sql':
      return 'sql';
    case 'css':
    case 'scss':
      return 'css';
    default:
      return 'plain';
  }
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36
  );
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function pushToken(out: CodeToken[], kind: CodeTokenKind, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ text, kind });
  }
}

/**
 * Lightweight, zero-dependency, single-pass syntax tokenizer for diff code lines.
 * Returns semantic token kinds (`keyword`, `string`, `comment`, `number`, `type`, `plain`)
 * meant to be styled strictly with Quiet Ink semantic CSS tokens.
 */
export function tokenizeCodeLine(line: string, filePath: string): CodeToken[] {
  if (!line) return [];
  const lang = detectLanguage(filePath);
  if (lang === 'plain') return [{ text: line, kind: 'plain' }];

  const out: CodeToken[] = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i]!;
    const next = i + 1 < n ? line[i + 1] : '';

    // Line comments
    if (
      ((lang === 'c-like' || lang === 'json' || lang === 'css') && ch === '/' && next === '/') ||
      ((lang === 'python' || lang === 'shell' || lang === 'yaml') && ch === '#') ||
      (lang === 'sql' && ch === '-' && next === '-')
    ) {
      pushToken(out, 'comment', line.slice(i));
      break;
    }

    // Inline block comment /* ... */
    if ((lang === 'c-like' || lang === 'css' || lang === 'sql') && ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end >= 0) {
        pushToken(out, 'comment', line.slice(i, end + 2));
        i = end + 2;
      } else {
        pushToken(out, 'comment', line.slice(i));
        break;
      }
      continue;
    }

    // Strings ('...', "...", `...`)
    if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'c-like' || lang === 'shell'))) {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (line[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(out, 'string', line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers (standalone numeric literal, not part of an identifier)
    if (isDigit(ch) && (i === 0 || !isIdentPart(line[i - 1]!))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB_.]/.test(line[j]!)) j += 1;
      pushToken(out, 'number', line.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers, keywords, and PascalCase type names
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(line[j]!)) j += 1;
      const word = line.slice(i, j);
      let kind: CodeTokenKind = 'plain';
      if (lang === 'c-like') {
        if (C_LIKE_KEYWORDS.has(word)) kind = 'keyword';
        else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && /[a-z]/.test(word)) kind = 'type';
      } else if (lang === 'python') {
        if (PYTHON_KEYWORDS.has(word)) kind = 'keyword';
        else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && /[a-z]/.test(word)) kind = 'type';
      } else if (lang === 'shell') {
        if (SHELL_KEYWORDS.has(word)) kind = 'keyword';
      } else if (lang === 'json' || lang === 'yaml') {
        if (JSON_KEYWORDS.has(word)) kind = 'keyword';
      } else if (lang === 'sql') {
        if (SQL_KEYWORDS.has(word.toUpperCase())) kind = 'keyword';
      } else if (lang === 'css') {
        if (i > 0 && line[i - 1] === '@') kind = 'keyword';
      }
      pushToken(out, kind, word);
      i = j;
      continue;
    }

    pushToken(out, 'plain', ch);
    i += 1;
  }

  return out;
}

export type RichTextFileKind = 'markdown' | 'csv' | 'tsv' | 'json' | 'code' | 'plain';

const RICH_MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);
const EXTRA_CODE_EXTS = new Set(['html', 'htm', 'xml', 'svg', 'toml', 'ini', 'rb', 'php']);

/**
 * Classify a text-previewable file path for rich workbench rendering while keeping
 * `classifyTaskFilePreview` backwards-compatible (`markdown | image | text | binary`).
 */
export function classifyRichTextFile(filePath: string): RichTextFileKind {
  const clean = filePath.replaceAll('\\', '/').trim().toLowerCase();
  const base = clean.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'plain';
  const ext = base.slice(dot + 1);
  if (RICH_MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (ext === 'csv') return 'csv';
  if (ext === 'tsv') return 'tsv';
  if (ext === 'json') return 'json';
  if (detectLanguage(filePath) !== 'plain' || EXTRA_CODE_EXTS.has(ext)) return 'code';
  return 'plain';
}

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  columnCount: number;
  /** Total data rows excluding header row (before maxRows truncation). */
  totalRows: number;
  truncated: boolean;
}

/**
 * RFC-4180-aware zero-dependency CSV/TSV parser for safe, CSP-compliant table previews.
 * Handles quoted cells, doubled-quote escapes, embedded delimiters/newlines, and ragged rows.
 */
export function parseDelimitedTable(
  content: string,
  delimiter: ',' | '\t' = ',',
  maxRows = 200,
): ParsedDelimitedTable | undefined {
  const normalized = content.replace(/^\uFEFF/, '');
  if (!normalized.trim()) return undefined;

  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && normalized[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((value) => value.length > 0)) records.push(row);
      row = [];
      continue;
    }
    cell += ch;
  }

  row.push(cell);
  if (row.some((value) => value.length > 0)) records.push(row);
  if (records.length === 0) return undefined;

  const headers = records[0]!;
  const allDataRows = records.slice(1);
  const cap = Math.max(1, Math.trunc(maxRows));
  const truncated = allDataRows.length > cap;
  const visibleData = truncated ? allDataRows.slice(0, cap) : allDataRows;

  let columnCount = headers.length;
  for (const r of visibleData) {
    if (r.length > columnCount) columnCount = r.length;
  }
  const pad = (cells: string[]) =>
    cells.length >= columnCount
      ? cells
      : [...cells, ...Array.from({ length: columnCount - cells.length }, () => '')];

  return {
    headers: pad(headers),
    rows: visibleData.map(pad),
    columnCount,
    totalRows: allDataRows.length,
    truncated,
  };
}

export interface FormattedJsonPreview {
  formatted: string;
  valid: boolean;
  /** True when pretty-printing actually changed whitespace/formatting relative to the raw file. */
  changed: boolean;
}

const MAX_JSON_PREVIEW_CHARS = 512 * 1024;

/** Pretty-print valid JSON for readable workbench inspection; degrades safely to raw text on error. */
export function formatJsonPreview(content: string): FormattedJsonPreview {
  if (!content.trim() || content.length > MAX_JSON_PREVIEW_CHARS) {
    return { formatted: content, valid: false, changed: false };
  }
  try {
    const parsed: unknown = JSON.parse(content);
    const formatted = JSON.stringify(parsed, null, 2);
    return {
      formatted,
      valid: true,
      changed: formatted !== content.trimEnd(),
    };
  } catch {
    return { formatted: content, valid: false, changed: false };
  }
}
