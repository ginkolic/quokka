// Settings → Memory (DESIGN 1.1, 2, 5, 6, 7, 8, 9, 10, 12, 13, 15): view path-scoped L0/L1
// long-term memory, inspect source refs, edit inline, promote candidates, delete nodes, toggle
// automatic Dreaming, and trigger manual consolidation.
import {
  buildManualMemoryUri,
  dayAndTime,
  memoryDisplayLabel,
  requestChatJump,
  type ManualMemoryKind,
} from '@quokka/client-core';
import type { MemoryNode, MemoryView } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack, useRouter } from 'expo-router';
import {
  Archive,
  ArrowCounterClockwise,
  Brain,
  CaretDown,
  Check,
  CheckCircle,
  Clock,
  PencilSimple,
  Plus,
  Sparkle,
  Trash,
  XCircle,
} from 'phosphor-react-native';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert as NativeAlert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  Button,
  Card,
  CollapsibleText,
  LiveElapsed,
  MetaLine,
  OfflineBanner,
  SkeletonRows,
  Switch,
  WorkingRing,
} from '../../src/components/ui.tsx';
import { MobileProactivitySection } from '../../src/components/proactivity-section.tsx';
import { useNow, useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

type ApiResult = { ok: true } | { ok: false; status: number; message?: string };
const errorOf = (res: ApiResult) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('settings.failed'));

const ORIGIN_KEYS = {
  explicit: 'settings.memory.origin.explicit',
  dream: 'settings.memory.origin.dream',
  task: 'settings.memory.origin.task',
  approval: 'settings.memory.origin.approval',
} as const;

const RUN_STATUS_KEYS = {
  done: 'settings.memory.runStatus.done',
  running: 'settings.memory.runStatus.running',
  skipped: 'settings.memory.runStatus.skipped',
  failed: 'settings.memory.runStatus.failed',
} as const;

const ADD_KINDS: readonly ManualMemoryKind[] = ['user', 'repo', 'project', 'topic'];

const ADD_KIND_LABELS = {
  user: 'settings.memory.addKind.user',
  repo: 'settings.memory.addKind.repo',
  project: 'settings.memory.addKind.project',
  topic: 'settings.memory.addKind.topic',
} as const;

