// Settings → Audit trail (PhoneRecord board, #109, #117): segmented filter, task-grouped entries,
// collapsed workspace reads/writes, undo with unavailable reason, ask-next-time / revoke guarded
// by useSettle, and "‹ 今天" back navigation when opened from Today.
import {
  clockTime,
  fetchTodayAutoAllowedSummary,
  todayAutoAllowedBody,
  formatAuditReasonMeta,
  localDayStartIso,
} from '@quokka/client-core';
import type {
  Approval,
  AuditEntry,
  AuditFilter,
  AuditTaskGroup,
  EffectKind,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import {
  ArrowCounterClockwise,
  CaretRight,
  Clock,
  MagnifyingGlass,
  Prohibit,
  X,
  XCircle,
} from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  OfflineBanner,
  SegmentedControl,
  SkeletonRows,
  useSettle,
  type SegmentedOption,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const CONFIRM_FLOOR_EFFECTS = new Set<EffectKind>([
  'sends-as-user',
  'money',
  'irreversible',
  'public',
]);

function isConfirmFloor(effect: EffectKind): boolean {
  return CONFIRM_FLOOR_EFFECTS.has(effect);
}

function formatActor(actor: string): string {
  if (actor === 'assistant') return t('settings.audit.actorAssistant');
  if (actor === 'user') return t('settings.audit.actorUser');
  if (actor === 'routine') return t('settings.audit.actorRoutine');
  if (actor.startsWith('worker:')) return actor.slice('worker:'.length);
  if (actor.startsWith('tool:')) {
    const name = actor.slice('tool:'.length);
    if (name === 'git') return t('settings.audit.actorGit');
    if (name === 'github') return t('settings.audit.actorGithub');
    if (name === 'feishu') return t('settings.audit.actorFeishu');
    if (name === 'memory') return t('settings.audit.actorMemory');
    if (name === 'routines') return t('settings.audit.actorRoutines');
    if (name === 'settings') return t('settings.audit.actorSettings');
    return name;
  }
  return actor;
}

function decisionLabel(entry: AuditEntry): string {
  if (entry.decision === 'denied')
    return entry.decidedBy === 'rule' ? t('settings.audit.blocked') : t('settings.audit.denied');
  if (entry.decision === 'expired') return t('settings.audit.expired');
  if (entry.decision === 'proposed') return t('settings.audit.proposed');
  if (entry.decision === 'revised') return t('settings.audit.revised');
  if (entry.decision === 'approved') return t('settings.audit.approved');
  if (entry.decidedBy === 'user') return t('settings.audit.byUser');
  if (entry.decidedBy === 'grant') return t('settings.audit.byGrant');
  if (entry.decidedBy === 'approval-model') return t('settings.audit.byModel');
  if (entry.decidedBy === 'request') return t('settings.audit.byRequest');
  return t('settings.audit.byMode');
}

function mergeGroups(
  existing: readonly AuditTaskGroup[],
  incoming: readonly AuditTaskGroup[],
): AuditTaskGroup[] {
  const result = existing.map((g) => ({ ...g, entries: [...g.entries] }));
  const byKey = new Map(result.map((g) => [g.key, g]));
  for (const group of incoming) {
    const target = byKey.get(group.key);
    if (!target) {
      const clone: AuditTaskGroup = { ...group, entries: [...group.entries] };
      byKey.set(clone.key, clone);
      result.push(clone);
    } else {
      const seen = new Set(target.entries.map((e) => e.id));
      for (const entry of group.entries) {
        if (!seen.has(entry.id)) {
          target.entries.push(entry);
          seen.add(entry.id);
        }
      }
    }
  }
  return result;
}

function AuditStepRow({
  entry,
  divider,
  onUndo,
  onAskNextTime,
  onRevokeAskRule,
}: {
  entry: AuditEntry;
  divider: boolean;
  onUndo: (id: number) => Promise<void>;
  onAskNextTime: (id: number) => Promise<void>;
  onRevokeAskRule: (ruleId: number) => Promise<void>;
}) {
  const theme = useTheme();
  const router = useRouter();
  const settle = useSettle();
  const [busy, setBusy] = useState(false);

  const actor = formatActor(entry.actor);
  const showUndo = !entry.undone && entry.canUndo === true;
  const undoReason =
    !entry.undone && !entry.canUndo && entry.decision === 'allowed' && entry.decidedBy !== 'user'
      ? entry.undoUnavailableReason
      : undefined;
  const confirmFloor = isConfirmFloor(entry.effect);
  const showRevokeRule = !confirmFloor && entry.askRuleId !== undefined;
  const showAskNext =
    !confirmFloor && entry.askRuleId === undefined && entry.canAskNextTime === true;
  // The worker took this step under its own approval setting: only that makes it ask first.
  const showWorkerApproval =
    entry.effect !== 'read-only' && entry.reasonCode === 'auto_allowed_worker_autonomous';
  const showDecision =
    entry.decision === 'denied' ||
    entry.decision === 'expired' ||
    entry.decision === 'approved' ||
    entry.decision === 'proposed' ||
    entry.decision === 'revised';
  const decision = decisionLabel(entry);
  const reasonMeta = formatAuditReasonMeta(entry);

  const runAction = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    void work().finally(() => setBusy(false));
  };

  return (
    <View
      style={{
        paddingVertical: theme.space['3'],
        gap: theme.space['1'],
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      <View style={[styles.topRow, { gap: theme.space['3'] }]}>
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { width: 44, color: theme.color['text.muted'] },
          ]}
        >
          {clockTime(entry.at)}
        </Text>
        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
          <Text
            style={[
              textStyle(theme, 'body', 'regular'),
              {
                color: entry.undone ? theme.color['text.muted'] : theme.color['text.primary'],
              },
            ]}
          >
            <Text style={{ color: theme.color['text.secondary'] }}>{actor} </Text>
            {entry.what}
          </Text>
          {entry.target && (
            <Text
              numberOfLines={2}
              style={[monoStyle(theme, 'secondary'), { color: theme.color['text.secondary'] }]}
            >
              {entry.target}
            </Text>
          )}
          {showDecision && (
            <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
              {entry.decision === 'denied' && (
                <Prohibit size={16} color={theme.color['status.needsYou']} />
              )}
              {entry.decision === 'expired' && (
                <Clock size={16} color={theme.color['status.needsYou']} />
              )}
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  {
                    color:
                      entry.decision === 'denied' || entry.decision === 'expired'
                        ? theme.color['status.needsYou']
                        : theme.color['text.secondary'],
                  },
                ]}
              >
                {decision}
              </Text>
            </View>
          )}
          {reasonMeta && (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {reasonMeta}
            </Text>
          )}
          {entry.outcome === 'failed' && (
            <View style={[styles.topRow, { gap: theme.space['1'] }]}>
              <XCircle
                size={16}
                color={theme.color['status.failed']}
                style={{ marginTop: 2, flexShrink: 0 }}
              />
              <View style={styles.flex1}>
                <CollapsibleText
                  text={
                    entry.detail
                      ? t('settings.audit.failedDetail', { detail: entry.detail })
                      : t('settings.audit.failed')
                  }
                  maxLines={3}
                  maxChars={180}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['status.failed'] },
                  ]}
                />
              </View>
            </View>
          )}
          {showRevokeRule && (
            <Text style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color.accent }]}>
              {t('audit.action.willAskNextTime')}
            </Text>
          )}
          {undoReason && (
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {undoReason}
            </Text>
          )}
        </View>
      </View>

      {(entry.undone || showUndo || showAskNext || showRevokeRule || showWorkerApproval) && (
        <View style={[styles.actionsRow, { gap: theme.space['2'] }]}>
          {entry.undone && (
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'], paddingHorizontal: theme.space['2'] },
              ]}
            >
              {t('audit.action.undone')}
            </Text>
          )}
          {showUndo && (
            <Button
              variant="ghost"
              disabled={busy}
              onPress={settle.guard(() => runAction(() => onUndo(entry.id)), { moves: true })}
            >
              <ArrowCounterClockwise size={16} color={theme.color['text.secondary']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('audit.action.undo')}
              </Text>
            </Button>
          )}
          {showAskNext && (
            <Button
              variant="ghost"
              disabled={busy}
              onPress={settle.guard(() => runAction(() => onAskNextTime(entry.id)), {
                moves: true,
              })}
            >
              {t('audit.action.askNextTime')}
            </Button>
          )}
          {showWorkerApproval && (
            <Button
              variant="ghost"
              accessibilityLabel={t('audit.action.changeWorkerApprovalLabel', { runtime: actor })}
              onPress={() => router.push('/settings/workers')}
            >
              {t('audit.action.changeWorkerApproval')}
            </Button>
          )}
          {showRevokeRule && entry.askRuleId !== undefined && (
            <Button
              variant="ghost"
              disabled={busy}
              onPress={settle.guard(() => runAction(() => onRevokeAskRule(entry.askRuleId!)), {
                moves: true,
              })}
            >
              {t('audit.action.revokeRule')}
            </Button>
          )}
        </View>
      )}
    </View>
  );
}

