// Settings -> Skills (DESIGN 1.1, 1.4, 1.5, 1.7, 2, 5, 6, 7, 8, 9, 10, 12, 13, 14, 17.4):
// calm folded rows matching PluginRow; expand on demand to inspect SKILL.md, files, and actions.
import {
  installSkill,
  removeSkill,
  setSkillEnabled,
  skillDetail,
  skillsList,
} from '@quokka/client-core';
import type { SkillDetail, SkillSummary } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowSquareOut, FileArrowUp, Plus, Trash, Warning } from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { RichText } from '../components/rich-text.tsx';
import { SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  cardClass,
  ConfirmDialog,
  fieldClass,
  noteClass,
  WorkingRing,
} from '../components/ui.tsx';
import { dayAndTime } from '../lib/time.ts';

type ApiResult = { ok: true } | { ok: false; status: number; message?: string };
const errorOf = (res: ApiResult, fallback: string = t('settings.failed')) =>
  res.ok ? undefined : res.status === 0 ? t('needsYou.actOffline') : (res.message ?? fallback);

function slugifySkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** Extract optional YAML frontmatter (`name` and `description`) when pasting a full SKILL.md. */
function extractFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { body: normalized.trim() };
  const closeIdx = normalized.indexOf('\n---', 4);
  if (closeIdx === -1) return { body: normalized.trim() };
  const after = normalized.slice(closeIdx + 4);
  if (after !== '' && !after.startsWith('\n')) return { body: normalized.trim() };
  const fmLines = normalized.slice(4, closeIdx).split('\n');
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < fmLines.length; i++) {
    const match = /^(name|description)\s*:\s*(.*)$/.exec(fmLines[i]!);
    if (!match) continue;
    const key = match[1]!;
    const rest = match[2]!.trim();
    let value = '';
    if (/^[>|][+-]?$/.test(rest)) {
      const lines: string[] = [];
      while (i + 1 < fmLines.length) {
        const next = fmLines[i + 1]!;
        if (next.trim() === '') {
          lines.push('');
          i++;
        } else if (/^[ \t]+/.test(next)) {
          lines.push(next.trim());
          i++;
        } else {
          break;
        }
      }
      value = rest.startsWith('>')
        ? lines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
        : lines.join('\n').trim();
    } else {
      value = rest.replace(/^["']|["']$/g, '').trim();
    }
    if (key === 'name' && value) name = value;
    if (key === 'description' && value) description = value;
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    body: after.replace(/^\n+/, '').trim(),
  };
}

function SkillRow({
  skill,
  now,
  onToggled,
  onRemoved,
}: {
  skill: SkillSummary;
  now: number;
  onToggled: (next: SkillSummary) => void;
  onRemoved: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<SkillDetail | undefined>();
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [showAllFiles, setShowAllFiles] = useState(false);
  const panelId = useId();

  const toggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !detail && !loadingDetail) {
      setLoadingDetail(true);
      setError(undefined);
      void skillDetail(skill.id).then((res) => {
        setLoadingDetail(false);
        if (res.ok) setDetail(res.value);
        else setError(errorOf(res, t('settings.loadFailed')));
      });
    }
  };

  const handleToggle = () => {
    setBusy(true);
    setError(undefined);
    void setSkillEnabled(skill.id, !skill.enabled).then((res) => {
      setBusy(false);
      if (res.ok) onToggled(res.value);
      else setError(errorOf(res));
    });
  };

  const handleRemove = () => {
    setBusy(true);
    setError(undefined);
    void removeSkill(skill.id).then((res) => {
      setBusy(false);
      setConfirmRemove(false);
      if (res.ok) onRemoved(skill.id);
      else setError(errorOf(res));
    });
  };

  const installedTime = skill.installedAt ? dayAndTime(skill.installedAt, now) : undefined;
  const showSlug = skill.name.trim().toLowerCase() !== skill.id.trim().toLowerCase();

  return (
    <li className="flex flex-col">
      <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 py-3">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={t(
            expanded ? 'settings.skills.collapseLabel' : 'settings.skills.expandLabel',
            { name: skill.name },
          )}
          onClick={toggleExpand}
          className="flex min-h-11 min-w-0 flex-1 basis-52 cursor-pointer flex-col justify-center gap-1 rounded-row text-left text-text-primary transition-colors hover:opacity-80"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-medium break-words">{skill.name}</span>
            {skill.hasScripts && (
              <span className="inline-flex items-center gap-1 text-caption text-status-needs-you">
                <Warning aria-hidden size={16} />
                {t('settings.skills.scriptsBadge')}
              </span>
            )}
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption">
            {skill.origin === 'external' ? (
              <>
                <span className="font-medium text-text-secondary">
                  {t('settings.skills.externalTag')}
                </span>
                <span aria-hidden className="text-text-muted">
                  ·
                </span>
              </>
            ) : skill.installedBy ? (
              <>
                <span className="font-medium text-text-secondary">
                  {t(
                    skill.installedBy === 'assistant'
                      ? 'settings.skills.installedBy.assistant'
                      : 'settings.skills.installedBy.user',
                  )}
                </span>
                <span aria-hidden className="text-text-muted">
                  ·
                </span>
              </>
            ) : null}
            <span
              className={
                'shrink-0 font-medium ' +
                (skill.enabled ? 'text-status-done' : 'text-text-secondary')
              }
            >
              {t(skill.enabled ? 'settings.skills.on' : 'settings.skills.off')}
            </span>
          </span>
          {!expanded && skill.description && (
            <span className="truncate text-secondary text-text-secondary">{skill.description}</span>
          )}
        </button>
        <Button
          type="button"
          variant="secondary"
          loading={busy}
          loadingLabel={t('common.processing')}
          onClick={handleToggle}
        >
          {t(skill.enabled ? 'settings.skills.turnOff' : 'settings.skills.turnOn')}
        </Button>
      </div>

      {expanded && (
        <div id={panelId} className="flex flex-col gap-3 border-t border-line py-4">
          <p className={noteClass}>{skill.description}</p>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-text-muted">
            {showSlug && <code className="max-w-full font-mono break-all">{skill.id}</code>}
            {installedTime && <span>{installedTime}</span>}
            {skill.hasScripts && (
              <span className="text-status-needs-you">{t('settings.skills.scriptsNote')}</span>
            )}
            {skill.sourceUrl && (
              <a
                href={skill.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-accent hover:underline"
              >
                <span>{t('settings.skills.sourceLink')}</span>
                <ArrowSquareOut aria-hidden size={16} />
              </a>
            )}
          </div>

          {skill.files.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-caption">
              <span className="text-text-muted">{t('settings.skills.filesLabel')}</span>
              {(showAllFiles ? skill.files : skill.files.slice(0, 12)).map((file) => {
                const isScript = skill.scriptFiles.includes(file);
                return (
                  <code
                    key={file}
                    className={`max-w-full rounded-mark px-2 py-1 font-mono break-all ${
                      isScript
                        ? 'bg-status-needs-you-soft text-status-needs-you'
                        : 'bg-surface-sunken text-text-secondary'
                    }`}
                  >
                    {file}
                  </code>
                );
              })}
              {skill.files.length > 12 && (
                <Button
                  type="button"
                  variant="ghost"
                  aria-expanded={showAllFiles}
                  onClick={() => setShowAllFiles((v) => !v)}
                  className="px-3"
                >
                  {showAllFiles
                    ? t('common.showLess')
                    : t('settings.skills.moreFiles', { count: skill.files.length - 12 })}
                </Button>
              )}
            </div>
          )}

          {loadingDetail ? (
            <p className={`inline-flex items-center gap-2 ${noteClass}`}>
              <WorkingRing size="xs" tone="accent" />
              {t('settings.skills.loadingContent')}
            </p>
          ) : detail ? (
            <div className="min-w-0 max-h-80 overflow-y-auto rounded-card border border-line bg-surface-page p-4 text-secondary text-text-primary">
              <RichText>{detail.content}</RichText>
            </div>
          ) : null}

          {error && <Alert message={error} />}

          {skill.origin === 'managed' && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                variant="danger"
                disabled={busy}
                onClick={() => setConfirmRemove(true)}
                aria-label={`${t('settings.skills.remove')} ${skill.name}`}
              >
                <Trash aria-hidden size={16} />
                <span>{t('settings.skills.remove')}</span>
              </Button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmRemove(false);
        }}
        title={t('settings.skills.removeTitle')}
        body={t('settings.skills.removeBody', { name: skill.name })}
        confirmLabel={t('settings.skills.remove')}
        busyLabel={t('common.removing')}
        destructive
        busy={busy}
        onConfirm={handleRemove}
      />
    </li>
  );
}

