// Event-source row in the phone Needs you screen (PRODUCT 3.1, DESIGN 2, 3, 14; PhoneNeeds):
// - Clean borderless row on surface.card with one Chip quick action on the right.
// - Tapping the row opens a detail & actions BottomSheet (no hidden gesture-only actions and no
//   accidental jump out to the browser).
// - Left-swipe reveals 80px Done/Dismiss actions; pulling past the full-swipe threshold dismisses
//   directly with haptic feedback and triggers the parent's undo pill. Right-swipe is omitted so
//   it never misfires a fix task or competes with system back navigation.
// - Supports optional on-demand multi-select mode using surface.sunken for selected rows.
import {
  canMarkItemDone,
  isGithubThread,
  relativeTime,
  suggestedAction,
} from '@quokka/client-core';
import type { NeedsYouItem, Routine, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import {
  ArrowSquareOut,
  CaretRight,
  ChatCircle,
  Check,
  EyeSlash,
  Wrench,
} from 'phosphor-react-native';
import { useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
  type AccessibilityActionInfo,
} from 'react-native';
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from 'react-native-gesture-handler/ReanimatedSwipeable';
import { runOnJS, useAnimatedReaction, type SharedValue } from 'react-native-reanimated';
import { useMobileNav } from '../state/mobile-nav.tsx';
import { useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import {
  Alert,
  BottomSheet,
  Chip,
  SheetItem,
  StatusMark,
  useSettle,
  WorkingRing,
  type SettleGuard,
} from './ui.tsx';

const FULL_SWIPE_DISMISS_PX = 216;

function isReplyPromptItem(item: NeedsYouItem): boolean {
  return (
    isGithubThread(item) && (item.why.includes(t('today.mentionKeyword')) || item.why.includes('@'))
  );
}

function RightSwipeActions({
  translation,
  canDone,
  busy,
  onDone,
  onDismiss,
  onArmedChange,
}: {
  translation: SharedValue<number>;
  canDone: boolean;
  busy: boolean;
  onDone: () => void;
  onDismiss: () => void;
  onArmedChange: (armed: boolean) => void;
}) {
  const theme = useTheme();
  const [armed, setArmed] = useState(false);

  const updateArmed = (next: boolean) => {
    setArmed(next);
    onArmedChange(next);
    if (next) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  };

  useAnimatedReaction(
    () => translation.value <= -FULL_SWIPE_DISMISS_PX,
    (next, prev) => {
      if (next !== prev) runOnJS(updateArmed)(next);
    },
    [translation],
  );

  if (armed) {
    return (
      <View
        style={[
          styles.fullSwipeBanner,
          {
            backgroundColor: theme.color['surface.sunken'],
            paddingHorizontal: theme.space['4'],
            gap: theme.space['2'],
          },
        ]}
      >
        <EyeSlash size={20} color={theme.color['text.primary']} />
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color['text.primary'] }]}
        >
          {t('needsYou.swipeReleaseDismiss')}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.swipeActions}>
      {canDone && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('needsYou.done')}
          disabled={busy}
          onPress={onDone}
          style={({ pressed }) => [
            styles.swipeActionBtn,
            {
              backgroundColor: theme.color.accent,
              opacity: busy ? 0.5 : pressed ? 0.85 : 1,
            },
          ]}
        >
          <Check size={20} color={theme.color['accent.on']} />
          <Text
            numberOfLines={1}
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['accent.on'] }]}
          >
            {t('needsYou.swipeDone')}
          </Text>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('needsYou.dismiss')}
        disabled={busy}
        onPress={onDismiss}
        style={({ pressed }) => [
          styles.swipeActionBtn,
          {
            backgroundColor: theme.color['surface.sunken'],
            borderLeftWidth: canDone ? 0 : StyleSheet.hairlineWidth,
            borderLeftColor: theme.color.line,
            opacity: busy ? 0.5 : pressed ? 0.8 : 1,
          },
        ]}
      >
        <EyeSlash size={20} color={theme.color['text.primary']} />
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.primary'] }]}
        >
          {t('needsYou.dismiss')}
        </Text>
      </Pressable>
    </View>
  );
}