function MemoryRow({
  node,
  first,
  now,
  onUpdated,
  onArchived,
  onDeleted,
}: {
  node: MemoryNode;
  first: boolean;
  now: number;
  onUpdated: (next: MemoryNode) => void;
  onArchived?: ((node: MemoryNode) => void) | undefined;
  onDeleted: (id: string) => void;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { client } = useQuokka();
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [abstract, setAbstract] = useState(node.abstract);
  const [overview, setOverview] = useState(node.overview);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    setAbstract(node.abstract);
    setOverview(node.overview);
  }, [node.abstract, node.overview]);

  const runUpdate = async (change: {
    abstract?: string;
    overview?: string;
    status?: 'active' | 'archived';
  }) => {
    if (!client) return false;
    setBusy(true);
    setError(undefined);
    const res = await client.updateMemory(node.id, change);
    setBusy(false);
    if (!res.ok) {
      setError(errorOf(res));
      return false;
    }
    onUpdated(res.value);
    return true;
  };

  const displayLabel = memoryDisplayLabel(node);

  const confirmRestoreSuperseded = () => {
    NativeAlert.alert(
      t('settings.memory.restoreConfirmTitle'),
      t('settings.memory.restoreConfirmBody'),
      [
        { text: t('settings.memory.cancel'), style: 'cancel' },
        {
          text: t('settings.memory.restoreSuperseded'),
          onPress: () => {
            void runUpdate({ status: 'active' });
          },
        },
      ],
    );
  };

  const confirmDelete = () => {
    NativeAlert.alert(
      t('settings.memory.deleteTitle'),
      t('settings.memory.deleteBody', { uri: displayLabel ?? node.abstract }),
      [
        { text: t('settings.memory.cancel'), style: 'cancel' },
        {
          text: t('settings.memory.delete'),
          style: 'destructive',
          onPress: () => {
            if (!client) return;
            setBusy(true);
            setError(undefined);
            void client.deleteMemory(node.id).then((res) => {
              setBusy(false);
              if (!res.ok) setError(errorOf(res));
              else onDeleted(node.id);
            });
          },
        },
      ],
    );
  };

  const isCandidate = node.status === 'candidate';
  const isArchived = node.status === 'archived';
  const isSuperseded = node.status === 'superseded';
  const metaItems = [
    t(ORIGIN_KEYS[node.origin]),
    ...(node.evidenceCount > 1
      ? [t('settings.memory.evidence', { count: node.evidenceCount })]
      : []),
    t('settings.memory.updatedAt', { when: dayAndTime(node.updatedAt, now) }),
  ];

  return (
    <View
      style={{
        borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
        borderTopColor: theme.color.line,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={t(
          expanded ? 'settings.memory.collapseLabel' : 'settings.memory.expandLabel',
          { uri: displayLabel ?? node.abstract },
        )}
        onPress={() => setExpanded((open) => !open)}
        style={({ pressed }) => [
          styles.rowTop,
          {
            minHeight: theme.size.touch,
            padding: theme.space['4'],
            gap: theme.space['3'],
            backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
          },
        ]}
      >
        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
          {(displayLabel || isCandidate || isArchived || isSuperseded) && (
            <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
              {displayLabel && (
                <Text
                  numberOfLines={expanded ? undefined : 1}
                  ellipsizeMode="middle"
                  style={[
                    monoStyle(theme, 'caption'),
                    { flexShrink: 1, color: theme.color['text.muted'] },
                  ]}
                >
                  {displayLabel}
                </Text>
              )}
              {isCandidate && (
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['status.needsYou.soft'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <Clock size={16} color={theme.color['status.needsYou']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['status.needsYou'] },
                    ]}
                  >
                    {t('settings.memory.status.candidate')}
                  </Text>
                </View>
              )}
              {(isArchived || isSuperseded) && (
                <View
                  style={[
                    styles.badge,
                    {
                      backgroundColor: theme.color['surface.sunken'],
                      borderRadius: theme.radius.mark,
                      paddingHorizontal: theme.space['2'],
                      gap: theme.space['1'],
                    },
                  ]}
                >
                  <Archive size={16} color={theme.color['text.muted']} />
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t(
                      isSuperseded
                        ? 'settings.memory.status.superseded'
                        : 'settings.memory.status.archived',
                    )}
                  </Text>
                </View>
              )}
            </View>
          )}
          <Text
            numberOfLines={expanded ? undefined : 2}
            style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
          >
            {node.abstract}
          </Text>
          <MetaLine items={metaItems} />
        </View>
        <CaretDown
          size={16}
          color={theme.color['text.muted']}
          style={{ marginTop: 4, transform: [{ rotate: expanded ? '180deg' : '0deg' }] }}
        />
      </Pressable>

      {expanded && (
        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            backgroundColor: theme.color['surface.page'],
            padding: theme.space['4'],
            gap: theme.space['3'],
          }}
        >
          {editing ? (
            <View style={{ gap: theme.space['3'] }}>
              <View style={{ gap: theme.space['1'] }}>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.memory.abstractLabel')}
                </Text>
                <TextInput
                  value={abstract}
                  onChangeText={setAbstract}
                  maxLength={160}
                  editable={!busy}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    {
                      minHeight: theme.size.touch,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.card'],
                      borderColor: theme.color.line,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: theme.radius.button,
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['2'],
                    },
                  ]}
                />
              </View>
              <View style={{ gap: theme.space['1'] }}>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.memory.overviewLabel')}
                </Text>
                <TextInput
                  value={overview}
                  onChangeText={setOverview}
                  maxLength={2000}
                  multiline
                  textAlignVertical="top"
                  editable={!busy}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    {
                      minHeight: 112,
                      maxHeight: 220,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.card'],
                      borderColor: theme.color.line,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: theme.radius.button,
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['3'],
                    },
                  ]}
                />
              </View>
              <Alert message={error} />
              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                <Button
                  variant="primary"
                  disabled={busy}
                  onPress={() => {
                    void runUpdate({ abstract: abstract.trim(), overview: overview.trim() }).then(
                      (ok) => {
                        if (ok) setEditing(false);
                      },
                    );
                  }}
                >
                  {busy ? t('settings.memory.saving') : t('settings.memory.save')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onPress={() => {
                    setAbstract(node.abstract);
                    setOverview(node.overview);
                    setError(undefined);
                    setEditing(false);
                  }}
                >
                  {t('settings.memory.cancel')}
                </Button>
              </View>
            </View>
          ) : (
            <>
              <ScrollView nestedScrollEnabled style={{ maxHeight: 240 }}>
                <Text
                  selectable
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {node.overview}
                </Text>
              </ScrollView>

              {node.sourceRefs.length > 0 && (
                <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.memory.sources')}
                  </Text>
                  {node.sourceRefs.map((ref) => {
                    const key = `${ref.kind}:${ref.id}`;
                    const label =
                      ref.kind === 'task'
                        ? t('settings.memory.source.task', { id: ref.id.slice(0, 8) })
                        : ref.kind === 'chat'
                          ? t('settings.memory.source.chat', { id: ref.id })
                          : t('settings.memory.source.approval', { id: ref.id.slice(0, 8) });
                    return (
                      <Pressable
                        key={key}
                        accessibilityRole="link"
                        onPress={() => {
                          if (ref.kind === 'task') {
                            router.push({
                              pathname: '/tasks/[id]',
                              params: { id: ref.id, from: 'settings' },
                            });
                          } else if (ref.kind === 'chat') {
                            const msgId = Number(ref.id);
                            if (Number.isInteger(msgId) && msgId > 0) requestChatJump(msgId);
                            router.navigate('/');
                          } else {
                            router.push('/settings/audit');
                          }
                        }}
                        style={{
                          minHeight: theme.size.touch,
                          justifyContent: 'center',
                          backgroundColor: theme.color['surface.sunken'],
                          borderRadius: theme.radius.mark,
                          paddingHorizontal: theme.space['3'],
                          paddingVertical: theme.space['1'],
                        }}
                      >
                        <Text style={[monoStyle(theme, 'caption'), { color: theme.color.accent }]}>
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}

              <Alert message={error} />

              <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
                {isCandidate && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={() => void runUpdate({ status: 'active' })}
                  >
                    <Check size={16} color={theme.color['text.primary']} />
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {t('settings.memory.promote')}
                    </Text>
                  </Button>
                )}
                {(isArchived || isSuperseded) && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onPress={() => {
                      if (isSuperseded) confirmRestoreSuperseded();
                      else void runUpdate({ status: 'active' });
                    }}
                  >
                    <ArrowCounterClockwise size={16} color={theme.color['text.primary']} />
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.primary'] },
                      ]}
                    >
                      {t(
                        isSuperseded
                          ? 'settings.memory.restoreSuperseded'
                          : 'settings.memory.restore',
                      )}
                    </Text>
                  </Button>
                )}
                <Button
                  variant="secondary"
                  disabled={busy}
                  onPress={() => {
                    setError(undefined);
                    setEditing(true);
                  }}
                >
                  <PencilSimple size={16} color={theme.color['text.primary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.memory.edit')}
                  </Text>
                </Button>
                {node.status === 'active' && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onPress={() =>
                      void runUpdate({ status: 'archived' }).then((ok) => {
                        if (ok) onArchived?.(node);
                      })
                    }
                  >
                    <Archive size={16} color={theme.color['text.secondary']} />
                    <Text
                      style={[
                        textStyle(theme, 'secondary', 'medium'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {t('settings.memory.archive')}
                    </Text>
                  </Button>
                )}
                <Button variant="danger" disabled={busy} onPress={confirmDelete}>
                  <Trash size={16} color={theme.color['status.failed']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['status.failed'] },
                    ]}
                  >
                    {t('settings.memory.delete')}
                  </Text>
                </Button>
              </View>
            </>
          )}
        </View>
      )}
    </View>
  );
}

