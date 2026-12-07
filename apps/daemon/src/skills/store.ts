// Unified cross-agent Skill Registry (PRODUCT 7): manages Quokka-owned skills in stateDir/skills/
// and discovers read-only external skills from standard host directories (e.g. ~/.agents/skills/).
// Skills follow the open agentskills.io SKILL.md format with progressive disclosure: only a short
// name + description index enters prompts; full instructions and references are read on demand.
// External skills start disabled by default (opt-in) and are never modified or deleted by Quokka.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';

export type SkillOrigin = 'managed' | 'external';

export interface SkillSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  origin: SkillOrigin;
  enabled: boolean;
  hasScripts: boolean;
  scriptFiles: string[];
  files: string[];
  sourceUrl?: string;
  installedAt?: string;
  installedBy?: 'user' | 'assistant';
}

export interface SkillDetail extends SkillSummary {
  content: string;
}

/** Internal entry retaining the on-disk directory for worker staging; never expose `dir` to callers. */
export interface StagedSkillSource extends SkillSummary {
  dir: string;
}

export interface SkillInstallInput {
  id: string;
  name?: string;
  description: string;
  content: string;
  sourceUrl?: string;
  files?: Record<string, string>;
  installedBy?: 'user' | 'assistant';
  enabled?: boolean;
}

export interface SkillRegistryOptions {
  ledger: Ledger;
  /** Managed skills directory: stateDir/skills/. */
  managedDir: string;
  /**
   * Read-only host skill directories to discover (e.g. ~/.agents/skills).
   * Defaults to `[join(homedir(), '.agents', 'skills')]`. Pass `[]` in tests to isolate from host.
   */
  externalDirs?: string[];
}

interface ManagedMeta {
  sourceUrl?: string;
  installedAt?: string;
  installedBy?: 'user' | 'assistant';
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKILL_FILE_NAME = 'SKILL.md';
const META_FILE_NAME = '.quokka-skill.json';
const MAX_SKILL_MD_BYTES = 64 * 1024;
const MAX_EXTRA_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_INSTALL_BYTES = 256 * 1024;
const MAX_EXTRA_FILES = 20;
const MAX_LISTED_FILES = 50;
const MAX_PROMPT_SKILLS = 40;
const MAX_DESCRIPTION_CHARS = 400;
const MAX_SOURCE_URL_CHARS = 500;

const SCRIPT_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.psm1',
  '.bat',
  '.cmd',
  '.py',
  '.pyw',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.rb',
  '.pl',
  '.php',
  '.exe',
  '.bin',
  '.dll',
  '.so',
  '.dylib',
]);

const enabledSettingKey = (id: string) => `skill.enabled.${id}`;

export function defaultExternalSkillDirs(): string[] {
  return [join(homedir(), '.agents', 'skills')];
}

export function isScriptPath(relPath: string): boolean {
  const clean = relPath.replaceAll('\\', '/').toLowerCase();
  if (clean.startsWith('scripts/') || clean.includes('/scripts/')) return true;
  return SCRIPT_EXTENSIONS.has(extname(clean));
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Parse standard agentskills.io SKILL.md YAML frontmatter + markdown body. */
export function parseSkillMarkdown(
  raw: string,
  fallbackName: string,
): { name: string; description: string; content: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  let name = fallbackName;
  let description = '';
  let content = normalized.trim();

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---', 4);
    if (closeIdx !== -1) {
      const afterClose = normalized.slice(closeIdx + 4);
      if (afterClose === '' || afterClose.startsWith('\n')) {
        const fmLines = normalized.slice(4, closeIdx).split('\n');
        content = afterClose.replace(/^\n+/, '').trim();
        for (let i = 0; i < fmLines.length; i++) {
          const line = fmLines[i]!;
          const kv = /^(name|description)\s*:\s*(.*)$/.exec(line);
          if (!kv) continue;
          const key = kv[1]!;
          const rest = kv[2]!.trim();
          let value = '';
          if (/^[>|][+-]?$/.test(rest)) {
            const folded = rest.startsWith('>');
            const blockLines: string[] = [];
            while (i + 1 < fmLines.length) {
              const next = fmLines[i + 1]!;
              if (next.trim() === '') {
                blockLines.push('');
                i++;
              } else if (/^[ \t]+/.test(next)) {
                blockLines.push(next.trim());
                i++;
              } else {
                break;
              }
            }
            value = folded
              ? blockLines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
              : blockLines.join('\n').trim();
          } else {
            value = unquoteYaml(rest);
          }
          if (key === 'name' && value) name = value;
          if (key === 'description' && value) description = value;
        }
      }
    }
  }

  if (!description) {
    const firstLine = content
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    description = (firstLine ?? name).slice(0, 160);
  }
  return {
    name: name.slice(0, 120),
    description: description.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION_CHARS),
    content,
  };
}

