// Standalone Needs you screen (PRODUCT 3.1, 6; DESIGN 2, 3, 13, 14; PhoneNeeds):
// - Seamless surface.grouped page with borderless cards and no redundant stack header or floating
//   NavOrb bar.
// - Waiting approvals grouped under "等你批准" on status.needsYou.soft; tapping any approval
//   opens the dedicated Decision screen (/decision/[id]). Approvals never enter batch cleanup.
// - Event-source items grouped below with Chip quick actions, tap-to-open detail & actions Sheet,
//   left-swipe cleanup (with a transient surface.card Undo pill), and progressive group cleanup
//   (on-demand multi-select + batch CI/all actions).
import {
  approvalRuntimeLabel,
  BRIEF_CONFIRM_ID,
  canFilterNeedsYou,
  canMarkItemDone,
  filterNeedsYouCollections,
  needsGithubHint,
  type NeedsYouFilter,
} from '@quokka/client-core';
import type { Approval, NeedsYouItem } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { CaretLeft, CaretRight, Check, CheckCircle, EyeSlash, Wrench } from 'phosphor-react-native';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { floorKind, SettledCard } from '../../src/components/approval-card.tsx';
import { NeedsYouRow } from '../../src/components/needs-you-row.tsx';
import {
  Alert,
  bottomBarPadding,
  BottomSheet,
  Button,
  EmptyState,
  KEYBOARD_DISMISS_MODE,
  OfflineBanner,
  SegmentedControl,
  SheetItem,
  SkeletonRows,
  useSettle,
  WorkingRing,
} from '../../src/components/ui.tsx';
import { useNow, useQuokka, useSettledCards } from '../../src/state/quokka.tsx';
import { textStyle, useTheme } from '../../src/theme/index.tsx';

const UNDO_MS = 5_000;

interface UndoBanner {
  ids: string[];
  label: string;
}