function AuditGroupCard({
  group,
  waitingApprovals,
  onUndo,
  onAskNextTime,
  onRevokeAskRule,
}: {
  group: AuditTaskGroup;
  waitingApprovals: readonly Approval[];
  onUndo: (id: number) => Promise<void>;
  onAskNextTime: (id: number) => Promise<void>;
  onRevokeAskRule: (ruleId: number) => Promise<void>;
}) {
  const theme = useTheme();
  const router = useRouter();
  const [wsOpen, setWsOpen] = useState(false);

  const { autoNonWorkspace, workspace, other } = useMemo(() => {
    const autoList: AuditEntry[] = [];
    const wsList: AuditEntry[] = [];
    const otherList: AuditEntry[] = [];
    for (const entry of group.entries) {
      const autoAllowed = entry.decision === 'allowed' && entry.decidedBy !== 'user';
      if (autoAllowed && entry.allowReason === 'workspace') wsList.push(entry);
      else if (autoAllowed) autoList.push(entry);
      else otherList.push(entry);
    }
    return { autoNonWorkspace: autoList, workspace: wsList, other: otherList };
  }, [group.entries]);

  const hasModelAuto = autoNonWorkspace.every((e) => e.allowReason === 'approval-model');
  const actorLabel = group.actor ? formatActor(group.actor) : undefined;
  const countLabel = actorLabel
    ? t('settings.audit.groupActorSteps', { actor: actorLabel, count: group.entries.length })
    : t('settings.audit.groupSteps', { count: group.entries.length });

  return (
    <View style={{ gap: theme.space['3'] }}>
      <View
        style={[styles.groupHeader, { paddingHorizontal: theme.space['1'], gap: theme.space['3'] }]}
      >
        <Pressable
          disabled={!group.taskId}
          onPress={() => {
            if (group.taskId)
              router.push({
                pathname: '/tasks/[id]',
                params: { id: group.taskId, from: 'settings' },
              });
          }}
          style={styles.flex1}
        >
          <Text
            numberOfLines={2}
            style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
          >
            {group.title}
          </Text>
        </Pressable>
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'], flexShrink: 0 },
          ]}
        >
          {countLabel}
        </Text>
      </View>

      <Card
        style={{
          borderWidth: 0,
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['1'],
          paddingBottom: theme.space['2'],
        }}
      >
        {autoNonWorkspace.length > 0 && (
          <View>
            <Text
              style={[
                textStyle(theme, 'caption', 'medium'),
                { color: theme.color['text.muted'], paddingTop: theme.space['2'] },
              ]}
            >
              {t(hasModelAuto ? 'settings.audit.autoSubgroup' : 'settings.audit.ruleSubgroup', {
                count: autoNonWorkspace.length,
              })}
            </Text>
            {autoNonWorkspace.map((entry, idx) => (
              <AuditStepRow
                key={entry.id}
                entry={entry}
                divider={idx > 0}
                onUndo={onUndo}
                onAskNextTime={onAskNextTime}
                onRevokeAskRule={onRevokeAskRule}
              />
            ))}
          </View>
        )}

        {workspace.length > 0 && (
          <View
            style={{
              borderTopWidth: autoNonWorkspace.length > 0 ? StyleSheet.hairlineWidth : 0,
              borderTopColor: theme.color.line,
              marginTop: autoNonWorkspace.length > 0 ? theme.space['1'] : 0,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: wsOpen }}
              onPress={() => setWsOpen((open) => !open)}
              style={[styles.inlineRow, { minHeight: 48, gap: theme.space['2'] }]}
            >
              <Text
                style={[
                  styles.flex1,
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.audit.workspaceGroup', { count: workspace.length })}
              </Text>
              <View style={wsOpen ? styles.rotated90 : undefined}>
                <CaretRight size={16} color={theme.color['text.secondary']} />
              </View>
            </Pressable>
            {wsOpen &&
              workspace.map((entry, idx) => (
                <AuditStepRow
                  key={entry.id}
                  entry={entry}
                  divider={idx > 0}
                  onUndo={onUndo}
                  onAskNextTime={onAskNextTime}
                  onRevokeAskRule={onRevokeAskRule}
                />
              ))}
          </View>
        )}

        {other.length > 0 && (
          <View
            style={{
              borderTopWidth:
                autoNonWorkspace.length > 0 || workspace.length > 0 ? StyleSheet.hairlineWidth : 0,
              borderTopColor: theme.color.line,
              marginTop: autoNonWorkspace.length > 0 || workspace.length > 0 ? theme.space['1'] : 0,
            }}
          >
            {other.map((entry, idx) => (
              <AuditStepRow
                key={entry.id}
                entry={entry}
                divider={idx > 0}
                onUndo={onUndo}
                onAskNextTime={onAskNextTime}
                onRevokeAskRule={onRevokeAskRule}
              />
            ))}
          </View>
        )}

        {waitingApprovals.map((approval) => (
          <Pressable
            key={approval.id}
            accessibilityRole="button"
            onPress={() => {
              if (group.taskId) {
                router.push({
                  pathname: '/tasks/[id]',
                  params: { id: group.taskId, from: 'settings' },
                });
              } else {
                router.push({ pathname: '/decision/[id]', params: { id: approval.id } });
              }
            }}
            style={[
              styles.inlineRow,
              {
                minHeight: 56,
                marginTop: theme.space['1'],
                paddingVertical: theme.space['2'],
                gap: theme.space['3'],
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.color.line,
              },
            ]}
          >
            <View style={styles.flex1}>
              <Text
                numberOfLines={2}
                style={[textStyle(theme, 'body', 'medium'), { color: theme.color['text.primary'] }]}
              >
                {t('settings.audit.askedPrefix', { what: approval.what })}
              </Text>
              <Text
                numberOfLines={2}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['status.needsYou'] },
                ]}
              >
                {approval.why
                  ? `${approval.why} · ${t('settings.audit.waitingDecision')}`
                  : t('settings.audit.waitingDecision')}
              </Text>
            </View>
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color.accent, flexShrink: 0 },
              ]}
            >
              {t('settings.audit.viewAndDecide')}
            </Text>
          </Pressable>
        ))}
      </Card>
    </View>
  );
}