function AddSkillForm({
  onInstalled,
  onCancel,
}: {
  onInstalled: (skill: SkillDetail) => void;
  onCancel: () => void;
}) {
  const [id, setId] = useState('');
  const [description, setDescription] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [content, setContent] = useState('');
  const [importedName, setImportedName] = useState<string | undefined>();
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const ids = {
    id: useId(),
    desc: useId(),
    source: useId(),
    content: useId(),
  };

  const handleContentChange = (next: string) => {
    setContent(next);
    if (next.trimStart().startsWith('---\n')) {
      const parsed = extractFrontmatter(next);
      if (parsed.name && !id.trim()) setId(slugifySkillName(parsed.name));
      if (parsed.description && !description.trim()) setDescription(parsed.description);
    }
  };

  const importLocalFile = (file: File | undefined) => {
    if (!file) return;
    setError(undefined);
    void file
      .text()
      .then((raw) => {
        const parsed = extractFrontmatter(raw);
        setContent(raw);
        const fallbackId = slugifySkillName(file.name.replace(/\.(md|markdown|txt)$/i, ''));
        if (parsed.name) setId(slugifySkillName(parsed.name));
        else if (!id.trim() && fallbackId && fallbackId !== 'skill') setId(fallbackId);
        if (parsed.description) setDescription(parsed.description);
        setImportedName(file.name);
      })
      .catch(() => {
        setError(t('settings.skills.importFailed'));
      });
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = extractFrontmatter(content);
    const finalId = id.trim() || (parsed.name ? slugifySkillName(parsed.name) : '');
    const finalName = parsed.name || finalId;
    const finalDesc = description.trim() || parsed.description || '';
    const finalBody = parsed.body;
    if (!finalId) {
      setError(t('settings.form.requiredField', { field: t('settings.skills.idField') }));
      return;
    }
    if (!finalDesc) {
      setError(t('settings.form.requiredField', { field: t('settings.skills.descField') }));
      return;
    }
    if (!finalBody.trim()) {
      setError(t('settings.form.requiredField', { field: t('settings.skills.contentField') }));
      return;
    }
    setSaving(true);
    setError(undefined);
    void installSkill({
      id: finalId,
      ...(finalName ? { name: finalName } : {}),
      description: finalDesc,
      content: finalBody,
      ...(sourceUrl.trim() ? { sourceUrl: sourceUrl.trim() } : {}),
    }).then((res) => {
      setSaving(false);
      if (res.ok) {
        onInstalled(res.value);
      } else {
        setError(errorOf(res));
      }
    });
  };

  return (
    <form
      noValidate
      onSubmit={handleSubmit}
      onDragOver={(event) => {
        event.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        importLocalFile(event.dataTransfer.files[0]);
      }}
      className={`${cardClass} flex w-full flex-col gap-4 p-4 tablet:p-6 ${
        dragging ? 'border-accent bg-accent-soft/30' : ''
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-body font-semibold text-text-primary">
          {t('settings.skills.addTitle')}
        </h3>
        <input
          ref={fileInputRef}
          type="file"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          className="sr-only"
          onChange={(event) => {
            importLocalFile(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
        <Button
          type="button"
          variant="secondary"
          disabled={saving}
          onClick={() => fileInputRef.current?.click()}
        >
          <FileArrowUp aria-hidden size={16} />
          <span>{t('settings.skills.importFile')}</span>
        </Button>
      </div>
      <p className={noteClass}>
        {importedName
          ? t('settings.skills.importLoaded', { name: importedName })
          : t('settings.skills.importHint')}
      </p>

      <div className="flex flex-col gap-2">
        <label htmlFor={ids.id} className="text-secondary font-medium text-text-primary">
          {t('settings.skills.idField')}
        </label>
        <input
          id={ids.id}
          type="text"
          value={id}
          onChange={(e) => setId(e.target.value)}
          placeholder={t('settings.skills.idPlaceholder')}
          className={`${fieldClass} font-mono`}
          required
        />
      </div>

      <div className="flex flex-col gap-2">
        <label htmlFor={ids.desc} className="text-secondary font-medium text-text-primary">
          {t('settings.skills.descField')}
        </label>
        <input
          id={ids.desc}
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t('settings.skills.descPlaceholder')}
          className={fieldClass}
          required
        />
      </div>

      <div className="flex flex-col gap-2">
        <label htmlFor={ids.source} className="text-secondary font-medium text-text-primary">
          {t('settings.skills.sourceField')}
        </label>
        <input
          id={ids.source}
          type="url"
          value={sourceUrl}
          onChange={(e) => setSourceUrl(e.target.value)}
          placeholder={t('settings.skills.sourcePlaceholder')}
          className={`${fieldClass} font-mono`}
        />
      </div>

      <div className="flex flex-col gap-2">
        <label htmlFor={ids.content} className="text-secondary font-medium text-text-primary">
          {t('settings.skills.contentField')}
        </label>
        <textarea
          id={ids.content}
          rows={7}
          value={content}
          onChange={(e) => handleContentChange(e.target.value)}
          placeholder={t('settings.skills.contentPlaceholder')}
          className={`${fieldClass} min-h-32 py-3 font-mono text-secondary`}
          required
        />
      </div>

      {error && <Alert message={error} />}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant="primary"
          loading={saving}
          loadingLabel={t('settings.skills.installing')}
        >
          {t('settings.skills.install')}
        </Button>
        <Button type="button" variant="secondary" disabled={saving} onClick={onCancel}>
          {t('settings.skills.cancel')}
        </Button>
      </div>
    </form>
  );
}

export function SkillsSection({ now, settings }: { now: number; settings?: unknown }) {
  const [skills, setSkills] = useState<SkillSummary[] | undefined>();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const load = useCallback(() => {
    setRetrying(true);
    setError(undefined);
    void skillsList().then((res) => {
      setRetrying(false);
      if (res.ok) setSkills(res.value);
      else setError(errorOf(res, t('settings.loadFailed')));
    });
  }, []);

  useEffect(() => {
    load();
  }, [load, settings]);

  const handleToggled = (next: SkillSummary) => {
    setSkills((prev) => prev?.map((item) => (item.id === next.id ? next : item)));
  };

  const handleRemoved = (id: string) => {
    setSkills((prev) => prev?.filter((item) => item.id !== id));
  };

  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchId = useId();
  const trimmedQuery = query.trim().toLowerCase();
  const visibleSkills = (skills ?? []).filter(
    (s) =>
      !trimmedQuery ||
      s.name.toLowerCase().includes(trimmedQuery) ||
      s.id.toLowerCase().includes(trimmedQuery) ||
      s.description.toLowerCase().includes(trimmedQuery),
  );
  const enabledSkills = visibleSkills.filter((s) => s.enabled);
  const managedDisabled = visibleSkills.filter((s) => !s.enabled && s.origin === 'managed');
  const primarySkills = [...enabledSkills, ...managedDisabled];
  const externalDisabled = visibleSkills.filter((s) => !s.enabled && s.origin === 'external');
  const [externalOpen, setExternalOpen] = useState(false);
  const showExternalExpanded = externalOpen || Boolean(trimmedQuery);
  const showSearch = (skills?.length ?? 0) >= 6;

  const searchInput = showSearch ? (
    <div
      className={`flex min-h-11 items-center rounded-row border border-line bg-surface-card px-3 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent ${
        addOpen ? 'w-full' : 'min-w-48 flex-1'
      }`}
    >
      <label htmlFor={searchId} className="sr-only">
        {t('settings.skills.searchPlaceholder')}
      </label>
      <input
        id={searchId}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('settings.skills.searchPlaceholder')}
        className="min-h-11 min-w-0 flex-1 bg-transparent text-secondary text-text-primary placeholder:text-text-muted focus:outline-none"
      />
    </div>
  ) : null;

  return (
    <div className="flex flex-col gap-4">
      {addOpen ? (
        <>
          <AddSkillForm
            onInstalled={() => {
              setAddOpen(false);
              load();
            }}
            onCancel={() => setAddOpen(false)}
          />
          {searchInput}
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="secondary" onClick={() => setAddOpen(true)}>
            <Plus aria-hidden size={16} />
            <span>{t('settings.skills.addOpen')}</span>
          </Button>
          {searchInput}
        </div>
      )}

      {error && (
        <div className="flex flex-col gap-2">
          <Alert message={error} />
          <div className="flex">
            <Button
              type="button"
              variant="secondary"
              loading={retrying}
              loadingLabel={t('common.retrying')}
              onClick={load}
            >
              {t('settings.skills.retry')}
            </Button>
          </div>
        </div>
      )}

      {skills === undefined ? (
        error && !retrying ? null : (
          <div aria-busy className={`${cardClass} overflow-hidden`}>
            <p className="sr-only">{t('settings.skills.loading')}</p>
            <SkeletonRows />
          </div>
        )
      ) : skills.length === 0 ? (
        <p className={`px-1 ${noteClass}`}>{t('settings.skills.empty')}</p>
      ) : visibleSkills.length === 0 ? (
        <p className={`px-1 ${noteClass}`}>{t('settings.skills.searchEmpty')}</p>
      ) : (
        <>
          {primarySkills.length > 0 && (
            <div className="flex flex-col gap-3">
              <ul
                className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}
              >
                {primarySkills.map((skill) => (
                  <SkillRow
                    key={skill.id}
                    skill={skill}
                    now={now}
                    onToggled={handleToggled}
                    onRemoved={handleRemoved}
                  />
                ))}
              </ul>
            </div>
          )}

          {externalDisabled.length > 0 && (
            <div className="flex flex-col gap-3">
              <button
                type="button"
                aria-expanded={showExternalExpanded}
                onClick={() => setExternalOpen((v) => !v)}
                className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-row px-1 text-left text-secondary font-semibold text-text-secondary transition-colors hover:text-text-primary"
              >
                <span>
                  {t('settings.skills.externalCollapsed', { count: externalDisabled.length })}
                </span>
                <span className="text-caption font-normal text-text-muted">
                  {t(showExternalExpanded ? 'common.collapse' : 'common.expand')}
                </span>
              </button>
              {showExternalExpanded && (
                <ul
                  className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}
                >
                  {externalDisabled.map((skill) => (
                    <SkillRow
                      key={skill.id}
                      skill={skill}
                      now={now}
                      onToggled={handleToggled}
                      onRemoved={handleRemoved}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
