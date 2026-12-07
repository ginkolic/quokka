// Tasks pane inside the 2-page mobile swipe shell (DESIGN 4, 13; Today redesign §5.5):
// SegmentedControl status filter, pill search, active/ended borderless cards on surface.grouped,
// and single-fact rows matching PhoneTasks.
import { ended, groupTasks, taskLine, taskLineSaysStatus, taskRowTime } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useRouter } from 'expo-router';
import { Check, ListChecks, MagnifyingGlass, Plus, X, XCircle } from 'phosphor-react-native';
import { useMemo, useState } from 'react';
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
import { useNow, useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { NavOrb, PullUpBar } from './thumb-nav.tsx';
import {
  bottomBarPadding,
  Button,
  Card,
  EmptyState,
  KEYBOARD_DISMISS_MODE,
  OfflineBanner,
  SegmentedControl,
  SkeletonRows,
  useKeyboardVisible,
  WorkingRing,
  type SegmentedOption,
} from './ui.tsx';

type StatusFilter = 'all' | 'active' | 'failed';

function matchesFilter(task: Task, filter: StatusFilter, query: string): boolean {
  if (filter === 'active' && ended(task)) return false;
  if (filter === 'failed' && task.status !== 'failed' && task.status !== 'stopped') return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    task.title,
    task.repository,
    task.project,
    ...(task.repositories ?? []).map((r) => r.name),
    task.branch,
    task.summary,
    task.currentStep,
    task.error,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function formatMobileTaskDetail(task: Task): string {
  const raw = taskLine(task);
  const statusLabel = t(`task.status.${task.status}`);
  const line = raw && raw.trim() !== statusLabel ? raw.trim() : undefined;
  if (task.status === 'stopped') {
    if (!line) return t('tasks.p4.stoppedBare');
    if (line.includes(t('tasks.p4.stoppedBare')) || line.includes(t('task.status.stopped'))) {
      return line;
    }
    return t('tasks.p4.stoppedSummary', { summary: line });
  }
  if (task.status === 'done' && task.pushState === 'unpushed' && line) {
    if (!line.includes(t('tasks.unpushed'))) {
      return t('tasks.p4.doneUnpushed', { summary: line });
    }
  }
  return line ?? statusLabel;
}

function PhoneTaskStatusMark({ status }: { status: Task['status'] }) {
  const theme = useTheme();
  switch (status) {
    case 'waiting':
      return (
        <View
          style={{
            width: 12,
            height: 12,
            borderRadius: theme.radius.full,
            backgroundColor: theme.color['status.needsYou'],
          }}
        />
      );
    case 'running':
      return <WorkingRing size={18} borderWidth={2} color={theme.color.accent} />;
    case 'done':
      return <Check size={20} color={theme.color['status.done']} />;
    case 'failed':
      return <XCircle size={20} color={theme.color['status.failed']} />;
    case 'stopped':
      return (
        <View
          style={{
            width: 10,
            height: 10,
            borderRadius: theme.radius.full,
            backgroundColor: theme.color['text.muted'],
          }}
        />
      );
    default:
      return <WorkingRing size={12} borderWidth={1.5} color={theme.color['text.muted']} slow />;
  }
}

function TaskRow({ task, now, divider }: { task: Task; now: number; divider: boolean }) {
  const theme = useTheme();
  const router = useRouter();
  const statusLabel = t(`task.status.${task.status}`);
  const detail = formatMobileTaskDetail(task);
  const time = taskRowTime(task, now);
  const showStatusSr = !taskLineSaysStatus(task) && detail !== statusLabel;

  const lineColor =
    task.status === 'waiting'
      ? theme.color['status.needsYou']
      : task.status === 'failed'
        ? theme.color['status.failed']
        : theme.color['text.secondary'];

  return (
    <Pressable
      accessibilityRole="button"
      {...(showStatusSr ? { accessibilityValue: { text: statusLabel } } : {})}
      onPress={() =>
        router.push({ pathname: '/tasks/[id]', params: { id: task.id, from: 'tasks' } })
      }
      style={({ pressed }) => [
        styles.row,
        {
          minHeight: 72,
          paddingHorizontal: theme.space['4'] + theme.space['1'],
          paddingVertical: theme.space['3'],
          gap: theme.space['4'],
          borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.color.line,
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      <View style={styles.markWrap}>
        <PhoneTaskStatusMark status={task.status} />
      </View>
      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
        <View style={[styles.titleRow, { gap: theme.space['3'] }]}>
          <Text
            numberOfLines={2}
            style={[
              textStyle(theme, 'body', 'semibold'),
              styles.flex1,
              { color: theme.color['text.primary'] },
            ]}
          >
            {task.title}
          </Text>
          <Text
            accessibilityLabel={time.full}
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {time.short}
          </Text>
        </View>
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'secondary', 'regular'), { color: lineColor }]}
        >
          {detail}
        </Text>
      </View>
    </Pressable>
  );
}

export function TasksPane({ embedded = false }: { embedded?: boolean }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const keyboardVisible = useKeyboardVisible();
  const now = useNow(30_000);
  const { state, reconnect } = useQuokka();
  const loading = state.items === undefined;

  const [filter, setFilter] = useState<StatusFilter>('all');
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');

  const filtered = useMemo(
    () => state.tasks.filter((task) => matchesFilter(task, filter, finding ? query : '')),
    [state.tasks, filter, finding, query],
  );
  const { active, ended: doneTasks } = useMemo(() => groupTasks(filtered), [filtered]);

  const filterOptions = useMemo<readonly SegmentedOption<StatusFilter>[]>(
    () => [
      { value: 'all', label: t('tasks.filterAll') },
      { value: 'active', label: t('tasks.filterActive') },
      { value: 'failed', label: t('tasks.filterFailed') },
    ],
    [],
  );

  const goChat = () => router.push('/chat');
  const goNewSession = () => router.push('/tasks/new');
  const bg = embedded ? theme.color['surface.grouped'] : theme.color['surface.page'];
  const cardBorderStyle = embedded ? { borderWidth: 0 } : undefined;

  return (
    <View style={[styles.flex1, { backgroundColor: bg }]}>
      {!embedded && (
        <View
          style={[
            styles.header,
            {
              paddingTop: insets.top,
              paddingHorizontal: theme.space['4'],
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: theme.color.line,
              backgroundColor: theme.color['surface.page'],
            },
          ]}
        >
          <View style={styles.headerInner}>
            <Text
              style={[
                textStyle(theme, 'heading', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('nav.tasks')}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={goNewSession}
              style={[
                styles.inlineRow,
                {
                  minHeight: theme.size.touch,
                  paddingHorizontal: theme.space['2'],
                  gap: theme.space['1'],
                },
              ]}
            >
              <Plus size={16} color={theme.color.accent} />
              <Text
                style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}
              >
                {t('tasks.newSession')}
              </Text>
            </Pressable>
          </View>
        </View>
      )}

      <ScrollView
        style={styles.flex1}
        nestedScrollEnabled
        keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        contentContainerStyle={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['2'],
          paddingBottom: theme.space['6'],
          gap: theme.space['6'],
          flexGrow: 1,
        }}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={state.connection === 'connecting' && !loading}
            onRefresh={reconnect}
            tintColor={theme.color.accent}
          />
        }
      >
        {state.connection === 'reconnecting' && <OfflineBanner message={t('tasks.offline')} />}

        {loading ? (
          <SkeletonRows />
        ) : state.tasks.length === 0 ? (
          <Card style={cardBorderStyle}>
            <EmptyState icon={ListChecks} title={t('tasks.emptyTitle')}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.centerText,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('tasks.emptyBody')}
              </Text>
              <Button variant="primary" onPress={goNewSession}>
                {t('tasks.newSession')}
              </Button>
              <Button variant="ghost" onPress={goChat}>
                {t('tasks.emptyAction')}
              </Button>
            </EmptyState>
          </Card>
        ) : (
          <>
            <View style={{ gap: theme.space['2'] }}>
              <View style={[styles.filterBarRow, { gap: theme.space['2'] }]}>
                <SegmentedControl
                  accessibilityLabel={t('tasks.p4.filterLabel')}
                  surface={embedded ? 'grouped' : 'page'}
                  options={filterOptions}
                  value={filter}
                  onChange={setFilter}
                />
                <View style={styles.flex1} />
                {embedded && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('tasks.newSession')}
                    onPress={goNewSession}
                    style={[
                      styles.inlineRow,
                      {
                        minHeight: theme.size.touch,
                        paddingHorizontal: theme.space['3'],
                        borderRadius: theme.radius.full,
                        gap: theme.space['1'],
                        backgroundColor: theme.color.accent,
                      },
                    ]}
                  >
                    <Plus size={14} weight="bold" color={theme.color['accent.on']} />
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'semibold'),
                        { color: theme.color['accent.on'] },
                      ]}
                    >
                      {t('tasks.newSession')}
                    </Text>
                  </Pressable>
                )}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('tasks.p4.searchToggle')}
                  accessibilityState={{ expanded: finding }}
                  onPress={() => {
                    setFinding((v) => !v);
                    if (finding) setQuery('');
                  }}
                  style={[
                    styles.iconBtn,
                    {
                      width: theme.size.touch,
                      height: theme.size.touch,
                      borderRadius: theme.radius.full,
                      backgroundColor: finding ? theme.color['surface.card'] : 'transparent',
                    },
                  ]}
                >
                  <MagnifyingGlass size={20} color={theme.color['text.primary']} />
                </Pressable>
              </View>

              {finding && (
                <View
                  style={[
                    styles.searchWrap,
                    {
                      minHeight: 52,
                      paddingHorizontal: theme.space['4'],
                      gap: theme.space['2'],
                      backgroundColor: theme.color['surface.card'],
                      borderRadius: theme.radius.full,
                      borderWidth: embedded ? 0 : StyleSheet.hairlineWidth,
                      borderColor: theme.color.line,
                    },
                  ]}
                >
                  <TextInput
                    autoFocus
                    value={query}
                    onChangeText={setQuery}
                    placeholder={t('tasks.p4.searchPlaceholder')}
                    placeholderTextColor={theme.color['text.muted']}
                    accessibilityLabel={t('tasks.p4.searchLabel')}
                    returnKeyType="search"
                    style={[
                      textStyle(theme, 'body', 'regular'),
                      styles.flex1,
                      {
                        minHeight: theme.size.touch,
                        color: theme.color['text.primary'],
                      },
                    ]}
                  />
                  {query.length > 0 && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('common.cancel')}
                      onPress={() => setQuery('')}
                      style={[
                        styles.iconBtn,
                        { width: theme.size.touch, height: theme.size.touch },
                      ]}
                    >
                      <X size={16} color={theme.color['text.muted']} />
                    </Pressable>
                  )}
                </View>
              )}
            </View>

            {active.length === 0 && doneTasks.length === 0 ? (
              <Text
                style={[
                  textStyle(theme, 'body', 'regular'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('tasks.searchEmpty')}
              </Text>
            ) : (
              <View style={{ gap: theme.space['6'] }}>
                {active.length > 0 && (
                  <View style={{ gap: theme.space['3'] }}>
                    <Text
                      style={[
                        textStyle(theme, 'heading', 'semibold'),
                        { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
                      ]}
                    >
                      {t('tasks.groupActive')}
                    </Text>
                    <Card style={cardBorderStyle}>
                      {active.map((task, idx) => (
                        <TaskRow key={task.id} task={task} now={now} divider={idx > 0} />
                      ))}
                    </Card>
                  </View>
                )}

                {doneTasks.length > 0 && (
                  <View style={{ gap: theme.space['3'] }}>
                    <Text
                      style={[
                        textStyle(theme, 'heading', 'semibold'),
                        { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
                      ]}
                    >
                      {t('tasks.groupEnded')}
                    </Text>
                    <Card style={cardBorderStyle}>
                      {doneTasks.map((task, idx) => (
                        <TaskRow key={task.id} task={task} now={now} divider={idx > 0} />
                      ))}
                    </Card>
                  </View>
                )}
              </View>
            )}
          </>
        )}
      </ScrollView>

      {!embedded && !keyboardVisible && (
        <PullUpBar>
          <View
            style={{
              paddingHorizontal: theme.space['4'],
              paddingTop: theme.space['2'],
              paddingBottom: bottomBarPadding(insets.bottom),
              backgroundColor: theme.color['surface.page'],
              flexDirection: 'row',
              alignItems: 'center',
            }}
          >
            <NavOrb />
          </View>
        </PullUpBar>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  header: {
    width: '100%',
  },
  headerInner: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  centerText: {
    textAlign: 'center',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  filterBarRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
  },
  markWrap: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
