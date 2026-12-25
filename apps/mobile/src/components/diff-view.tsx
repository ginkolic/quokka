// Task workspace diff viewer (DESIGN 4, 5, 6): dedicated diff.added / diff.removed tokens
// (never status colors), per-file collapsible sections with added/removed totals (hiding zeros),
// monospace patches with line numbers, optional Markdown preview for .md files, and a fullscreen
// modal with collapsible files for reviewing larger diffs on narrow phones.
import {
  defaultDiffPreviewMode,
  isProseFile,
  parseDiffFiles,
  parseDiffLines,
  type DiffFile,
  type ParsedDiff,
} from '@quokka/client-core';
import type { TaskDiff, TaskFileContent } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { ArrowsOutSimple, CaretDown, GitDiff, X } from 'phosphor-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useQuokka } from '../state/quokka.tsx';
import { monoStyle, textStyle, useTheme, type MobileTheme } from '../theme/index.tsx';
import { Markdown } from './markdown.tsx';
import { Card, FullscreenModal, SegmentedControl } from './ui.tsx';

/** Parse `git diff --stat` lines into per-file added/removed counts when a full patch is unavailable. */
export function parseDiffStatFiles(raw: string | undefined): ParsedDiff {
  if (!raw) return { files: [], added: 0, removed: 0 };
  const files: DiffFile[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*([^|\r\n]+?)\s+\|\s+(\d+)\s+(\+*)(-*)\s*$/);
    if (!match) continue;
    const path = match[1]!.trim();
    const total = Number(match[2]);
    const plus = match[3]!.length;
    const minus = match[4]!.length;
    if (!path || !Number.isFinite(total)) continue;

    let added = 0;
    let removed = 0;
    if (plus + minus === 0) {
      added = 0;
      removed = 0;
    } else if (plus + minus === total) {
      added = plus;
      removed = minus;
    } else if (minus === 0) {
      added = total;
    } else if (plus === 0) {
      removed = total;
    } else {
      added = Math.round((total * plus) / (plus + minus));
      removed = Math.max(0, total - added);
    }
    files.push({ path, added, removed, lines: [], status: 'modified' });
    totalAdded += added;
    totalRemoved += removed;
  }

  return { files, added: totalAdded, removed: totalRemoved };
}

function splitFilePath(path: string): { name: string; dir: string } {
  const idx = path.lastIndexOf('/');
  if (idx < 0) return { name: path, dir: '' };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx + 1) };
}

function DiffCounts({ added, removed }: { added: number; removed: number }) {
  const theme = useTheme();
  if (added === 0 && removed === 0) return null;
  return (
    <View style={[styles.headerRow, { gap: theme.space['2'] }]}>
      {added > 0 && (
        <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['diff.added'] }]}>
          {`+${added}`}
        </Text>
      )}
      {removed > 0 && (
        <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['diff.removed'] }]}>
          {`−${removed}`}
        </Text>
      )}
    </View>
  );
}

function lineColor(kind: 'add' | 'remove' | 'hunk' | 'context', theme: MobileTheme): string {
  if (kind === 'add') return theme.color['diff.added'];
  if (kind === 'remove') return theme.color['diff.removed'];
  if (kind === 'hunk') return theme.color['text.muted'];
  return theme.color['text.primary'];
}

function isMarkdownDiffFile(file: Pick<DiffFile, 'path' | 'status'>): boolean {
  const lower = file.path.toLowerCase();
  return (lower.endsWith('.md') || lower.endsWith('.markdown')) && file.status !== 'deleted';
}