function AddMemoryCard({
  onCreated,
  onCancel,
}: {
  onCreated: () => Promise<void>;
  onCancel: () => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [kind, setKind] = useState<ManualMemoryKind>('user');
  const [target, setTarget] = useState('');
  const [abstract, setAbstract] = useState('');
  const [overview, setOverview] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const targetLabel =
    kind === 'repo'
      ? t('settings.memory.addTargetRepoLabel')
      : kind === 'project'
        ? t('settings.memory.addTargetProjectLabel')
        : t('settings.memory.addTargetTopicLabel');
  const targetPlaceholder =
    kind === 'repo'
      ? t('settings.memory.addTargetRepoPlaceholder')
      : kind === 'project'
        ? t('settings.memory.addTargetProjectPlaceholder')
        : t('settings.memory.addTargetTopicPlaceholder');

  const handleCreate = async () => {
    if (!client) return;
    setError(undefined);
    const built = buildManualMemoryUri(kind, target);
    if (!built.ok) {
      setError(t(built.errorKey));
      return;
    }
    const trimmedAbstract = abstract.trim();
    const trimmedOverview = overview.trim();
    if (!trimmedAbstract || !trimmedOverview) {
      setError(t('memory.badContent'));
      return;
    }
    setBusy(true);
    const res = await client.createMemory({
      uri: built.uri,
      abstract: trimmedAbstract,
      overview: trimmedOverview,
    });
    setBusy(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    await onCreated();
  };

  return (
    <Card style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['3'] }]}>
      <Text style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}>
        {t('settings.memory.addTitle')}
      </Text>
      <View style={{ gap: theme.space['1'] }}>
        <Text
          style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.secondary'] }]}
        >
          {t('settings.memory.addKindLabel')}
        </Text>
        <View accessibilityRole="radiogroup" style={[styles.wrapRow, { gap: theme.space['2'] }]}>
          {ADD_KINDS.map((option) => {
            const checked = kind === option;
            return (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ selected: checked }}
                disabled={busy}
                onPress={() => {
                  setKind(option);
                  setTarget('');
                  setError(undefined);
                }}
                style={{
                  minHeight: theme.size.touch,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: theme.space['1'],
                  paddingHorizontal: theme.space['3'],
                  borderRadius: theme.radius.button,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: checked ? theme.color.accent : theme.color.line,
                  backgroundColor: checked
                    ? theme.color['accent.soft']
                    : theme.color['surface.page'],
                }}
              >
                {checked && <Check size={14} color={theme.color.accent} />}
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: checked ? theme.color.accent : theme.color['text.secondary'] },
                  ]}
                >
                  {t(ADD_KIND_LABELS[option])}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {kind === 'user' ? (
        <Text
          style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('settings.memory.addUserHint')}
        </Text>
      ) : (
        <View style={{ gap: theme.space['1'] }}>
          <Text
            style={[
              textStyle(theme, 'caption', 'medium'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {targetLabel}
          </Text>
          <TextInput
            value={target}
            onChangeText={(next) => {
              setTarget(next);
              if (error) setError(undefined);
            }}
            placeholder={targetPlaceholder}
            placeholderTextColor={theme.color['text.muted']}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              {
                minHeight: theme.size.touch,
                color: theme.color['text.primary'],
                backgroundColor: theme.color['surface.page'],
                borderColor: theme.color.line,
                borderWidth: StyleSheet.hairlineWidth,
                borderRadius: theme.radius.button,
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['2'],
              },
            ]}
          />
        </View>
      )}

      <View style={{ gap: theme.space['1'] }}>
        <Text
          style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.secondary'] }]}
        >
          {t('settings.memory.abstractLabel')}
        </Text>
        <TextInput
          value={abstract}
          onChangeText={(next) => {
            setAbstract(next);
            if (error) setError(undefined);
          }}
          placeholder={t('settings.memory.addAbstractPlaceholder')}
          placeholderTextColor={theme.color['text.muted']}
          maxLength={160}
          editable={!busy}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            {
              minHeight: theme.size.touch,
              color: theme.color['text.primary'],
              backgroundColor: theme.color['surface.page'],
              borderColor: theme.color.line,
              borderWidth: StyleSheet.hairlineWidth,
              borderRadius: theme.radius.button,
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['2'],
            },
          ]}
        />
      </View>

      <View style={{ gap: theme.space['1'] }}>
        <Text
          style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.secondary'] }]}
        >
          {t('settings.memory.overviewLabel')}
        </Text>
        <TextInput
          value={overview}
          onChangeText={(next) => {
            setOverview(next);
            if (error) setError(undefined);
          }}
          placeholder={t('settings.memory.addOverviewPlaceholder')}
          placeholderTextColor={theme.color['text.muted']}
          maxLength={2000}
          multiline
          textAlignVertical="top"
          editable={!busy}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            {
              minHeight: 112,
              maxHeight: 220,
              color: theme.color['text.primary'],
              backgroundColor: theme.color['surface.page'],
              borderColor: theme.color.line,
              borderWidth: StyleSheet.hairlineWidth,
              borderRadius: theme.radius.button,
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['3'],
            },
          ]}
        />
      </View>

      <Alert message={error} />

      <View style={[styles.wrapRow, { gap: theme.space['2'] }]}>
        <Button
          variant="primary"
          disabled={busy}
          onPress={() => {
            void handleCreate();
          }}
        >
          {busy ? t('settings.memory.saving') : t('settings.memory.save')}
        </Button>
        <Button variant="secondary" disabled={busy} onPress={onCancel}>
          {t('settings.memory.cancel')}
        </Button>
      </View>
    </Card>
  );
}

