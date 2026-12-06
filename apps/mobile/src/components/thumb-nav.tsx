// One-handed bottom navigation orb, pull-up gesture bar, and navigation sheet (PRODUCT 6,
// DESIGN 2, 7, 8, 14, Today redesign §3.3 / PhoneNav): keeps all navigation inside the bottom
// thumb zone with search, two recent tasks, five place tiles, and connection state.
import { taskLine } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { usePathname, useRouter } from 'expo-router';
import {
  ChatCircle,
  GearSix,
  List,
  ListChecks,
  MagnifyingGlass,
  Repeat,
  SunHorizon,
  X,
  type Icon as PhosphorIcon,
} from 'phosphor-react-native';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import {
  activeSheetPlace,
  filterMobileSheetSearch,
  mobileNavBadgeCount,
  selectRecentTasks,
  SHEET_PLACES,
  type HomePage,
  type MobilePlace,
  type MobileSheetSearchResult,
} from '../lib/mobile-events.ts';
import { useMobileNav } from '../state/mobile-nav.tsx';
import { useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { bottomBarPadding, BottomSheet, ConnectionState, StatusMark, useSettle } from './ui.tsx';

export const THUMB_ORB_SIZE = 52;

export function thumbBarClearance(bottomInset: number): number {
  return THUMB_ORB_SIZE + bottomBarPadding(bottomInset) + 16;
}

const PLACE_META: Record<MobilePlace, { icon: PhosphorIcon; label: () => string }> = {
  today: { icon: SunHorizon, label: () => t('nav.today') },
  chat: { icon: ChatCircle, label: () => t('nav.chat') },
  tasks: { icon: ListChecks, label: () => t('nav.tasks') },
  routines: { icon: Repeat, label: () => t('nav.routines') },
  settings: { icon: GearSix, label: () => t('nav.settings') },
};

/**
 * Single-row bottom `[≡]` navigation button (DESIGN 2, 7; Phone.dc.html):
 * 52×52 circular button matching the composer pill height and carrying the Needs you count pill.
 */
export function NavOrb({ style }: { style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  const reducedMotion = useReducedMotion();
  const { state } = useQuokka();
  const { openSheet } = useMobileNav();

  const needsYouCount = state.items?.length ?? 0;
  const badgeText = needsYouCount > 99 ? '99+' : String(needsYouCount);
  const label =
    needsYouCount > 0
      ? t('mobile.nav.openMenuNeedsYou', { count: needsYouCount })
      : t('mobile.nav.openMenu');

  const prevCountRef = useRef(needsYouCount);
  const badgeScale = useSharedValue(1);

  useEffect(() => {
    if (!reducedMotion && needsYouCount > prevCountRef.current) {
      badgeScale.value = withSequence(
        withTiming(1.14, { duration: Math.round(theme.motion.small * 0.65) }),
        withSpring(1, theme.easing.snappy),
      );
    }
    prevCountRef.current = needsYouCount;
  }, [badgeScale, needsYouCount, reducedMotion, theme.easing.snappy, theme.motion.small]);

  const badgeAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: badgeScale.value }],
  }));

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        openSheet();
      }}
      style={({ pressed }) => [
        styles.orb,
        {
          width: THUMB_ORB_SIZE,
          height: THUMB_ORB_SIZE,
          borderRadius: theme.radius.full,
          backgroundColor: pressed ? theme.color['surface.sunken'] : theme.color['surface.card'],
        },
        style,
      ]}
    >
      <List size={24} color={theme.color['text.primary']} />
      {needsYouCount > 0 && (
        <Animated.View
          style={[
            styles.orbBadge,
            badgeAnimatedStyle,
            {
              borderRadius: theme.radius.full,
              backgroundColor: theme.color['status.needsYou'],
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'caption', 'semibold'),
              styles.badgeText,
              { color: theme.color['accent.on'] },
            ]}
          >
            {badgeText}
          </Text>
        </Animated.View>
      )}
    </Pressable>
  );
}

/**
 * Gesture wrapper for bottom bars: pulling upward opens the navigation sheet;
 * optional horizontal swipe callback lets empty task composers cycle recent tasks and chat.
 */
export function PullUpBar({
  children,
  onHorizontalSwipe,
  swipeEnabled = true,
}: {
  children: ReactNode;
  onHorizontalSwipe?: (delta: 1 | -1) => void;
  swipeEnabled?: boolean;
}) {
  const { openSheet } = useMobileNav();

  const pan = useMemo(() => {
    const base = Gesture.Pan().enabled(swipeEnabled).runOnJS(true);
    const configured = onHorizontalSwipe
      ? base.minDistance(18)
      : base.activeOffsetY(-18).failOffsetY(12).failOffsetX([-16, 16]);
    return configured.onEnd((ev) => {
      const absX = Math.abs(ev.translationX);
      const absY = Math.abs(ev.translationY);
      if (ev.translationY < -28 && absY > absX) {
        void Haptics.selectionAsync().catch(() => {});
        openSheet();
        return;
      }
      if (onHorizontalSwipe && absX > 44 && absX > absY) {
        void Haptics.selectionAsync().catch(() => {});
        onHorizontalSwipe(ev.translationX < 0 ? 1 : -1);
      }
    });
  }, [swipeEnabled, openSheet, onHorizontalSwipe]);

  return <GestureDetector gesture={pan}>{children}</GestureDetector>;
}