function PatchLines({ lines, wrapLines = false }: { lines: string[]; wrapLines?: boolean }) {
  const theme = useTheme();
  const parsed = useMemo(() => parseDiffLines(lines), [lines]);
  return (
    <View style={wrapLines ? { width: '100%' } : undefined}>
      {parsed.map((line, i) => (
        <View key={i} style={styles.patchRow}>
          <Text
            style={[
              monoStyle(theme, 'caption'),
              styles.lineNum,
              { color: theme.color['text.muted'] },
            ]}
          >
            {line.oldNum !== undefined ? String(line.oldNum) : ''}
          </Text>
          <Text
            style={[
              monoStyle(theme, 'caption'),
              styles.lineNum,
              { color: theme.color['text.muted'], marginRight: theme.space['2'] },
            ]}
          >
            {line.newNum !== undefined ? String(line.newNum) : ''}
          </Text>
          <Text
            selectable
            style={[
              monoStyle(theme, 'caption'),
              wrapLines ? { flex: 1, flexShrink: 1 } : undefined,
              { color: lineColor(line.kind, theme) },
            ]}
          >
            {line.text || ' '}
          </Text>
        </View>
      ))}
    </View>
  );
}

type PreviewCacheEntry =
  | { state: 'loading' }
  | { state: 'ready'; file: TaskFileContent }
  | { state: 'error'; message: string };

function DiffFileSection({
  file,
  expanded,
  onToggle,
  divider,
  unbounded = false,
  compactSingleHeader = false,
  previewMode,
  onTogglePreview,
  previewEntry,
}: {
  file: DiffFile;
  expanded: boolean;
  onToggle: () => void;
  divider: boolean;
  unbounded?: boolean;
  compactSingleHeader?: boolean;
  previewMode: boolean;
  onTogglePreview: (mode: boolean) => void;
  previewEntry?: PreviewCacheEntry | undefined;
}) {
  const theme = useTheme();
  const canPreviewMd = isMarkdownDiffFile(file);
  const wrapProse = isProseFile(file.path);
  const statusLabel =
    file.status === 'added'
      ? t('task.diffAddedBadge')
      : file.status === 'deleted'
        ? t('task.diffDeletedBadge')
        : undefined;
  const showHeader = !compactSingleHeader || Boolean(statusLabel) || canPreviewMd;

  return (
    <View
      style={{
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      {showHeader && (
        <View
          style={[
            styles.headerRow,
            {
              minHeight: compactSingleHeader ? 40 : theme.size.touch,
              paddingLeft: theme.space['3'],
              paddingRight: theme.space['2'],
              paddingVertical: compactSingleHeader ? theme.space['1'] : 0,
              gap: theme.space['2'],
              backgroundColor: theme.color['surface.card'],
            },
          ]}
        >
          {compactSingleHeader ? (
            <View style={styles.flex1}>
              {statusLabel && (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    {
                      color:
                        file.status === 'added'
                          ? theme.color['diff.added']
                          : theme.color['diff.removed'],
                    },
                  ]}
                >
                  {statusLabel}
                </Text>
              )}
            </View>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={onToggle}
              style={[
                styles.headerRow,
                styles.flex1,
                {
                  minHeight: theme.size.touch,
                  paddingVertical: theme.space['2'],
                  gap: theme.space['2'],
                },
              ]}
            >
              <View style={expanded ? styles.rotated : undefined}>
                <CaretDown size={14} color={theme.color['text.muted']} />
              </View>
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={[
                  monoStyle(theme, 'caption'),
                  styles.flex1,
                  { color: theme.color['text.primary'] },
                ]}
              >
                {file.path}
              </Text>
              {statusLabel && (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    {
                      color:
                        file.status === 'added'
                          ? theme.color['diff.added']
                          : theme.color['diff.removed'],
                    },
                  ]}
                >
                  {statusLabel}
                </Text>
              )}
              <DiffCounts added={file.added} removed={file.removed} />
            </Pressable>
          )}
          {canPreviewMd && expanded && (
            <SegmentedControl
              surface="page"
              accessibilityLabel={t('task.diffPreviewMode')}
              value={previewMode ? 'preview' : 'source'}
              onChange={(next) => onTogglePreview(next === 'preview')}
              options={[
                { value: 'source', label: t('task.diffSourceMode') },
                { value: 'preview', label: t('task.diffPreviewMode') },
              ]}
            />
          )}
        </View>
      )}
      {expanded &&
        (canPreviewMd && previewMode ? (
          unbounded ? (
            <View
              style={{
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.color.line,
                padding: theme.space['4'],
                backgroundColor: theme.color['surface.card'],
              }}
            >
              {!previewEntry || previewEntry.state === 'loading' ? (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('task.diffLoadingPreview')}
                </Text>
              ) : previewEntry.state === 'error' ? (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['status.failed'] },
                  ]}
                >
                  {previewEntry.message}
                </Text>
              ) : (
                <>
                  <Markdown>{previewEntry.file.content}</Markdown>
                  {previewEntry.file.truncated && (
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'], marginTop: theme.space['3'] },
                      ]}
                    >
                      {t('task.filesTruncated')}
                    </Text>
                  )}
                </>
              )}
            </View>
          ) : (
            <ScrollView
              nestedScrollEnabled
              style={{
                maxHeight: 320,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.color.line,
                backgroundColor: theme.color['surface.card'],
              }}
              contentContainerStyle={{ padding: theme.space['4'] }}
            >
              {!previewEntry || previewEntry.state === 'loading' ? (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('task.diffLoadingPreview')}
                </Text>
              ) : previewEntry.state === 'error' ? (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['status.failed'] },
                  ]}
                >
                  {previewEntry.message}
                </Text>
              ) : (
                <>
                  <Markdown>{previewEntry.file.content}</Markdown>
                  {previewEntry.file.truncated && (
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'], marginTop: theme.space['3'] },
                      ]}
                    >
                      {t('task.filesTruncated')}
                    </Text>
                  )}
                </>
              )}
            </ScrollView>
          )
        ) : unbounded ? (
          wrapProse ? (
            <View
              style={{
                padding: theme.space['3'],
                backgroundColor: theme.color['surface.sunken'],
              }}
            >
              <PatchLines lines={file.lines} wrapLines />
            </View>
          ) : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator
              contentContainerStyle={{ padding: theme.space['3'] }}
              style={{ backgroundColor: theme.color['surface.sunken'] }}
            >
              <PatchLines lines={file.lines} />
            </ScrollView>
          )
        ) : wrapProse ? (
          <ScrollView
            nestedScrollEnabled
            style={{
              maxHeight: 280,
              backgroundColor: theme.color['surface.sunken'],
            }}
            contentContainerStyle={{ padding: theme.space['3'] }}
          >
            <PatchLines lines={file.lines} wrapLines />
          </ScrollView>
        ) : (
          <ScrollView
            nestedScrollEnabled
            style={{
              maxHeight: 280,
              backgroundColor: theme.color['surface.sunken'],
            }}
          >
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator
              contentContainerStyle={{ padding: theme.space['3'] }}
            >
              <PatchLines lines={file.lines} />
            </ScrollView>
          </ScrollView>
        ))}
    </View>
  );
}