export default function AuditSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ from?: string; range?: string; filter?: string }>();
  const { client, session, state } = useQuokka();
  const fromToday = params.from === 'today';
  const [filter, setFilter] = useState<AuditFilter>(
    params.filter === 'auto' || params.filter === 'outside' || params.filter === 'attention'
      ? params.filter
      : 'all',
  );
  const [range, setRange] = useState<'all' | 'today'>(
    params.range === 'today' || fromToday ? 'today' : 'all',
  );
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [groups, setGroups] = useState<AuditTaskGroup[] | undefined>();
  const [todayAutoCount, setTodayAutoCount] = useState<number | undefined>();
  const [todayBody, setTodayBody] = useState<string | undefined>();
  const [nextBefore, setNextBefore] = useState<number | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const requestRef = useRef(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      setDebouncedQuery('');
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 200);
    return () => clearTimeout(timer);
  }, [query]);

  const failMessage = useCallback(
    (result: { ok: false; status: number; message?: string }) =>
      result.status === 0 ? t('needsYou.actOffline') : (result.message ?? t('settings.failed')),
    [],
  );

  useEffect(() => {
    if (!session || !client) return;
    let active = true;
    void fetchTodayAutoAllowedSummary((q) => client.auditPage(q)).then((res) => {
      if (!active) return;
      if (!res.ok) return;
      setTodayAutoCount(res.value.count);
      setTodayBody(todayAutoAllowedBody(res.value));
    });
    return () => {
      active = false;
    };
  }, [session, state.settings, client]);

  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const load = useCallback(
    (before?: number, isRefresh = false) => {
      if (!session || !client) return;
      const seq = ++requestRef.current;
      setLoading(true);
      if (before !== undefined) setLoadingMore(true);
      else if (isRefresh) setRefreshing(true);
      setError(undefined);
      void client
        .auditPage({
          groupBy: 'task',
          ...(before !== undefined ? { before } : {}),
          ...(filter !== 'all' ? { filter } : {}),
          ...(debouncedQuery ? { q: debouncedQuery } : {}),
          ...(range === 'today' ? { since: localDayStartIso() } : {}),
        })
        .then((res) => {
          if (seq !== requestRef.current) return;
          setLoading(false);
          setRefreshing(false);
          setLoadingMore(false);
          if (!res.ok) {
            setError(res.status === 0 ? t('needsYou.readOffline') : failMessage(res));
            return;
          }
          const incoming = res.value.groups ?? [];
          if (before !== undefined) {
            setGroups((prev) => mergeGroups(prev ?? [], incoming));
          } else {
            setGroups(incoming);
          }
          setNextBefore(res.value.nextBefore);
        });
    },
    [session, filter, debouncedQuery, range, client, failMessage],
  );

  useEffect(() => {
    setGroups(undefined);
    setNextBefore(undefined);
    load();
  }, [load, state.settings]);

  const handleUndo = useCallback(
    async (id: number) => {
      if (!client) return;
      setError(undefined);
      const res = await client.undoAuditEntry(id);
      if (!res.ok) {
        setError(failMessage(res));
        return;
      }
      setGroups((prev) =>
        prev?.map((g) => ({
          ...g,
          entries: g.entries.map((e) => (e.id === res.value.entry.id ? res.value.entry : e)),
        })),
      );
    },
    [client, failMessage],
  );

  const handleAskNextTime = useCallback(
    async (id: number) => {
      if (!client) return;
      setError(undefined);
      const res = await client.askNextTimeAuditEntry(id);
      if (!res.ok) {
        setError(failMessage(res));
        return;
      }
      setGroups((prev) =>
        prev?.map((g) => ({
          ...g,
          entries: g.entries.map((e) => (e.id === res.value.entry.id ? res.value.entry : e)),
        })),
      );
    },
    [client, failMessage],
  );

  const handleRevokeAskRule = useCallback(
    async (ruleId: number) => {
      if (!client) return;
      setError(undefined);
      const res = await client.revokeAskRule(ruleId);
      if (!res.ok) {
        setError(failMessage(res));
        return;
      }
      setGroups((prev) =>
        prev?.map((g) => ({
          ...g,
          entries: g.entries.map((e) => {
            if (e.askRuleId !== ruleId) return e;
            const { askRuleId: _, ...rest } = e;
            return { ...rest, canAskNextTime: e.decision === 'allowed' && e.decidedBy !== 'user' };
          }),
        })),
      );
    },
    [client, failMessage],
  );

  const filterOptions = useMemo<readonly SegmentedOption<AuditFilter>[]>(
    () => [
      { value: 'all', label: t('settings.audit.filterAll') },
      { value: 'auto', label: t('settings.audit.filterAuto') },
      { value: 'outside', label: t('settings.audit.filterOutside') },
      { value: 'attention', label: t('settings.audit.filterAttention') },
    ],
    [],
  );

  const waitingByTask = useMemo(() => {
    const map = new Map<string, Approval[]>();
    for (const approval of Object.values(state.approvals)) {
      if (approval.state !== 'waiting' || !approval.taskId) continue;
      const list = map.get(approval.taskId) ?? [];
      list.push(approval);
      map.set(approval.taskId, list);
    }
    return map;
  }, [state.approvals]);

  const filtered = filter !== 'all' || debouncedQuery !== '';
  const showTodaySummary =
    filter !== 'attention' &&
    debouncedQuery === '' &&
    ((todayAutoCount ?? 0) > 0 || range === 'today');

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerBackTitle: fromToday ? t('nav.today') : t('nav.settings'),
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerTintColor: theme.color['text.primary'],
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        contentContainerStyle={{
          padding: theme.space['4'],
          paddingBottom: theme.space['4'] + insets.bottom,
          gap: theme.space['4'],
        }}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => load(undefined, true)}
            tintColor={theme.color.accent}
          />
        }
      >
        <Text
          accessibilityRole="header"
          style={[
            textStyle(theme, 'display', 'semibold'),
            { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
          ]}
        >
          {t('settings.audit.title')}
        </Text>

        {state.connection === 'reconnecting' && groups !== undefined && (
          <OfflineBanner message={t('needsYou.offline')} />
        )}

        <View style={{ gap: theme.space['3'] }}>
          <SegmentedControl
            accessibilityLabel={t('settings.audit.filterGroupLabel')}
            surface="grouped"
            options={filterOptions}
            value={filter}
            onChange={setFilter}
          />

          <View
            style={[
              styles.searchWrap,
              {
                minHeight: theme.size.touch,
                paddingHorizontal: theme.space['3'],
                gap: theme.space['2'],
                backgroundColor: theme.color['surface.card'],
                borderRadius: theme.radius.button,
              },
            ]}
          >
            <MagnifyingGlass size={16} color={theme.color['text.muted']} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t('settings.audit.searchPlaceholder')}
              placeholderTextColor={theme.color['text.muted']}
              returnKeyType="search"
              style={[
                styles.flex1,
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.primary'], paddingVertical: theme.space['2'] },
              ]}
            />
            {query.length > 0 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('common.cancel')}
                onPress={() => setQuery('')}
                style={styles.clearBtn}
              >
                <X size={16} color={theme.color['text.muted']} />
              </Pressable>
            )}
          </View>
        </View>

        {showTodaySummary && (
          <View style={{ paddingHorizontal: theme.space['1'], gap: theme.space['1'] }}>
            <Text
              style={[
                textStyle(theme, 'heading', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('settings.audit.todayHeading', { count: todayAutoCount ?? 0 })}
            </Text>
            {todayBody && (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {todayBody}
              </Text>
            )}
            {range === 'today' && (
              <View style={styles.selfStart}>
                <Button variant="ghost" onPress={() => setRange('all')}>
                  {t('settings.audit.viewAllRange')}
                </Button>
              </View>
            )}
          </View>
        )}

        {groups === undefined ? (
          !error && <SkeletonRows count={4} />
        ) : groups.length === 0 ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
            ]}
          >
            {filtered ? t('settings.audit.filterEmpty') : t('settings.audit.empty')}
          </Text>
        ) : (
          <View style={{ gap: theme.space['6'] }}>
            {groups.map((group) => (
              <AuditGroupCard
                key={group.key}
                group={group}
                waitingApprovals={
                  filter === 'all' && group.taskId ? (waitingByTask.get(group.taskId) ?? []) : []
                }
                onUndo={handleUndo}
                onAskNextTime={handleAskNextTime}
                onRevokeAskRule={handleRevokeAskRule}
              />
            ))}
          </View>
        )}

        {nextBefore !== undefined && (
          <View style={styles.selfStart}>
            <Button
              variant="secondary"
              loading={loadingMore}
              loadingLabel={t('settings.audit.loadingMore')}
              disabled={loading}
              onPress={() => load(nextBefore)}
            >
              {t('settings.audit.more')}
            </Button>
          </View>
        )}

        <View style={{ paddingHorizontal: theme.space['1'], alignItems: 'flex-start' }}>
          <Button variant="link" onPress={() => router.push('/settings/approvals')}>
            <Text style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}>
              {t('settings.audit.changeApprovalMode')}
            </Text>
            <CaretRight size={16} color={theme.color.accent} />
          </Button>
        </View>

        <Alert message={error} />
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  selfStart: {
    alignSelf: 'flex-start',
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  clearBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  groupHeader: {
    flexDirection: 'row',
    alignItems: 'baseline',
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  rotated90: {
    transform: [{ rotate: '90deg' }],
  },
});