function SheetTaskRow({ task, onSelect }: { task: Task; onSelect: () => void }) {
  const theme = useTheme();
  const rawLine = taskLine(task);
  const statusLabel = t(`task.status.${task.status}`);
  const summaryText = rawLine && rawLine.trim() !== statusLabel ? rawLine : statusLabel;
  const isWaiting = task.status === 'waiting';

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onSelect}
      style={({ pressed }) => [
        styles.taskRow,
        {
          minHeight: 60,
          paddingHorizontal: theme.space['1'],
          paddingVertical: theme.space['2'],
          borderRadius: theme.radius.card,
          gap: theme.space['4'],
          backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
        },
      ]}
    >
      <View style={styles.taskMarkWrap}>
        <StatusMark status={task.status} />
      </View>
      <View style={styles.flex1}>
        <Text
          numberOfLines={1}
          style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {task.title}
        </Text>
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            {
              color: isWaiting ? theme.color['status.needsYou'] : theme.color['text.secondary'],
            },
          ]}
        >
          {summaryText}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * Global one-handed bottom navigation sheet (PRODUCT 6, DESIGN 2, PhoneNav.jpg):
 * search field, 2 recent tasks, 5 equal tiles (今天 with count, 对话, 任务, 例行, 设置),
 * and centered connection state. Uses useSettle to protect against stray taps on open/close.
 */