/** Render normalized SKILL.md with safe YAML frontmatter. */
export function renderSkillMarkdown(name: string, description: string, content: string): string {
  const safeName = JSON.stringify(name.trim());
  const safeDesc = JSON.stringify(description.replace(/\s+/g, ' ').trim());
  const body = content.replace(/\r\n/g, '\n').trim();
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${body}\n`;
}

/** Validate and normalize a relative file path inside a skill directory. */
export function normalizeSkillRelativePath(raw: string): string {
  const clean = raw.replaceAll('\\', '/').trim();
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) {
    throw new UserError(t('skill.badPath'));
  }
  const parts = clean.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.'))) {
    throw new UserError(t('skill.badPath'));
  }
  const joined = parts.join('/');
  if (joined.toLowerCase() === SKILL_FILE_NAME.toLowerCase() || joined === META_FILE_NAME) {
    throw new UserError(t('skill.badPath'));
  }
  return joined;
}

function validateSourceUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SOURCE_URL_CHARS) throw new UserError(t('skill.badInput'));
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new UserError(t('skill.badSourceUrl'));
    }
    return url.toString();
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError(t('skill.badSourceUrl'));
  }
}

function listSkillFiles(skillDir: string): string[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(skillDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    if (out.length >= MAX_LISTED_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= MAX_LISTED_FILES) break;
      if (entry.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && entry.name.toLowerCase() === SKILL_FILE_NAME.toLowerCase()) continue;
      const full = join(dir, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        const real = realpathSync(full);
        if (real !== rootReal && !real.startsWith(rootReal + sep)) continue;
        if (st.isDirectory()) {
          walk(full, rel);
        } else if (st.isFile()) {
          out.push(rel);
        }
      } catch {
        // Ignore unreadable entries.
      }
    }
  };
  walk(skillDir, '');
  return out;
}

function readManagedMeta(skillDir: string): ManagedMeta {
  const metaPath = join(skillDir, META_FILE_NAME);
  if (!existsSync(metaPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as ManagedMeta;
    return {
      ...(typeof parsed.sourceUrl === 'string' ? { sourceUrl: parsed.sourceUrl } : {}),
      ...(typeof parsed.installedAt === 'string' ? { installedAt: parsed.installedAt } : {}),
      ...(parsed.installedBy === 'user' || parsed.installedBy === 'assistant'
        ? { installedBy: parsed.installedBy }
        : {}),
    };
  } catch {
    return {};
  }
}

interface CachedSkillEntry extends StagedSkillSource {
  content: string;
}

const SKILL_CACHE_TTL_MS = 5_000;

export class SkillRegistry {
  private readonly ledger: Ledger;
  readonly managedDir: string;
  private readonly externalDirs: string[];
  private cache:
    | {
        at: number;
        dirSig: string;
        entries: CachedSkillEntry[];
        byId: Map<string, CachedSkillEntry>;
      }
    | undefined;

  constructor(options: SkillRegistryOptions) {
    this.ledger = options.ledger;
    this.managedDir = resolve(options.managedDir);
    this.externalDirs = (options.externalDirs ?? defaultExternalSkillDirs()).map((d) => resolve(d));
  }

  private invalidateCache(): void {
    this.cache = undefined;
  }

  private dirSignature(): string {
    const dirs = [this.managedDir, ...this.externalDirs];
    let sig = '';
    for (const d of dirs) {
      try {
        sig += `${d}:${lstatSync(d).mtimeMs}|`;
      } catch {
        sig += `${d}:-|`;
      }
    }
    return sig;
  }

  private loadEnabledMap(): Map<string, boolean> {
    const rows = this.ledger
      .stmt("SELECT key, value FROM setting WHERE key LIKE 'skill.enabled.%'")
      .all() as unknown as { key: string; value: string }[];
    const map = new Map<string, boolean>();
    const prefixLen = 'skill.enabled.'.length;
    for (const r of rows) {
      if (r.value === '1') map.set(r.key.slice(prefixLen), true);
      else if (r.value === '0') map.set(r.key.slice(prefixLen), false);
    }
    return map;
  }

  private scanDir(
    baseDir: string,
    origin: SkillOrigin,
    usedIds: Set<string>,
    enabledMap: Map<string, boolean>,
  ): CachedSkillEntry[] {
    if (!existsSync(baseDir)) return [];
    let entries;
    try {
      entries = readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return [];
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const found: CachedSkillEntry[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const slug = entry.name.toLowerCase();
      if (!SLUG_RE.test(slug)) continue;
      const dir = join(baseDir, entry.name);
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory() && !st.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const skillFile = join(dir, SKILL_FILE_NAME);
      if (!existsSync(skillFile)) continue;
      let raw: string;
      try {
        const stat = lstatSync(skillFile);
        if (stat.size > MAX_SKILL_MD_BYTES) continue;
        raw = readFileSync(skillFile, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseSkillMarkdown(raw, slug);
      let id = slug;
      if (usedIds.has(id)) {
        if (origin === 'managed') continue;
        id = `ext_${slug}`.slice(0, 64);
        if (usedIds.has(id)) continue;
      }
      usedIds.add(id);
      const files = listSkillFiles(dir);
      const scriptFiles = files.filter(isScriptPath);
      const meta = origin === 'managed' ? readManagedMeta(dir) : {};
      const storedEnabled = enabledMap.get(id);
      found.push({
        id,
        slug,
        name: parsed.name,
        description: parsed.description,
        origin,
        enabled: storedEnabled ?? origin === 'managed',
        hasScripts: scriptFiles.length > 0,
        scriptFiles,
        files,
        ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
        ...(meta.installedAt ? { installedAt: meta.installedAt } : {}),
        ...(meta.installedBy ? { installedBy: meta.installedBy } : {}),
        dir,
        content: parsed.content,
      });
    }
    return found;
  }

  private loadCached(): { entries: CachedSkillEntry[]; byId: Map<string, CachedSkillEntry> } {
    const now = Date.now();
    const sig = this.dirSignature();
    if (this.cache && this.cache.dirSig === sig && now - this.cache.at < SKILL_CACHE_TTL_MS) {
      return this.cache;
    }
    const enabledMap = this.loadEnabledMap();
    const usedIds = new Set<string>();
    const managed = this.scanDir(this.managedDir, 'managed', usedIds, enabledMap);
    const external: CachedSkillEntry[] = [];
    for (const dir of this.externalDirs) {
      external.push(...this.scanDir(dir, 'external', usedIds, enabledMap));
    }
    const entries = [...managed, ...external];
    const byId = new Map(entries.map((e) => [e.id, e]));
    this.cache = { at: now, dirSig: sig, entries, byId };
    return this.cache;
  }

  private stripDir(entry: CachedSkillEntry | StagedSkillSource): SkillSummary {
    const { dir: _dir, ...rest } = entry as CachedSkillEntry;
    const { content: _content, ...summary } = rest;
    return summary;
  }

  /** List all managed and discovered external skills (without leaking host paths). */
  list(): SkillSummary[] {
    return this.loadCached().entries.map((entry) => this.stripDir(entry));
  }

  /** Enabled skills with their on-disk directories, for worker workspace staging. */
  listEnabledWithDirs(): StagedSkillSource[] {
    return this.loadCached()
      .entries.filter((entry) => entry.enabled)
      .map(({ content: _content, ...staged }) => staged);
  }

  /** Read one skill's summary and SKILL.md body. */
  get(id: string): SkillDetail | undefined {
    const entry = this.loadCached().byId.get(id);
    if (!entry) return undefined;
    return { ...this.stripDir(entry), content: entry.content };
  }

  /** Read one relative file (e.g. `references/guide.md`) inside a skill directory safely. */
  readFile(id: string, relPath: string): { path: string; content: string; isScript: boolean } {
    const entry = this.loadCached().byId.get(id);
    if (!entry) throw new UserError(t('skill.notFound', { id }));
    const clean = normalizeSkillRelativePath(relPath);
    const rootReal = realpathSync(entry.dir);
    const full = resolve(entry.dir, clean);
    if (!existsSync(full)) throw new UserError(t('skill.fileNotFound', { path: clean }));
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new UserError(t('skill.fileNotFound', { path: clean }));
    }
    const real = realpathSync(full);
    if (!real.startsWith(rootReal + sep)) throw new UserError(t('skill.badPath'));
    if (st.size > MAX_EXTRA_FILE_BYTES) throw new UserError(t('skill.tooLarge'));
    const content = readFileSync(real, 'utf8');
    return { path: clean, content, isScript: isScriptPath(clean) };
  }

  /** Install or update a managed skill in stateDir/skills/<id>/. */
  install(input: SkillInstallInput, options?: { allowScripts?: boolean }): SkillDetail {
    const id = input.id.trim().toLowerCase();
    if (!SLUG_RE.test(id)) throw new UserError(t('skill.badId'));
    const name = (input.name?.trim() || id).slice(0, 120);
    const description = input.description.replace(/\s+/g, ' ').trim();
    if (!description || description.length > MAX_DESCRIPTION_CHARS) {
      throw new UserError(t('skill.badInput'));
    }
    const body = input.content.replace(/\r\n/g, '\n').trim();
    if (!body) throw new UserError(t('skill.badInput'));
    const rendered = renderSkillMarkdown(name, description, body);
    const skillBytes = Buffer.byteLength(rendered, 'utf8');
    if (skillBytes > MAX_SKILL_MD_BYTES) throw new UserError(t('skill.tooLarge'));

    const sourceUrl = validateSourceUrl(input.sourceUrl);
    const allowScripts = options?.allowScripts === true;
    const normalizedFiles: { rel: string; content: string }[] = [];
    let totalBytes = skillBytes;

    if (input.files) {
      const entries = Object.entries(input.files);
      if (entries.length > MAX_EXTRA_FILES) throw new UserError(t('skill.tooManyFiles'));
      for (const [rawRel, fileContent] of entries) {
        if (typeof fileContent !== 'string') throw new UserError(t('skill.badInput'));
        const rel = normalizeSkillRelativePath(rawRel);
        if (!allowScripts && isScriptPath(rel)) {
          throw new UserError(t('skill.scriptsNotAllowed', { path: rel }));
        }
        const bytes = Buffer.byteLength(fileContent, 'utf8');
        if (bytes > MAX_EXTRA_FILE_BYTES) throw new UserError(t('skill.tooLarge'));
        totalBytes += bytes;
        if (totalBytes > MAX_TOTAL_INSTALL_BYTES) throw new UserError(t('skill.tooLarge'));
        normalizedFiles.push({ rel, content: fileContent });
      }
    }

    mkdirSync(this.managedDir, { recursive: true });
    const targetDir = resolve(this.managedDir, id);
    if (!targetDir.startsWith(this.managedDir + sep)) throw new UserError(t('skill.badId'));

    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, SKILL_FILE_NAME), rendered, { mode: 0o600 });
    for (const file of normalizedFiles) {
      const dst = resolve(targetDir, file.rel);
      if (!dst.startsWith(targetDir + sep)) throw new UserError(t('skill.badPath'));
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, file.content, { mode: 0o600 });
    }
    const meta: ManagedMeta = {
      ...(sourceUrl ? { sourceUrl } : {}),
      installedAt: new Date().toISOString(),
      installedBy: input.installedBy ?? 'user',
    };
    writeFileSync(join(targetDir, META_FILE_NAME), JSON.stringify(meta, null, 2) + '\n', {
      mode: 0o600,
    });

    const enabled = input.enabled !== false;
    this.ledger.setSetting(enabledSettingKey(id), enabled ? '1' : '0');
    this.invalidateCache();
    return this.get(id)!;
  }

  /** Enable or disable any managed or discovered external skill. */
  setEnabled(id: string, enabled: boolean): SkillSummary {
    const entry = this.loadCached().byId.get(id);
    if (!entry) throw new UserError(t('skill.notFound', { id }));
    this.ledger.setSetting(enabledSettingKey(entry.id), enabled ? '1' : '0');
    this.invalidateCache();
    return { ...this.stripDir(entry), enabled };
  }

  /** Remove a managed skill; external host skills are read-only and cannot be deleted. */
  remove(id: string): SkillSummary {
    const entry = this.loadCached().byId.get(id);
    if (!entry) throw new UserError(t('skill.notFound', { id }));
    if (entry.origin !== 'managed') throw new UserError(t('skill.externalReadOnly'));
    rmSync(entry.dir, { recursive: true, force: true });
    this.ledger.deleteSetting(enabledSettingKey(entry.id));
    this.invalidateCache();
    return this.stripDir(entry);
  }

  /**
   * Compact progressive-disclosure index for the main assistant's system prompt.
   * Empty string when no skills are enabled so zero extra tokens are spent.
   */
  formatForAssistantPrompt(): string {
    const enabled = this.loadCached().entries.filter((s) => s.enabled);
    if (enabled.length === 0) return '';
    const lines = enabled.slice(0, MAX_PROMPT_SKILLS).map((s) => {
      const desc = s.description.length > 200 ? `${s.description.slice(0, 200)}…` : s.description;
      const scriptNote = s.hasScripts ? ' [contains scripts: worker sandbox only]' : '';
      return `- ${s.id}: ${desc}${scriptNote}`;
    });
    return [
      'Enabled skills (progressive disclosure — call read_skill(id) when a request matches a skill description; never execute skill scripts directly):',
      ...lines,
    ].join('\n');
  }
}