export default function NeedsYouScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const now = useNow(30_000);
  const settle = useSettle();
  const { client, state, reconnect } = useQuokka();
  const params = useLocalSearchParams<{ approval?: string }>();
  const targetApprovalId = typeof params.approval === 'string' ? params.approval : undefined;

  const [needsFilter, setNeedsFilter] = useState<NeedsYouFilter>('all');
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState<string | undefined>();
  const [undoBanner, setUndoBanner] = useState<UndoBanner | undefined>();
  const [undoBusy, setUndoBusy] = useState(false);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!targetApprovalId) return;
    router.replace({ pathname: '/decision/[id]', params: { id: targetApprovalId } });
  }, [router, targetApprovalId]);

  useEffect(
    () => () => {
      clearTimeout(undoTimerRef.current);
    },
    [],
  );

  const settled = useSettledCards(state, () => true);
  const unconfirmedBrief = state.routines?.find((r) => r.kind === 'brief' && !r.confirmed);
  const { items, connection } = state;
  const offline = connection === 'reconnecting';

  const { waitingApprovals, eventItems } = useMemo(() => {
    const approvals: Approval[] = [];
    const events: NeedsYouItem[] = [];
    for (const item of items ?? []) {
      const approval = item.approvalId ? state.approvals[item.approvalId] : undefined;
      if (approval) approvals.push(approval);
      else events.push(item);
    }
    return { waitingApprovals: approvals, eventItems: events };
  }, [items, state.approvals]);

  const showFilter = canFilterNeedsYou(waitingApprovals, eventItems);
  const activeFilter: NeedsYouFilter = showFilter ? needsFilter : 'all';
  const filteredNeeds = useMemo(
    () =>
      filterNeedsYouCollections({
        filter: activeFilter,
        waitingApprovals,
        eventItems,
      }),
    [activeFilter, waitingApprovals, eventItems],
  );

  const cleanableItems = useMemo(
    () => eventItems.filter((item) => Boolean(item.source)),
    [eventItems],
  );
  const doneableItems = useMemo(
    () => cleanableItems.filter((item) => canMarkItemDone(item)),
    [cleanableItems],
  );
  const ciItems = useMemo(
    () => cleanableItems.filter((item) => item.action === 'fix-ci'),
    [cleanableItems],
  );

  // Drop stale selections or exit select mode if nothing cleanable remains.
  useEffect(() => {
    if (!selecting) return;
    const valid = new Set(cleanableItems.map((item) => item.id));
    if (valid.size === 0) {
      setSelecting(false);
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [cleanableItems, selecting]);

  const showUndo = useCallback((ids: string[], label: string) => {
    clearTimeout(undoTimerRef.current);
    setUndoBanner({ ids, label });
    undoTimerRef.current = setTimeout(() => {
      setUndoBanner(undefined);
    }, UNDO_MS);
  }, []);

  const handleRowDismissed = useCallback(
    (item: NeedsYouItem) => {
      showUndo([item.id], t('needsYou.dismissedOne', { title: item.title }));
    },
    [showUndo],
  );

  const handleUndo = async () => {
    if (!client || !undoBanner || undoBusy || offline) return;
    clearTimeout(undoTimerRef.current);
    const target = undoBanner;
    setUndoBusy(true);
    setBatchError(undefined);
    const res = await client.restoreNeedsYouItems(target.ids);
    setUndoBusy(false);
    if (res.ok && res.value.count > 0) {
      void Haptics.selectionAsync().catch(() => {});
      setUndoBanner(undefined);
    } else {
      setBatchError(res.ok ? t('needsYou.undoFailed') : (res.message ?? t('needsYou.undoFailed')));
      setUndoBanner(undefined);
    }
  };

  const runBatch = async (action: 'dismiss' | 'done', ids: string[]) => {
    if (!client || batchBusy || offline || ids.length === 0) return;
    setCleanupOpen(false);
    setBatchBusy(true);
    setBatchError(undefined);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const res = await client.batchNeedsYou(action, ids);
    setBatchBusy(false);
    if (!res.ok) {
      setBatchError(
        res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('needsYou.itemFailed')),
      );
      return;
    }
    setSelecting(false);
    setSelectedIds(new Set());
    if (action === 'dismiss' && res.value.count > 0) {
      showUndo(ids, t('needsYou.dismissedMany', { count: res.value.count }));
    }
    if (res.value.failed > 0 && res.value.count === 0) {
      setBatchError(t('needsYou.itemFailed'));
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allSelected =
    cleanableItems.length > 0 && cleanableItems.every((item) => selectedIds.has(item.id));

  const toggleSelectAll = () => {
    void Haptics.selectionAsync().catch(() => {});
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(cleanableItems.map((item) => item.id)));
    }
  };

  const selectedList = useMemo(() => [...selectedIds], [selectedIds]);
  const selectedDoneIds = useMemo(
    () =>
      cleanableItems.filter((i) => selectedIds.has(i.id) && canMarkItemDone(i)).map((i) => i.id),
    [cleanableItems, selectedIds],
  );

  const count = items?.length ?? 0;
  const eventSectionTitle = eventItems.some((item) => item.source === 'github')
    ? t('today.githubSection')
    : t('today.otherEventsSection');
  const canShowCleanup = !selecting && cleanableItems.length >= 2 && Boolean(client) && !offline;

  const handleBack = () => {
    void Haptics.selectionAsync().catch(() => {});
    if (router.canGoBack()) router.back();
    else router.navigate('/');
  };

  return (
    <View style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}>
      <View
        style={{
          paddingTop: Math.max(insets.top, theme.space['2']),
          paddingHorizontal: theme.space['3'],
          paddingBottom: theme.space['1'],
          backgroundColor: theme.color['surface.grouped'],
        }}
      >
        {selecting ? (
          <View style={styles.selectHeader}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setSelecting(false);
                setSelectedIds(new Set());
              }}
              style={[
                styles.ghostBtn,
                { minHeight: theme.size.touch, paddingHorizontal: theme.space['2'] },
              ]}
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('common.cancel')}
              </Text>
            </Pressable>
            <Text
              accessibilityRole="header"
              style={[
                textStyle(theme, 'heading', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('needsYou.selectCount', { count: selectedIds.size })}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={toggleSelectAll}
              style={[
                styles.ghostBtn,
                { minHeight: theme.size.touch, paddingHorizontal: theme.space['2'] },
              ]}
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {allSelected ? t('needsYou.deselectAll') : t('needsYou.selectAll')}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('nav.backTo', { place: t('nav.chat') })}
              onPress={handleBack}
              style={({ pressed }) => [
                styles.backBtn,
                {
                  width: theme.size.touch,
                  height: theme.size.touch,
                  borderRadius: theme.radius.full,
                  opacity: pressed ? 0.65 : 1,
                },
              ]}
            >
              <CaretLeft size={24} color={theme.color['text.primary']} />
            </Pressable>
            <Text
              accessibilityRole="header"
              style={[
                textStyle(theme, 'display', 'semibold'),
                {
                  paddingHorizontal: theme.space['2'],
                  paddingTop: theme.space['1'],
                  paddingBottom: theme.space['2'],
                  color: theme.color['text.primary'],
                },
              ]}
            >
              {items === undefined
                ? t('nav.needsYou')
                : count > 0
                  ? t('today.headline', { count })
                  : t('today.headlineQuiet')}
            </Text>
          </>
        )}
      </View>

      <ScrollView
        style={styles.flex1}
        keyboardDismissMode={KEYBOARD_DISMISS_MODE}
        contentContainerStyle={{
          paddingHorizontal: theme.space['4'],
          paddingTop: theme.space['2'],
          paddingBottom: bottomBarPadding(insets.bottom) + (undoBanner ? 64 : theme.space['4']),
          gap: theme.space['6'],
          flexGrow: 1,
        }}
        refreshControl={
          <RefreshControl
            refreshing={connection === 'connecting' && items !== undefined}
            onRefresh={reconnect}
            tintColor={theme.color.accent}
          />
        }
      >
        {offline && (
          <OfflineBanner
            message={t(items === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}
        {batchBusy && (
          <View
            accessibilityLiveRegion="polite"
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: theme.space['2'],
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['2'],
              borderRadius: theme.radius.row,
              backgroundColor: theme.color['surface.card'],
            }}
          >
            <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('needsYou.cleaning')}
            </Text>
          </View>
        )}
        <Alert message={batchError} />

        {settled.map((approval) => (
          <SettledCard key={approval.id} approval={approval} />
        ))}

        {items === undefined ? (
          <SkeletonRows />
        ) : items.length === 0 ? (
          <View
            style={{
              borderRadius: theme.radius.card,
              backgroundColor: theme.color['surface.card'],
            }}
          >
            <EmptyState icon={CheckCircle} title={t('needsYou.emptyTitle')}>
              {needsGithubHint(state) && (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.centerText,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('needsYou.emptyBody')}
                </Text>
              )}
            </EmptyState>
          </View>
        ) : (
          <>
            {showFilter && !selecting && (
              <SegmentedControl<NeedsYouFilter>
                surface="grouped"
                accessibilityLabel={t('today.filterAria')}
                value={activeFilter}
                onChange={setNeedsFilter}
                options={[
                  { value: 'all', label: t('today.filterAll') },
                  { value: 'approvals', label: t('today.filterApprovals') },
                  { value: 'events', label: t('today.filterEvents') },
                ]}
              />
            )}

            {filteredNeeds.waitingApprovals.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <View style={styles.sectionHead}>
                  <Text
                    accessibilityRole="header"
                    style={[
                      textStyle(theme, 'heading', 'semibold'),
                      {
                        paddingHorizontal: theme.space['1'],
                        color: selecting ? theme.color['text.muted'] : theme.color['text.primary'],
                      },
                    ]}
                  >
                    {t('today.waitingApprovalSection')}
                  </Text>
                  {selecting && (
                    <Text
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        { color: theme.color['text.muted'] },
                      ]}
                    >
                      {t('needsYou.approvalsNotSelectable')}
                    </Text>
                  )}
                </View>
                <View
                  pointerEvents={selecting ? 'none' : 'auto'}
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['status.needsYou.soft'],
                    overflow: 'hidden',
                    opacity: selecting ? 0.48 : 1,
                  }}
                >
                  {filteredNeeds.waitingApprovals.map((approval, idx) => {
                    const detail = approval.confirmFloor
                      ? `${floorKind(approval)} · ${t('approval.irreversible')}`
                      : `${approvalRuntimeLabel(approval)} · ${
                          approval.reversible
                            ? t('approval.reversible')
                            : t('approval.irreversible')
                        }`;
                    return (
                      <Pressable
                        key={approval.id}
                        accessibilityRole="button"
                        disabled={selecting}
                        onPress={settle.guard(
                          () => {
                            void Haptics.selectionAsync().catch(() => {});
                            router.push({
                              pathname: '/decision/[id]',
                              params: { id: approval.id },
                            });
                          },
                          { moves: true },
                        )}
                        style={[
                          styles.approvalRow,
                          {
                            minHeight: 76,
                            paddingVertical: theme.space['3'],
                            paddingLeft: theme.space['4'] + theme.space['1'],
                            paddingRight: theme.space['4'],
                            gap: theme.space['3'],
                            borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                            borderTopColor: theme.color.line,
                          },
                        ]}
                      >
                        <View style={styles.flex1}>
                          <Text
                            numberOfLines={2}
                            style={[
                              textStyle(theme, 'body', 'semibold'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {approval.what}
                          </Text>
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              {
                                color: approval.reversible
                                  ? theme.color['text.secondary']
                                  : theme.color['status.needsYou'],
                              },
                            ]}
                          >
                            {detail}
                          </Text>
                        </View>
                        {!selecting && <CaretRight size={16} color={theme.color['text.muted']} />}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}

            {filteredNeeds.eventItems.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <View style={styles.sectionHead}>
                  <Text
                    accessibilityRole="header"
                    style={[
                      textStyle(theme, 'heading', 'semibold'),
                      { paddingHorizontal: theme.space['1'], color: theme.color['text.primary'] },
                    ]}
                  >
                    {eventSectionTitle}
                  </Text>
                  {canShowCleanup && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        setCleanupOpen(true);
                      }}
                      style={({ pressed }) => [
                        styles.ghostBtn,
                        {
                          minHeight: theme.size.touch,
                          paddingHorizontal: theme.space['2'],
                          marginVertical: -theme.space['2'],
                          marginRight: -theme.space['2'],
                          borderRadius: theme.radius.row,
                          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          textStyle(theme, 'secondary', 'medium'),
                          { color: theme.color['text.secondary'] },
                        ]}
                      >
                        {t('needsYou.cleanup')}
                      </Text>
                    </Pressable>
                  )}
                </View>
                <View
                  style={{
                    borderRadius: theme.radius.card,
                    backgroundColor: theme.color['surface.card'],
                    overflow: 'hidden',
                  }}
                >
                  {filteredNeeds.eventItems.map((item, idx) => (
                    <NeedsYouRow
                      key={item.id}
                      item={item}
                      now={now}
                      divider={selecting && idx > 0}
                      offline={offline}
                      selectable={selecting && Boolean(item.source)}
                      selected={selectedIds.has(item.id)}
                      onToggleSelect={() => toggleSelect(item.id)}
                      onDismissed={handleRowDismissed}
                      settle={settle}
                      task={
                        item.taskId ? state.tasks.find((tk) => tk.id === item.taskId) : undefined
                      }
                      brief={item.id === BRIEF_CONFIRM_ID ? unconfirmedBrief : undefined}
                      canAsk={state.assistant?.runtime !== undefined}
                    />
                  ))}
                </View>
              </View>
            )}
          </>
        )}
      </ScrollView>

      {selecting && (
        <View
          style={[
            styles.selectFooter,
            {
              backgroundColor: theme.color['surface.card'],
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
              paddingHorizontal: theme.space['4'],
              paddingTop: theme.space['3'],
              paddingBottom: bottomBarPadding(insets.bottom),
              gap: theme.space['3'],
            },
          ]}
        >
          <Button
            variant="secondary"
            loading={batchBusy}
            loadingLabel={t('needsYou.cleaning')}
            disabled={selectedList.length === 0 || offline}
            onPress={settle.guard(() => void runBatch('dismiss', selectedList), { moves: true })}
            style={styles.flex1}
          >
            {t('needsYou.batchDismissBtn', { count: selectedList.length })}
          </Button>
          {selectedDoneIds.length > 0 && (
            <Button
              variant="primary"
              loading={batchBusy}
              loadingLabel={t('needsYou.cleaning')}
              disabled={offline}
              onPress={settle.guard(() => void runBatch('done', selectedDoneIds), {
                moves: true,
              })}
              style={styles.flex1}
            >
              {t('needsYou.batchDoneBtn', { count: selectedDoneIds.length })}
            </Button>
          )}
        </View>
      )}

      {undoBanner && !selecting && (
        <View
          pointerEvents="box-none"
          accessibilityLiveRegion="polite"
          style={[
            styles.undoHost,
            {
              bottom: bottomBarPadding(insets.bottom),
              left: theme.space['4'],
              right: theme.space['4'],
            },
          ]}
        >
          <View
            style={[
              styles.undoPill,
              theme.overlayShadow,
              {
                minHeight: 48,
                paddingLeft: theme.space['4'],
                paddingRight: theme.space['2'],
                paddingVertical: theme.space['1'],
                gap: theme.space['2'],
                borderRadius: theme.radius.full,
                backgroundColor: theme.color['surface.card'],
                borderWidth: 1,
                borderColor: theme.color.line,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                styles.flex1,
                { color: theme.color['text.primary'] },
              ]}
            >
              {undoBanner.label}
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={undoBusy || offline}
              onPress={() => void handleUndo()}
              style={({ pressed }) => [
                styles.undoBtn,
                {
                  minHeight: theme.size.touch,
                  paddingHorizontal: theme.space['4'],
                  borderRadius: theme.radius.full,
                  backgroundColor: theme.color['surface.sunken'],
                  opacity: undoBusy || offline ? 0.45 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('needsYou.undo')}
              </Text>
            </Pressable>
          </View>
        </View>
      )}

      <BottomSheet open={cleanupOpen} onClose={() => setCleanupOpen(false)}>
        <View style={{ paddingHorizontal: theme.space['2'], gap: theme.space['1'] }}>
          <Text
            style={[
              textStyle(theme, 'heading', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {t('needsYou.cleanupTitle', {
              section: eventSectionTitle,
              count: cleanableItems.length,
            })}
          </Text>
          {waitingApprovals.length > 0 && (
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('needsYou.cleanupNote')}
            </Text>
          )}
        </View>

        <View
          style={{
            height: StyleSheet.hairlineWidth,
            backgroundColor: theme.color.line,
            marginVertical: theme.space['1'],
          }}
        />

        <SheetItem
          icon={CheckCircle}
          label={t('needsYou.cleanupSelect')}
          disabled={batchBusy}
          onPress={() => {
            setCleanupOpen(false);
            setSelecting(true);
            setSelectedIds(new Set());
          }}
        />

        {ciItems.length > 0 && ciItems.length < cleanableItems.length && (
          <SheetItem
            icon={Wrench}
            label={t('needsYou.cleanupCiOnly', { count: ciItems.length })}
            description={t('needsYou.cleanupCiOnlyDesc')}
            disabled={batchBusy || offline}
            onPress={settle.guard(
              () =>
                void runBatch(
                  'dismiss',
                  ciItems.map((i) => i.id),
                ),
              { moves: true },
            )}
          />
        )}

        <View
          style={{
            height: StyleSheet.hairlineWidth,
            backgroundColor: theme.color.line,
            marginVertical: theme.space['1'],
          }}
        />

        {doneableItems.length > 0 && (
          <SheetItem
            icon={Check}
            label={t('needsYou.cleanupAllDone', { count: doneableItems.length })}
            description={t('needsYou.doneDesc')}
            disabled={batchBusy || offline}
            onPress={settle.guard(
              () =>
                void runBatch(
                  'done',
                  doneableItems.map((i) => i.id),
                ),
              { moves: true },
            )}
          />
        )}

        <SheetItem
          icon={EyeSlash}
          label={t('needsYou.cleanupAllDismiss', { count: cleanableItems.length })}
          description={t('needsYou.dismissDescShort')}
          disabled={batchBusy || offline}
          onPress={settle.guard(
            () =>
              void runBatch(
                'dismiss',
                cleanableItems.map((i) => i.id),
              ),
            { moves: true },
          )}
        />
      </BottomSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  backBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  ghostBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  centerText: {
    textAlign: 'center',
  },
  approvalRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  selectFooter: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  undoHost: {
    position: 'absolute',
  },
  undoPill: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  undoBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