export function QuickSwitchSheet() {
  const theme = useTheme();
  const router = useRouter();
  const pathname = usePathname();
  const settle = useSettle();
  const { state, reconnect } = useQuokka();
  const { activePage, activeTaskId, sheetOpen, closeSheet, requestHomePage } = useMobileNav();

  const [query, setQuery] = useState('');
  const prevOpenRef = useRef(sheetOpen);

  useEffect(() => {
    if (prevOpenRef.current !== sheetOpen) {
      settle.moved();
      prevOpenRef.current = sheetOpen;
      if (sheetOpen) setQuery('');
    }
  }, [sheetOpen, settle]);

  const needsYouCount = state.items?.length ?? 0;
  const recentTasks = useMemo(
    () => (sheetOpen ? selectRecentTasks(state.tasks, 2) : []),
    [sheetOpen, state.tasks],
  );
  const searchResults = useMemo(
    () =>
      sheetOpen && query.trim().length > 0
        ? filterMobileSheetSearch({
            tasks: state.tasks,
            routines: state.routines ?? [],
            messages: state.assistant?.messages ?? [],
            query,
            limit: 4,
          })
        : [],
    [sheetOpen, state.tasks, state.routines, state.assistant?.messages, query],
  );

  const currentPlace = activeSheetPlace({ pathname, activePage, activeTaskId });

  const goHome = (page: HomePage) => {
    void Haptics.selectionAsync().catch(() => {});
    closeSheet();
    requestHomePage(page);
    router.navigate('/');
  };

  const goTask = (taskId: string) => {
    void Haptics.selectionAsync().catch(() => {});
    closeSheet();
    if (activeTaskId === taskId) return;
    if (activeTaskId) {
      router.replace({ pathname: '/tasks/[id]', params: { id: taskId, from: 'tasks' } });
    } else {
      router.push({
        pathname: '/tasks/[id]',
        params: { id: taskId, from: currentPlace },
      });
    }
  };

  const goRoute = (path: '/chat' | '/routines' | '/settings') => {
    void Haptics.selectionAsync().catch(() => {});
    closeSheet();
    if (pathname === path) return;
    // Defer push by one frame so the native Modal dismisses before the stack screen mounts.
    requestAnimationFrame(() => router.push(path));
  };

  const goPlace = (place: MobilePlace) => {
    if (place === 'today' || place === 'tasks') {
      goHome(place);
      return;
    }
    if (place === 'chat') goRoute('/chat');
    else if (place === 'routines') goRoute('/routines');
    else goRoute('/settings');
  };

  const openSearchResult = (item: MobileSheetSearchResult) => {
    if (item.kind === 'task' && item.targetId) {
      goTask(item.targetId);
    } else if (item.kind === 'chat') {
      goRoute('/chat');
    } else {
      goRoute('/routines');
    }
  };

  return (
    <BottomSheet open={sheetOpen} onClose={closeSheet}>
      <View style={{ gap: theme.space['4'], paddingTop: theme.space['1'] }}>
        <View
          style={[
            styles.searchField,
            {
              minHeight: 52,
              paddingHorizontal: theme.space['4'],
              borderRadius: theme.radius.full,
              backgroundColor: theme.color['surface.sunken'],
              gap: theme.space['3'],
            },
          ]}
        >
          <MagnifyingGlass size={20} color={theme.color['text.muted']} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t('command.placeholder')}
            placeholderTextColor={theme.color['text.muted']}
            accessibilityLabel={t('command.placeholder')}
            returnKeyType="search"
            style={[
              textStyle(theme, 'body', 'regular'),
              styles.flex1,
              { minHeight: theme.size.touch, color: theme.color['text.primary'] },
            ]}
          />
          {query.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('common.cancel')}
              onPress={() => setQuery('')}
              style={[styles.clearBtn, { width: theme.size.touch, height: theme.size.touch }]}
            >
              <X size={16} color={theme.color['text.muted']} />
            </Pressable>
          )}
        </View>

        {query.trim().length > 0 ? (
          <View style={{ paddingHorizontal: theme.space['1'] }}>
            {searchResults.length === 0 ? (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'], paddingVertical: theme.space['2'] },
                ]}
              >
                {t('command.empty')}
              </Text>
            ) : (
              searchResults.map((item) => (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  onPress={settle.guard(() => openSearchResult(item))}
                  style={({ pressed }) => [
                    styles.searchRow,
                    {
                      minHeight: 56,
                      paddingHorizontal: theme.space['2'],
                      paddingVertical: theme.space['2'],
                      borderRadius: theme.radius.row,
                      backgroundColor: pressed ? theme.color['surface.sunken'] : 'transparent',
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      textStyle(theme, 'body', 'semibold'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {item.title}
                  </Text>
                  {item.detail.length > 0 && (
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'secondary', 'regular'),
                        { color: theme.color['text.secondary'] },
                      ]}
                    >
                      {item.detail}
                    </Text>
                  )}
                </Pressable>
              ))
            )}
          </View>
        ) : (
          <View style={{ paddingHorizontal: theme.space['1'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'], paddingVertical: theme.space['1'] },
              ]}
            >
              {t('mobile.nav.recentTasks')}
            </Text>

            {recentTasks.length === 0 ? (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'], paddingVertical: theme.space['2'] },
                ]}
              >
                {t('mobile.nav.noRecentTasks')}
              </Text>
            ) : (
              <View>
                {recentTasks.map((task) => (
                  <SheetTaskRow
                    key={task.id}
                    task={task}
                    onSelect={settle.guard(() => goTask(task.id))}
                  />
                ))}
              </View>
            )}
          </View>
        )}

        <View style={[styles.placeGrid, { gap: theme.space['1'] }]}>
          {SHEET_PLACES.map((place) => {
            const { icon: Icon, label } = PLACE_META[place];
            const selected = currentPlace === place;
            const badge = mobileNavBadgeCount(place, needsYouCount);
            const tileLabel = badge > 0 ? t('nav.todayCount', { count: badge }) : label();
            return (
              <Pressable
                key={place}
                accessibilityRole="button"
                accessibilityLabel={tileLabel}
                accessibilityState={{ selected }}
                onPress={settle.guard(() => goPlace(place))}
                style={({ pressed }) => [
                  styles.placeBtn,
                  {
                    minHeight: 80,
                    borderRadius: theme.radius.card,
                    gap: theme.space['1'],
                    backgroundColor:
                      selected || pressed ? theme.color['surface.sunken'] : 'transparent',
                  },
                ]}
              >
                <Icon
                  size={24}
                  weight={selected ? 'duotone' : 'regular'}
                  color={selected ? theme.color['text.primary'] : theme.color['text.secondary']}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', selected ? 'semibold' : 'medium'),
                    {
                      color: selected ? theme.color['text.primary'] : theme.color['text.secondary'],
                    },
                  ]}
                >
                  {label()}
                </Text>
                {badge > 0 && (
                  <View
                    style={[
                      styles.tileBadge,
                      {
                        borderRadius: theme.radius.full,
                        backgroundColor: theme.color['status.needsYou'],
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'caption', 'semibold'),
                        styles.badgeText,
                        { color: theme.color['accent.on'] },
                      ]}
                    >
                      {badge > 99 ? '99+' : String(badge)}
                    </Text>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>

        <View style={styles.footCenter}>
          <ConnectionState connection={state.connection} onReconnect={reconnect} />
        </View>
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  orb: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbBadge: {
    position: 'absolute',
    top: -2,
    right: -2,
    minWidth: 20,
    height: 20,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileBadge: {
    position: 'absolute',
    top: 6,
    right: 6,
    minWidth: 20,
    height: 20,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontVariant: ['tabular-nums'],
  },
  searchField: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  clearBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchRow: {
    justifyContent: 'center',
  },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  taskMarkWrap: {
    width: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  placeGrid: {
    flexDirection: 'row',
  },
  placeBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  footCenter: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