function MemoryGroup({
  title,
  nodes,
  now,
  onUpdated,
  onArchived,
  onDeleted,
}: {
  title: string;
  nodes: MemoryNode[];
  now: number;
  onUpdated: (next: MemoryNode) => void;
  onArchived?: ((node: MemoryNode) => void) | undefined;
  onDeleted: (id: string) => void;
}) {
  const theme = useTheme();
  if (nodes.length === 0) return null;
  return (
    <View style={{ gap: theme.space['2'] }}>
      <Text
        style={[
          textStyle(theme, 'secondary', 'medium'),
          { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
        ]}
      >
        {title}
      </Text>
      <Card style={styles.borderlessCard}>
        {nodes.map((node, idx) => (
          <MemoryRow
            key={node.id}
            node={node}
            first={idx === 0}
            now={now}
            onUpdated={onUpdated}
            onArchived={onArchived}
            onDeleted={onDeleted}
          />
        ))}
      </Card>
    </View>
  );
}

export default function MemorySettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const now = useNow(30_000);
  const { client, state } = useQuokka();
  const [view, setView] = useState<MemoryView | undefined>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [dreaming, setDreaming] = useState(false);
  const [dreamNotice, setDreamNotice] = useState<string | undefined>();
  const [archivedUndoId, setArchivedUndoId] = useState<string | undefined>();
  const [togglingDream, setTogglingDream] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [adding, setAdding] = useState(false);
  const [proactivityTick, setProactivityTick] = useState(0);
  const reqSeq = useRef(0);

  const load = useCallback(async () => {
    if (!client) return;
    const seq = ++reqSeq.current;
    setError(undefined);
    const res = await client.memoryView();
    if (seq !== reqSeq.current) return;
    setLoading(false);
    setRefreshing(false);
    if (!res.ok) {
      setError(res.status === 0 ? t('needsYou.readOffline') : errorOf(res));
      return;
    }
    setView(res.value);
  }, [client]);

  useEffect(() => {
    void load();
  }, [load, state.settings]);

  const handleToggleAuto = async (enabled: boolean) => {
    if (!client) return;
    setTogglingDream(true);
    setError(undefined);
    const res = await client.setMemoryDreamConfig(enabled);
    setTogglingDream(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    setView(res.value);
  };

  const handleDreamNow = async () => {
    if (!client) return;
    setDreaming(true);
    setDreamNotice(undefined);
    setError(undefined);
    const res = await client.runMemoryDream();
    setDreaming(false);
    if (!res.ok) {
      setError(errorOf(res));
      return;
    }
    if (res.value.summary) {
      setDreamNotice(t('settings.memory.dreamDoneHint', { summary: res.value.summary }));
    }
    setProactivityTick((n) => n + 1);
    await load();
  };

  const handleUpdated = (next: MemoryNode) => {
    setView((prev) =>
      prev ? { ...prev, nodes: prev.nodes.map((n) => (n.id === next.id ? next : n)) } : prev,
    );
    // Promoting or restoring to `active` may supersede an existing active node at the same URI.
    if (next.status === 'active') void load();
  };

  const handleDeleted = (id: string) => {
    setView((prev) => (prev ? { ...prev, nodes: prev.nodes.filter((n) => n.id !== id) } : prev));
  };

  const active = view?.nodes.filter((n) => n.status === 'active') ?? [];
  const userNodes = active.filter((n) => n.scope === 'user');
  const repoNodes = active.filter((n) => n.scope === 'repo');
  const topicNodes = active.filter((n) => n.scope === 'topic');
  const candidates = view?.nodes.filter((n) => n.status === 'candidate') ?? [];
  const archived =
    view?.nodes.filter((n) => n.status === 'archived' || n.status === 'superseded') ?? [];
  const hasVisible = active.length > 0 || candidates.length > 0;
  const isDreaming = dreaming || Boolean(view?.dreaming);

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerBackTitle: t('nav.settings'),
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerTintColor: theme.color['text.primary'],
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        contentContainerStyle={{
          padding: theme.space['4'],
          paddingBottom: theme.space['6'] + insets.bottom,
          gap: theme.space['4'],
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              setProactivityTick((n) => n + 1);
              void load();
            }}
            tintColor={theme.color.accent}
          />
        }
      >
        <Text
          accessibilityRole="header"
          style={[textStyle(theme, 'display', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {t('settings.memory.title')}
        </Text>

        {state.connection === 'reconnecting' && view !== undefined && (
          <OfflineBanner message={t('needsYou.offline')} />
        )}

        {loading && !view ? (
          <SkeletonRows count={3} />
        ) : !view ? (
          <Card
            style={[
              styles.borderlessCard,
              { padding: theme.space['4'], gap: theme.space['3'], alignItems: 'flex-start' },
            ]}
          >
            <Alert message={error ?? t('settings.failed')} />
            <Button
              variant="secondary"
              onPress={() => {
                setLoading(true);
                void load();
              }}
            >
              {t('settings.memory.retry')}
            </Button>
          </Card>
        ) : (
          <>
            <Card
              style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['4'] }]}
            >
              <View style={[styles.rowCenter, { gap: theme.space['3'] }]}>
                <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'body', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.memory.autoDream')}
                  </Text>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('settings.memory.autoDreamBody')}
                  </Text>
                </View>
                <Switch
                  checked={view.dreamEnabled}
                  disabled={togglingDream}
                  accessibilityLabel={t('settings.memory.autoDream')}
                  onCheckedChange={(on) => void handleToggleAuto(on)}
                />
              </View>
              <View style={[styles.wrapRow, { gap: theme.space['2'], alignItems: 'center' }]}>
                <Button
                  variant="secondary"
                  loading={isDreaming}
                  loadingLabel={t('settings.memory.dreaming')}
                  onPress={() => void handleDreamNow()}
                >
                  <Sparkle size={16} color={theme.color['text.primary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.memory.dreamNow')}
                  </Text>
                </Button>
                <Button variant="secondary" onPress={() => setAdding((open) => !open)}>
                  <Plus size={16} color={theme.color['text.primary']} />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {t('settings.memory.addButton')}
                  </Text>
                </Button>
                {isDreaming && (
                  <LiveElapsed
                    since={view.runs.find((r) => r.status === 'running')?.startedAt}
                    thresholdSec={2}
                  />
                )}
              </View>
              {dreamNotice && (
                <Text
                  numberOfLines={3}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {dreamNotice}
                </Text>
              )}
              <Alert message={error} />
            </Card>

            {adding && (
              <AddMemoryCard
                onCreated={async () => {
                  setAdding(false);
                  await load();
                }}
                onCancel={() => setAdding(false)}
              />
            )}

            {archivedUndoId && (
              <Card
                style={[
                  styles.borderlessCard,
                  styles.rowCenter,
                  {
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['3'],
                    gap: theme.space['2'],
                    justifyContent: 'space-between',
                  },
                ]}
              >
                <Text
                  style={[
                    styles.flex1,
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('settings.memory.archivedFeedback')}
                </Text>
                <Button
                  variant="ghost"
                  onPress={() => {
                    if (!client) return;
                    const id = archivedUndoId;
                    setArchivedUndoId(undefined);
                    void client.updateMemory(id, { status: 'active' }).then((res) => {
                      if (res.ok) handleUpdated(res.value);
                    });
                  }}
                >
                  {t('settings.memory.undoArchive')}
                </Button>
              </Card>
            )}

            {!hasVisible ? (
              <Card
                style={[
                  styles.borderlessCard,
                  { padding: theme.space['6'], gap: theme.space['2'] },
                ]}
              >
                <Brain size={20} color={theme.color['text.muted']} />
                <Text
                  style={[
                    textStyle(theme, 'body', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.memory.emptyTitle')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {t('settings.memory.emptyBody')}
                </Text>
              </Card>
            ) : (
              <View style={{ gap: theme.space['4'] }}>
                <MemoryGroup
                  title={t('settings.memory.group.user')}
                  nodes={userNodes}
                  now={now}
                  onUpdated={handleUpdated}
                  onArchived={(n) => setArchivedUndoId(n.id)}
                  onDeleted={handleDeleted}
                />
                <MemoryGroup
                  title={t('settings.memory.group.repo')}
                  nodes={repoNodes}
                  now={now}
                  onUpdated={handleUpdated}
                  onArchived={(n) => setArchivedUndoId(n.id)}
                  onDeleted={handleDeleted}
                />
                <MemoryGroup
                  title={t('settings.memory.group.topic')}
                  nodes={topicNodes}
                  now={now}
                  onUpdated={handleUpdated}
                  onArchived={(n) => setArchivedUndoId(n.id)}
                  onDeleted={handleDeleted}
                />
                <MemoryGroup
                  title={t('settings.memory.group.candidate')}
                  nodes={candidates}
                  now={now}
                  onUpdated={handleUpdated}
                  onDeleted={handleDeleted}
                />
              </View>
            )}

            {archived.length > 0 && (
              <View style={{ gap: theme.space['2'] }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showArchived }}
                  onPress={() => setShowArchived((open) => !open)}
                  style={[
                    styles.rowCenter,
                    {
                      minHeight: theme.size.touch,
                      gap: theme.space['2'],
                      paddingHorizontal: theme.space['1'],
                    },
                  ]}
                >
                  <CaretDown
                    size={16}
                    color={theme.color['text.secondary']}
                    style={{ transform: [{ rotate: showArchived ? '180deg' : '0deg' }] }}
                  />
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('settings.memory.archivedToggle')}
                  </Text>
                </Pressable>
                {showArchived && (
                  <Card style={styles.borderlessCard}>
                    {archived.map((node, idx) => (
                      <MemoryRow
                        key={node.id}
                        node={node}
                        first={idx === 0}
                        now={now}
                        onUpdated={handleUpdated}
                        onDeleted={handleDeleted}
                      />
                    ))}
                  </Card>
                )}
              </View>
            )}

            <MobileProactivitySection now={now} refreshKey={proactivityTick} />

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.memory.runsTitle')}
              </Text>
              {view.runs.length === 0 ? (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('settings.memory.runsEmpty')}
                </Text>
              ) : (
                <Card style={styles.borderlessCard}>
                  {view.runs.slice(0, 8).map((run, idx) => {
                    const running = run.status === 'running';
                    const Icon =
                      run.status === 'done'
                        ? CheckCircle
                        : run.status === 'failed'
                          ? XCircle
                          : Clock;
                    const color =
                      run.status === 'done'
                        ? theme.color['status.done']
                        : run.status === 'failed'
                          ? theme.color['status.failed']
                          : theme.color['text.muted'];
                    return (
                      <View
                        key={run.id}
                        style={[
                          styles.rowTop,
                          {
                            padding: theme.space['4'],
                            gap: theme.space['3'],
                            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                            borderTopColor: theme.color.line,
                          },
                        ]}
                      >
                        {running ? (
                          <WorkingRing
                            size={12}
                            borderWidth={2}
                            color={theme.color.accent}
                            style={{ marginTop: 5 }}
                          />
                        ) : (
                          <Icon size={16} color={color} style={{ marginTop: 3 }} />
                        )}
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <CollapsibleText
                            text={run.summary ?? run.error ?? t(RUN_STATUS_KEYS[run.status])}
                            maxLines={3}
                            maxChars={180}
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.primary'] },
                            ]}
                          />
                          <MetaLine
                            items={[
                              t(
                                run.trigger === 'manual'
                                  ? 'settings.memory.runTrigger.manual'
                                  : 'settings.memory.runTrigger.auto',
                              ),
                              t(RUN_STATUS_KEYS[run.status]),
                              running ? (
                                <LiveElapsed since={run.startedAt} thresholdSec={0} />
                              ) : (
                                dayAndTime(run.finishedAt ?? run.startedAt, now)
                              ),
                            ]}
                          />
                        </View>
                      </View>
                    );
                  })}
                </Card>
              )}
            </View>
          </>
        )}
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  borderlessCard: {
    borderWidth: 0,
  },
  rowCenter: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  wrapRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 2,
  },
});