export function NeedsYouRow({
  item,
  now,
  task,
  brief,
  canAsk = false,
  divider = false,
  offline = false,
  swipeable = true,
  selectable = false,
  selected = false,
  onToggleSelect,
  onDismissed,
  settle: externalSettle,
}: {
  item: NeedsYouItem;
  now: number;
  task?: Task | undefined;
  brief?: Routine | undefined;
  canAsk?: boolean;
  divider?: boolean;
  offline?: boolean;
  /** Row swipes live on the standalone Needs you screen, never inside Today's swipe pager (DESIGN 2). */
  swipeable?: boolean;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (() => void) | undefined;
  onDismissed?: ((item: NeedsYouItem) => void) | undefined;
  settle?: SettleGuard | undefined;
}) {
  const theme = useTheme();
  const router = useRouter();
  const { client, setAssistantPrefill } = useQuokka();
  const { requestHomePage } = useMobileNav();
  const internalSettle = useSettle();
  const settle = externalSettle ?? internalSettle;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [menuOpen, setMenuOpen] = useState(false);
  const swipeableRef = useRef<SwipeableMethods>(null);
  const fullSwipeArmedRef = useRef(false);

  const github = item.source === 'github';
  const canDone = canMarkItemDone(item);
  const action = suggestedAction(item, task, brief, canAsk);
  const showAskInMenu = github && canAsk && action !== 'ask';
  const canSwipe = Boolean(swipeable && !selectable && item.source && client && !offline);

  const askAssistant = (customPrompt?: string) => {
    setMenuOpen(false);
    swipeableRef.current?.close();
    setAssistantPrefill(
      customPrompt ??
        t(isReplyPromptItem(item) ? 'needsYou.promptDraftReply' : 'needsYou.promptHandle'),
      { kind: 'item', id: item.id, title: item.title },
    );
    router.push('/chat');
  };

  const runAction = async (
    work: () => Promise<{ ok: true } | { ok: false; status: number; message?: string }>,
    afterOk?: () => void,
  ) => {
    setBusy(true);
    setError(undefined);
    const res = await work();
    setBusy(false);
    if (res.ok) afterOk?.();
    else
      setError(
        res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('needsYou.itemFailed')),
      );
  };

  const handleMarkDone = () => {
    if (!client || busy || offline) return;
    swipeableRef.current?.close();
    setMenuOpen(false);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    void runAction(() => client.markItemDone(item.id));
  };

  const handleDismiss = () => {
    if (!client || busy || offline) return;
    swipeableRef.current?.close();
    setMenuOpen(false);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    void runAction(
      () => client.dismissItem(item.id),
      () => onDismissed?.(item),
    );
  };

  const handleSuggestedAction = () => {
    if (busy || offline) return;
    swipeableRef.current?.close();
    setMenuOpen(false);
    if (action === 'view-fix' && task) {
      router.push({ pathname: '/tasks/[id]', params: { id: task.id, from: 'needs-you' } });
      return;
    }
    if (action === 'ask') {
      askAssistant();
      return;
    }
    if (action === 'keep-brief' && brief && client) {
      void runAction(() => client.updateRoutine(brief.id, { confirmed: true }));
      return;
    }
    if (action === 'fix-ci' && client) {
      void runAction(async () => {
        const res = await client.actOnItem(item.id);
        if (res.ok)
          router.push({
            pathname: '/tasks/[id]',
            params: { id: res.value.id, from: 'needs-you' },
          });
        return res;
      });
    }
  };

  const openMenu = () => {
    if (!item.source) return;
    swipeableRef.current?.close();
    void Haptics.selectionAsync().catch(() => {});
    setMenuOpen(true);
  };

  const openUrl = () => {
    setMenuOpen(false);
    if (!item.url) return;
    if (item.url.startsWith('/assistant') || item.url.startsWith('/chat')) {
      router.push('/chat');
    } else if (item.url.startsWith('/today') || item.url.startsWith('/needs-you')) {
      requestHomePage('today');
      router.navigate('/');
    } else if (item.url.startsWith('/tasks')) {
      requestHomePage('tasks');
      router.navigate('/');
    } else if (item.url.startsWith('/routines')) router.push('/routines');
    else if (item.url.startsWith('/settings')) router.push('/settings');
    else if (item.url.startsWith('http://') || item.url.startsWith('https://'))
      void WebBrowser.openBrowserAsync(item.url);
  };

  const handleRowPress = () => {
    if (selectable) {
      void Haptics.selectionAsync().catch(() => {});
      onToggleSelect?.();
      return;
    }
    if (item.source) {
      openMenu();
      return;
    }
    if (item.url) openUrl();
  };

  const suggestedLabel =
    action === 'fix-ci'
      ? t('needsYou.fixCi')
      : action === 'view-fix'
        ? t('needsYou.viewFix')
        : action === 'keep-brief'
          ? t('routines.keepTime')
          : action === 'ask'
            ? t(isReplyPromptItem(item) ? 'needsYou.draftReply' : 'needsYou.askAssistant')
            : undefined;

  const chipLabel =
    action === 'fix-ci'
      ? t('today.shortFixCi')
      : action === 'view-fix'
        ? t('needsYou.viewFix')
        : action === 'keep-brief'
          ? t('routines.keepTime')
          : action === 'ask'
            ? t(isReplyPromptItem(item) ? 'today.shortDraftReply' : 'needsYou.askAssistant')
            : undefined;

  const a11yActions: AccessibilityActionInfo[] = [
    ...(action && suggestedLabel && !offline ? [{ name: 'suggested', label: suggestedLabel }] : []),
    ...(canDone && client ? [{ name: 'done', label: t('needsYou.done') }] : []),
    ...(client && item.source ? [{ name: 'dismiss', label: t('needsYou.dismiss') }] : []),
    ...(item.source ? [{ name: 'more', label: t('needsYou.more') }] : []),
  ];

  const onAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === 'suggested') handleSuggestedAction();
    else if (event.nativeEvent.actionName === 'done') handleMarkDone();
    else if (event.nativeEvent.actionName === 'dismiss') handleDismiss();
    else if (event.nativeEvent.actionName === 'more') openMenu();
  };

  const age = relativeTime(item.createdAt, now);

  if (item.kind === 'review' && item.taskId) {
    const taskId = item.taskId;
    const altCount = Math.max(0, (task?.closure?.nextActions.length ?? 0) - 1);
    const meta = [
      item.suggestion ? t('task.closure.recommendPrefix', { label: item.suggestion }) : undefined,
      altCount > 0 ? t('task.closure.moreOptionsCount', { count: altCount }) : undefined,
      age,
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <Pressable
        accessibilityRole="link"
        onPress={() =>
          router.push({ pathname: '/tasks/[id]', params: { id: taskId, from: 'today' } })
        }
        style={({ pressed }) => [
          styles.row,
          {
            minHeight: 84,
            backgroundColor: pressed ? theme.color['surface.sunken'] : theme.color['surface.card'],
            paddingVertical: theme.space['3'],
            paddingHorizontal: theme.space['4'],
            gap: theme.space['3'],
          },
        ]}
      >
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 9999,
            backgroundColor: theme.color['status.needsYou'],
            marginTop: 6,
            alignSelf: 'flex-start',
          }}
        />
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            numberOfLines={2}
            style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
          >
            {item.title}
          </Text>
          <Text
            numberOfLines={2}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {item.why}
          </Text>
          {meta.length > 0 && (
            <Text
              numberOfLines={1}
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {meta}
            </Text>
          )}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          <Text style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}>
            {t('today.reviewAction')}
          </Text>
          <CaretRight size={16} color={theme.color.accent} />
        </View>
      </Pressable>
    );
  }
  const shortRepo = item.repository?.split('/')[1];
  const sheetMeta = [
    item.repository &&
    !item.why.includes(item.repository) &&
    !(shortRepo && item.why.includes(shortRepo))
      ? item.repository
      : undefined,
    item.why,
    age,
  ]
    .filter(Boolean)
    .join(' · ');

  const openLinkLabel =
    github && item.action === 'fix-ci'
      ? t('needsYou.openGithubActions')
      : github
        ? t('needsYou.openOnGithub')
        : t('needsYou.open');

  const rowBody = (
    <Pressable
      disabled={!selectable && !item.url && !item.source}
      onPress={handleRowPress}
      onLongPress={!selectable && item.source ? openMenu : undefined}
      delayLongPress={320}
      accessibilityRole={selectable ? 'checkbox' : 'button'}
      accessibilityState={selectable ? { checked: selected } : undefined}
      accessibilityActions={!selectable && a11yActions.length > 0 ? a11yActions : undefined}
      onAccessibilityAction={
        !selectable && a11yActions.length > 0 ? onAccessibilityAction : undefined
      }
      style={[
        styles.row,
        {
          minHeight: 84,
          backgroundColor:
            selectable && selected ? theme.color['surface.sunken'] : theme.color['surface.card'],
          paddingVertical: theme.space['3'],
          paddingLeft: theme.space['4'] + theme.space['1'],
          paddingRight: theme.space['4'],
          gap: theme.space['3'],
        },
      ]}
    >
      {selectable && (
        <View
          style={[
            styles.checkCircle,
            {
              borderRadius: theme.radius.full,
              borderColor: selected ? theme.color.accent : theme.color['text.muted'],
              backgroundColor: selected ? theme.color.accent : 'transparent',
            },
          ]}
        >
          {selected && <Check size={12} weight="bold" color={theme.color['accent.on']} />}
        </View>
      )}

      <View style={styles.flex1}>
        <Text
          numberOfLines={2}
          style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {item.title}
        </Text>
        <View style={styles.metaRow}>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[
              textStyle(theme, 'secondary', 'regular'),
              styles.metaWhy,
              { color: theme.color['text.secondary'] },
            ]}
          >
            {item.why}
          </Text>
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              styles.metaAge,
              { color: theme.color['text.secondary'] },
            ]}
          >
            {` · ${age}`}
          </Text>
        </View>
        {item.triage?.status === 'running' && (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
            <WorkingRing size={10} borderWidth={1.5} color={theme.color.accent} />
            <Text
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {t('triage.running')}
            </Text>
          </View>
        )}
        {item.triage?.status === 'done' && item.triage.summary && (
          <View
            style={{
              marginTop: theme.space['1'],
              borderRadius: theme.radius.row,
              backgroundColor: theme.color['surface.sunken'],
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['2'],
              gap: theme.space['2'],
            }}
          >
            {item.triage.urgency === 'high' && (
              <Text
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['status.needsYou'] },
                ]}
              >
                {t('triage.urgencyHigh')}
              </Text>
            )}
            <Text
              numberOfLines={3}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {item.triage.summary}
            </Text>
            {canAsk && item.triage.options && item.triage.options.length > 0 && (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.space['2'] }}>
                {item.triage.options.map((option) => (
                  <Chip
                    key={option.label}
                    surface="page"
                    disabled={offline}
                    onPress={() => askAssistant(option.prompt)}
                  >
                    {option.label}
                  </Chip>
                ))}
              </View>
            )}
            {item.triage.taskId && (
              <Pressable
                accessibilityRole="link"
                onPress={() => {
                  if (settle.settling()) return;
                  router.push({
                    pathname: '/task/[id]',
                    params: { id: item.triage!.taskId! },
                  });
                }}
                style={{
                  alignSelf: 'flex-start',
                  minHeight: 44,
                  justifyContent: 'center',
                }}
              >
                <Text
                  style={[textStyle(theme, 'caption', 'medium'), { color: theme.color.accent }]}
                >
                  {t('triage.viewTask')}
                </Text>
              </Pressable>
            )}
          </View>
        )}
        <Alert message={error} />
      </View>

      {!selectable && action && chipLabel && (
        <Chip
          surface="page"
          loading={busy}
          loadingLabel={t('needsYou.acting')}
          disabled={offline}
          {...(suggestedLabel ? { accessibilityLabel: suggestedLabel } : {})}
          onPress={settle.guard(handleSuggestedAction, { moves: true })}
        >
          {action === 'view-fix' && task ? (
            <>
              <StatusMark status={task.status} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {chipLabel}
              </Text>
            </>
          ) : (
            chipLabel
          )}
        </Chip>
      )}
    </Pressable>
  );

  return (
    <View
      style={{
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      {canSwipe ? (
        <ReanimatedSwipeable
          ref={swipeableRef}
          friction={2}
          rightThreshold={40}
          overshootRight
          overshootFriction={4}
          enableTrackpadTwoFingerGesture
          onSwipeableWillOpen={() => {
            if (!fullSwipeArmedRef.current) {
              void Haptics.selectionAsync().catch(() => {});
            }
          }}
          onSwipeableOpen={() => {
            if (fullSwipeArmedRef.current) {
              fullSwipeArmedRef.current = false;
              handleDismiss();
            }
          }}
          onSwipeableClose={() => {
            fullSwipeArmedRef.current = false;
          }}
          renderRightActions={(_progress, translation) => (
            <RightSwipeActions
              translation={translation}
              canDone={canDone}
              busy={busy}
              onDone={handleMarkDone}
              onDismiss={handleDismiss}
              onArmedChange={(armed) => {
                fullSwipeArmedRef.current = armed;
              }}
            />
          )}
        >
          {rowBody}
        </ReanimatedSwipeable>
      ) : (
        rowBody
      )}

      <BottomSheet open={menuOpen} onClose={() => setMenuOpen(false)}>
        <View style={{ paddingHorizontal: theme.space['2'], gap: theme.space['1'] }}>
          <Text
            style={[
              textStyle(theme, 'heading', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {item.title}
          </Text>
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {sheetMeta}
          </Text>
          {item.triage?.status === 'done' && item.triage.summary && (
            <View
              style={{
                marginTop: theme.space['2'],
                borderRadius: theme.radius.row,
                backgroundColor: theme.color['surface.sunken'],
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['2'],
                gap: theme.space['2'],
              }}
            >
              {item.triage.urgency === 'high' && (
                <Text
                  style={[
                    textStyle(theme, 'caption', 'medium'),
                    { color: theme.color['status.needsYou'] },
                  ]}
                >
                  {t('triage.urgencyHigh')}
                </Text>
              )}
              <Text
                selectable
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {item.triage.summary}
              </Text>
              {canAsk && item.triage.options && item.triage.options.length > 0 && (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.space['2'] }}>
                  {item.triage.options.map((option) => (
                    <Chip
                      key={option.label}
                      surface="page"
                      disabled={offline}
                      onPress={() => askAssistant(option.prompt)}
                    >
                      {option.label}
                    </Chip>
                  ))}
                </View>
              )}
            </View>
          )}
          {item.url && (
            <Pressable
              accessibilityRole="link"
              onPress={openUrl}
              style={({ pressed }) => [
                styles.sheetLink,
                {
                  minHeight: theme.size.touch,
                  gap: theme.space['2'],
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Text
                style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}
              >
                {openLinkLabel}
              </Text>
              <ArrowSquareOut size={16} color={theme.color.accent} />
            </Pressable>
          )}
        </View>

        <View
          style={{
            height: StyleSheet.hairlineWidth,
            backgroundColor: theme.color.line,
            marginVertical: theme.space['1'],
          }}
        />

        {action && suggestedLabel && (
          <SheetItem
            icon={action === 'fix-ci' ? Wrench : ChatCircle}
            label={suggestedLabel}
            emphasis
            disabled={busy || offline}
            onPress={settle.guard(handleSuggestedAction, { moves: true })}
          />
        )}
        {showAskInMenu && (
          <SheetItem
            icon={ChatCircle}
            label={t(isReplyPromptItem(item) ? 'needsYou.draftReply' : 'needsYou.askAssistant')}
            disabled={busy || offline}
            onPress={askAssistant}
          />
        )}

        {(action || showAskInMenu) && client && (
          <View
            style={{
              height: StyleSheet.hairlineWidth,
              backgroundColor: theme.color.line,
              marginVertical: theme.space['1'],
            }}
          />
        )}

        {canDone && client && (
          <SheetItem
            icon={Check}
            label={t('needsYou.done')}
            description={t('needsYou.doneDesc')}
            disabled={busy || offline}
            onPress={handleMarkDone}
          />
        )}
        {client && (
          <SheetItem
            icon={EyeSlash}
            label={t('needsYou.dismissHere')}
            description={t('needsYou.dismissDesc')}
            disabled={busy || offline}
            onPress={handleDismiss}
          />
        )}
      </BottomSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  checkCircle: {
    width: 20,
    height: 20,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swipeActions: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  swipeActionBtn: {
    width: 80,
    minHeight: 44,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  fullSwipeBanner: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  sheetLink: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  metaWhy: {
    flexShrink: 1,
  },
  metaAge: {
    flexShrink: 0,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
});