export function DiffView({
  taskId,
  diff,
  parsed: parsedProp,
  defaultOpen = false,
  openModalSignal = 0,
  borderless = false,
  surface = 'grouped',
}: {
  taskId: string;
  diff: TaskDiff;
  parsed?: ParsedDiff | undefined;
  defaultOpen?: boolean;
  openModalSignal?: number;
  /** Compact inline file list layout on phone task detail (Today redesign §4.1). */
  borderless?: boolean;
  /** Surface behind the card; `'page'` preserves the hairline border on surface.page. */
  surface?: 'grouped' | 'page';
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [open, setOpen] = useState(defaultOpen);
  const [fullscreen, setFullscreen] = useState(false);
  const [openFiles, setOpenFiles] = useState<Record<string, boolean>>({});
  const [modalOpenFiles, setModalOpenFiles] = useState<Record<string, boolean>>({});
  const [previewModes, setPreviewModes] = useState<Record<string, boolean>>({});
  const [previewCache, setPreviewCache] = useState<Record<string, PreviewCacheEntry>>({});
  const requestedPreviewsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (openModalSignal > 0) setFullscreen(true);
  }, [openModalSignal]);

  useEffect(() => {
    requestedPreviewsRef.current = new Set();
    setPreviewCache({});
    setPreviewModes({});
  }, [taskId, diff.patch]);

  const parsed = useMemo(() => {
    if (parsedProp) return parsedProp;
    const fromPatch = parseDiffFiles(diff);
    if (fromPatch.files.length > 0) return fromPatch;
    return parseDiffStatFiles(diff.stat);
  }, [parsedProp, diff]);
  const files = parsed.files;
  const singleFile = files.length === 1 ? files[0] : undefined;

  const loadPreview = (path: string) => {
    if (!client) return;
    if (requestedPreviewsRef.current.has(path)) return;
    requestedPreviewsRef.current.add(path);
    setPreviewCache((prev) => ({ ...prev, [path]: { state: 'loading' } }));
    void client.taskFile(taskId, path).then((res) => {
      setPreviewCache((prev) => ({
        ...prev,
        [path]: res.ok
          ? { state: 'ready', file: res.value }
          : { state: 'error', message: res.message ?? t('task.filesNotFound') },
      }));
    });
  };

  useEffect(() => {
    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx]!;
      if (!isMarkdownDiffFile(file)) continue;
      const preview = previewModes[file.path] ?? defaultDiffPreviewMode(file);
      if (!preview) continue;
      const openBorderless = borderless && Boolean(openFiles[file.path]);
      const openCard =
        !borderless && open && (files.length === 1 || (openFiles[file.path] ?? files.length <= 2));
      const openModal = fullscreen && (modalOpenFiles[file.path] ?? (files.length <= 6 || idx < 3));
      if (openBorderless || openCard || openModal) {
        loadPreview(file.path);
      }
    }
  }, [
    borderless,
    open,
    fullscreen,
    openFiles,
    modalOpenFiles,
    previewModes,
    files,
    taskId,
    diff.patch,
    client,
  ]);

  if (files.length === 0 && !diff.stat && !diff.patch) return null;
  const lines = diff.patch ? diff.patch.split('\n') : [];

  const effectivePreviewMode = (file: DiffFile) =>
    previewModes[file.path] ?? defaultDiffPreviewMode(file);

  const setFilePreviewMode = (path: string, mode: boolean) => {
    setPreviewModes((prev) => ({ ...prev, [path]: mode }));
    if (mode) loadPreview(path);
  };

  const isInlineOpen = (path: string) => openFiles[path] ?? files.length <= 2;
  const toggleInlineFile = (path: string) =>
    setOpenFiles((prev) => ({ ...prev, [path]: !isInlineOpen(path) }));

  const isModalOpen = (path: string, idx: number) =>
    modalOpenFiles[path] ?? (files.length <= 6 || idx < 3);
  const toggleModalFile = (path: string, idx: number) =>
    setModalOpenFiles((prev) => ({ ...prev, [path]: !isModalOpen(path, idx) }));

  const allModalExpanded =
    files.length > 0 && files.every((file, idx) => isModalOpen(file.path, idx));
  const toggleAllModal = () => {
    const next = !allModalExpanded;
    const map: Record<string, boolean> = {};
    for (const file of files) map[file.path] = next;
    setModalOpenFiles(map);
  };

  return (
    <>
      <View style={{ gap: theme.space['2'] }}>
        <View
          style={[styles.headerRow, { paddingHorizontal: theme.space['1'], gap: theme.space['2'] }]}
        >
          <View
            style={[styles.headerRow, styles.flex1, { gap: theme.space['2'], flexWrap: 'wrap' }]}
          >
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.muted'] },
              ]}
            >
              {files.length > 0
                ? t('task.p4.changesCount', { count: files.length })
                : t('task.p4.changesTitle')}
            </Text>
            {files.length > 0 && <DiffCounts added={parsed.added} removed={parsed.removed} />}
          </View>
          {borderless && lines.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('task.diffFullscreen')}
              onPress={() => setFullscreen(true)}
              style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <ArrowsOutSimple size={16} color={theme.color['text.muted']} />
            </Pressable>
          )}
        </View>

        {borderless && files.length > 0 ? (
          <Card
            style={{
              ...(surface === 'grouped' ? { borderWidth: 0 } : undefined),
              padding: theme.space['4'],
              gap: theme.space['3'],
            }}
          >
            {files.map((file, idx) => {
              const { name, dir } = splitFilePath(file.path);
              const expandable = file.lines.length > 0;
              const expanded = expandable && Boolean(openFiles[file.path]);
              return (
                <View key={`${file.path}-${idx}`} style={{ gap: theme.space['2'] }}>
                  <Pressable
                    disabled={!expandable}
                    accessibilityRole={expandable ? 'button' : undefined}
                    accessibilityState={expandable ? { expanded } : undefined}
                    onPress={() => toggleInlineFile(file.path)}
                    style={[styles.headerRow, { gap: theme.space['3'] }]}
                  >
                    <View style={styles.flex1}>
                      <Text
                        numberOfLines={1}
                        style={[
                          monoStyle(theme, 'secondary'),
                          { color: theme.color['text.primary'] },
                        ]}
                      >
                        {name}
                      </Text>
                      {dir ? (
                        <Text
                          numberOfLines={1}
                          style={[
                            monoStyle(theme, 'caption'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {dir}
                        </Text>
                      ) : null}
                    </View>
                    <DiffCounts added={file.added} removed={file.removed} />
                  </Pressable>
                  {expanded && (
                    <DiffFileSection
                      file={file}
                      expanded
                      onToggle={() => toggleInlineFile(file.path)}
                      divider={false}
                      compactSingleHeader
                      previewMode={effectivePreviewMode(file)}
                      onTogglePreview={(mode) => setFilePreviewMode(file.path, mode)}
                      previewEntry={previewCache[file.path]}
                    />
                  )}
                </View>
              );
            })}
            {diff.truncated && (
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('task.diffTruncated')}
              </Text>
            )}
          </Card>
        ) : (
          <Card style={borderless && surface === 'grouped' ? { borderWidth: 0 } : undefined}>
            <View style={[styles.headerRow, { minHeight: theme.size.touch }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                onPress={() => setOpen((v) => !v)}
                style={[
                  styles.headerRow,
                  styles.flex1,
                  {
                    minHeight: theme.size.touch,
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['2'],
                    gap: theme.space['2'],
                  },
                ]}
              >
                <View style={open ? styles.rotated : undefined}>
                  <CaretDown size={16} color={theme.color['text.muted']} />
                </View>
                <GitDiff size={16} color={theme.color['text.secondary']} />
                {singleFile ? (
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={[
                      monoStyle(theme, 'secondary'),
                      styles.flex1,
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {singleFile.path}
                  </Text>
                ) : (
                  <Text
                    numberOfLines={1}
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      styles.flex1,
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {files.length > 0
                      ? t('task.diffFilesCount', { count: files.length })
                      : t('task.diff')}
                  </Text>
                )}
                {files.length > 0 && <DiffCounts added={parsed.added} removed={parsed.removed} />}
              </Pressable>
              {lines.length > 0 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('task.diffFullscreen')}
                  onPress={() => setFullscreen(true)}
                  style={[
                    styles.iconBtn,
                    {
                      width: theme.size.touch,
                      height: theme.size.touch,
                      borderLeftWidth: StyleSheet.hairlineWidth,
                      borderLeftColor: theme.color.line,
                    },
                  ]}
                >
                  <ArrowsOutSimple size={16} color={theme.color['text.muted']} />
                </Pressable>
              )}
            </View>

            {open && (
              <View
                style={{
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.color.line,
                }}
              >
                {files.length > 0 ? (
                  <View>
                    {files.map((file, idx) => (
                      <DiffFileSection
                        key={`${file.path}-${idx}`}
                        file={file}
                        expanded={singleFile ? true : isInlineOpen(file.path)}
                        onToggle={() => toggleInlineFile(file.path)}
                        divider={idx > 0}
                        compactSingleHeader={Boolean(singleFile)}
                        previewMode={effectivePreviewMode(file)}
                        onTogglePreview={(mode) => setFilePreviewMode(file.path, mode)}
                        previewEntry={previewCache[file.path]}
                      />
                    ))}
                  </View>
                ) : (
                  <View
                    style={{
                      paddingHorizontal: theme.space['4'],
                      paddingVertical: theme.space['3'],
                      gap: theme.space['3'],
                    }}
                  >
                    {Boolean(diff.stat) && (
                      <ScrollView
                        nestedScrollEnabled
                        style={{
                          maxHeight: 320,
                          backgroundColor: theme.color['surface.sunken'],
                          borderRadius: theme.radius.mark,
                        }}
                      >
                        <ScrollView
                          horizontal
                          nestedScrollEnabled
                          showsHorizontalScrollIndicator
                          contentContainerStyle={{ padding: theme.space['3'] }}
                        >
                          <Text
                            selectable
                            style={[
                              monoStyle(theme, 'caption'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {diff.stat}
                          </Text>
                        </ScrollView>
                      </ScrollView>
                    )}

                    {lines.length > 0 && (
                      <ScrollView
                        nestedScrollEnabled
                        style={{
                          maxHeight: 340,
                          backgroundColor: theme.color['surface.sunken'],
                          borderRadius: theme.radius.mark,
                        }}
                      >
                        <ScrollView
                          horizontal
                          showsHorizontalScrollIndicator
                          contentContainerStyle={{ padding: theme.space['3'] }}
                        >
                          <PatchLines lines={lines} />
                        </ScrollView>
                      </ScrollView>
                    )}
                  </View>
                )}

                {diff.truncated && (
                  <View
                    style={{
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: theme.color.line,
                      paddingHorizontal: theme.space['4'],
                      paddingVertical: theme.space['2'],
                    }}
                  >
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('task.diffTruncated')}
                    </Text>
                  </View>
                )}
              </View>
            )}
          </Card>
        )}
      </View>

      <FullscreenModal
        visible={fullscreen}
        onClose={() => setFullscreen(false)}
        header={
          <View
            style={[
              styles.modalHeader,
              {
                minHeight: 56,
                paddingHorizontal: theme.space['4'],
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.color.line,
                gap: theme.space['2'],
              },
            ]}
          >
            <View style={[styles.flex1, { gap: 2 }]}>
              <Text
                style={[
                  textStyle(theme, 'heading', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('task.diff')}
              </Text>
              {files.length > 0 && (
                <View style={[styles.headerRow, { gap: theme.space['2'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('task.diffFilesCount', { count: files.length })}
                  </Text>
                  <DiffCounts added={parsed.added} removed={parsed.removed} />
                </View>
              )}
            </View>
            {files.length > 1 && (
              <Pressable
                accessibilityRole="button"
                onPress={toggleAllModal}
                style={{
                  minHeight: theme.size.touch,
                  paddingHorizontal: theme.space['2'],
                  justifyContent: 'center',
                }}
              >
                <Text
                  style={[
                    textStyle(theme, 'caption', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t(allModalExpanded ? 'task.diffCollapseAll' : 'task.diffExpandAll')}
                </Text>
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('mobile.common.close')}
              onPress={() => setFullscreen(false)}
              style={[styles.iconBtn, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <X size={20} color={theme.color['text.secondary']} />
            </Pressable>
          </View>
        }
      >
        <ScrollView style={styles.flex1}>
          {files.length > 0 ? (
            files.map((file, idx) => (
              <DiffFileSection
                key={`modal-${file.path}-${idx}`}
                file={file}
                expanded={isModalOpen(file.path, idx)}
                onToggle={() => toggleModalFile(file.path, idx)}
                divider={idx > 0}
                unbounded
                previewMode={Boolean(previewModes[file.path])}
                onTogglePreview={(mode) => setFilePreviewMode(file.path, mode)}
                previewEntry={previewCache[file.path]}
              />
            ))
          ) : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator
              contentContainerStyle={{ padding: theme.space['4'] }}
            >
              <PatchLines lines={lines} />
            </ScrollView>
          )}
        </ScrollView>
      </FullscreenModal>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  rotated: {
    transform: [{ rotate: '180deg' }],
  },
  patchRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  lineNum: {
    width: 30,
    textAlign: 'right',
    paddingRight: 6,
    opacity: 0.7,
  },
});
