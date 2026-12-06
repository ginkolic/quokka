// Conversation live-reply brand indicator and settled failure notices for mobile (DESIGN 1, 2, 4,
// 5, 8, 9, 11, 15). Routine tool calls are hidden from settled replies; only failed steps stay
// visible. Live turns display the eating-leaf Quokka mark and gently reveal a calm phase label
// and elapsed seconds after ~2.5s.
import {
  formatActivityDuration,
  summarizeActivity,
  type LiveReplyPhase,
} from '@quokka/client-core';
import type { ChatActivity, ChatActivityTarget } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useRouter } from 'expo-router';
import { ArrowUpRight, CaretDown, CaretUp, XCircle } from 'phosphor-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { QuokkaEatingMark } from './brand-mark.tsx';
import { LiveElapsed, usePrefersReducedMotion } from './ui.tsx';

/**
 * Brand live-reply indicator for mobile conversations (DESIGN 4, 9, 11).
 * Shows the animated eating-leaf Quokka mark immediately; after ~2.5s of waiting,
 * gently reveals a calm, tool-agnostic phase label and elapsed seconds.
 */
export function ConversationLiveIndicator({
  phase,
  since,
  delayMs = 2500,
}: {
  phase: LiveReplyPhase;
  since: string | number | undefined;
  delayMs?: number;
}) {
  const theme = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const [showLabel, setShowLabel] = useState(delayMs <= 0);
  const breath = useSharedValue(1);

  useEffect(() => {
    if (delayMs <= 0) {
      setShowLabel(true);
      return;
    }
    setShowLabel(false);
    const id = setTimeout(() => setShowLabel(true), delayMs);
    return () => clearTimeout(id);
  }, [delayMs]);

  useEffect(() => {
    if (!showLabel || reducedMotion) {
      cancelAnimation(breath);
      breath.value = 1;
      return;
    }
    breath.value = 1;
    breath.value = withRepeat(
      withSequence(
        withTiming(0.55, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(breath);
  }, [breath, reducedMotion, showLabel]);

  const labelOpacityStyle = useAnimatedStyle(() => ({
    opacity: breath.value,
  }));

  const elapsedSince = since ?? phase.startedAt;

  return (
    <View
      accessible
      accessibilityLiveRegion="polite"
      accessibilityLabel={phase.label}
      style={[styles.row, { gap: theme.space['3'], minHeight: 32 }]}
    >
      <QuokkaEatingMark size={28} reducedMotion={reducedMotion} />
      {showLabel ? (
        <View style={[styles.row, { gap: theme.space['2'] }]}>
          <Animated.Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
              labelOpacityStyle,
            ]}
          >
            {phase.label}
          </Animated.Text>
          <LiveElapsed since={elapsedSince} thresholdSec={3} prefix="· " />
        </View>
      ) : null}
    </View>
  );
}

function TargetLink({
  target,
  detailStyle = false,
}: {
  target: ChatActivityTarget;
  detailStyle?: boolean;
}) {
  const theme = useTheme();
  const router = useRouter();

  if (target.kind === 'task' && target.id) {
    const id = target.id;
    return (
      <Pressable
        accessibilityRole="button"
        onPress={() => router.push({ pathname: '/tasks/[id]', params: { id, from: 'chat' } })}
        style={[
          styles.linkBtn,
          detailStyle ? { paddingTop: theme.space['1'] } : { minHeight: theme.size.touch },
        ]}
      >
        <Text style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}>
          {t(detailStyle ? 'assistant.activity.openTaskDetail' : 'assistant.activity.openTask')}
        </Text>
        <ArrowUpRight size={16} color={theme.color.accent} />
      </Pressable>
    );
  }
  if (target.kind === 'url' && target.url) {
    const url = target.url;
    return (
      <Pressable
        accessibilityRole="link"
        onPress={() => void Linking.openURL(url).catch(() => {})}
        style={[
          styles.linkBtn,
          detailStyle ? { paddingTop: theme.space['1'] } : { minHeight: theme.size.touch },
        ]}
      >
        <Text style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}>
          {t('assistant.activity.openLink')}
        </Text>
        <ArrowUpRight size={16} color={theme.color.accent} />
      </Pressable>
    );
  }
  return null;
}

function StepDetailBox({ detail, target }: { detail: string; target?: ChatActivityTarget }) {
  const theme = useTheme();
  return (
    <View
      style={{
        marginLeft: 24,
        backgroundColor: theme.color['surface.sunken'],
        borderRadius: theme.radius.mark,
        paddingHorizontal: theme.space['3'],
        paddingVertical: theme.space['2'],
        gap: theme.space['1'],
      }}
    >
      <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }} showsVerticalScrollIndicator>
        <Text
          selectable
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['status.failed'] },
          ]}
        >
          {detail}
        </Text>
      </ScrollView>
      {target && <TargetLink target={target} detailStyle />}
    </View>
  );
}

function FailedStepRow({ step }: { step: ChatActivity }) {
  const theme = useTheme();
  const [open, setOpen] = useState(true);
  const time = formatActivityDuration(step.durationMs);

  const rowContent = (
    <View style={[styles.row, { gap: theme.space['2'], minHeight: theme.size.touch }]}>
      <XCircle size={16} color={theme.color['status.failed']} />
      <Text
        numberOfLines={open ? undefined : 2}
        style={[
          textStyle(theme, 'secondary', 'regular'),
          styles.flex1,
          { color: theme.color['status.failed'] },
        ]}
      >
        {step.label}
      </Text>
      {step.note && (
        <Text
          numberOfLines={1}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            styles.stepNote,
            { color: theme.color['text.muted'] },
          ]}
        >
          {step.note}
        </Text>
      )}
      {time && (
        <Text style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}>
          {time}
        </Text>
      )}
      {step.detail ? (
        open ? (
          <CaretUp size={16} color={theme.color['text.muted']} />
        ) : (
          <CaretDown size={16} color={theme.color['text.muted']} />
        )
      ) : null}
    </View>
  );

  return (
    <View style={{ gap: theme.space['1'] }}>
      {step.detail ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={step.label}
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((v) => !v)}
        >
          {rowContent}
        </Pressable>
      ) : (
        <View style={[styles.row, { gap: theme.space['2'] }]}>
          <View style={styles.flex1}>{rowContent}</View>
          {step.target && <TargetLink target={step.target} />}
        </View>
      )}
      {step.detail && open && (
        <StepDetailBox detail={step.detail} {...(step.target ? { target: step.target } : {})} />
      )}
    </View>
  );
}

/**
 * Quiet, borderless failure notice for settled assistant turns (DESIGN 1, 4, 8, 15).
 * Only failed steps are rendered; routine completed or waiting steps are never displayed here.
 */
export function ChatActivityGroup({
  activities,
  trailing,
}: {
  activities: ChatActivity[];
  trailing?: ReactNode;
}) {
  const theme = useTheme();
  const failedActivities = activities.filter((step) => step.status === 'failed');
  const summary = summarizeActivity(failedActivities);
  const [open, setOpen] = useState(() => summary?.total === 1);

  if (!summary) return null;

  const totalTime = formatActivityDuration(summary.totalDurationMs);

  if (summary.total === 1) {
    const only = failedActivities[0]!;
    const headline = t('assistant.activity.failedSingle', { label: only.label });

    return (
      <View style={{ gap: theme.space['1'] }}>
        <View style={[styles.row, { gap: theme.space['2'] }]}>
          {only.detail ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: open }}
              accessibilityLabel={
                open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')
              }
              onPress={() => setOpen((v) => !v)}
              style={[
                styles.row,
                styles.flex1,
                { gap: theme.space['2'], minHeight: theme.size.touch },
              ]}
            >
              <XCircle size={16} color={theme.color['status.failed']} />
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.flex1,
                  { color: theme.color['status.failed'] },
                ]}
              >
                {headline}
              </Text>
              {only.note && (
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.stepNote,
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {only.note}
                </Text>
              )}
              {totalTime && (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {`· ${totalTime}`}
                </Text>
              )}
              {open ? (
                <CaretUp size={16} color={theme.color['status.failed']} />
              ) : (
                <CaretDown size={16} color={theme.color['status.failed']} />
              )}
            </Pressable>
          ) : (
            <View
              style={[
                styles.row,
                styles.flex1,
                { gap: theme.space['2'], minHeight: theme.size.touch },
              ]}
            >
              <XCircle size={16} color={theme.color['status.failed']} />
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  styles.flex1,
                  { color: theme.color['status.failed'] },
                ]}
              >
                {headline}
              </Text>
              {only.note && (
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.stepNote,
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {only.note}
                </Text>
              )}
              {totalTime && (
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.muted'] },
                  ]}
                >
                  {`· ${totalTime}`}
                </Text>
              )}
            </View>
          )}
          {!only.detail && only.target && <TargetLink target={only.target} />}
          {trailing}
        </View>
        {only.detail && open && (
          <StepDetailBox detail={only.detail} {...(only.target ? { target: only.target } : {})} />
        )}
      </View>
    );
  }

  const headerText = t('assistant.activity.failedSummary', {
    total: summary.total,
    failed: summary.failedCount,
    label: summary.highlight.label,
  });

  return (
    <View style={{ gap: theme.space['1'] }}>
      <View style={[styles.row, { gap: theme.space['3'] }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={
            open ? t('assistant.activity.hideSteps') : t('assistant.activity.showSteps')
          }
          onPress={() => setOpen((v) => !v)}
          style={[styles.row, styles.flex1, { gap: theme.space['2'], minHeight: theme.size.touch }]}
        >
          <XCircle size={16} color={theme.color['status.failed']} />
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              styles.flex1,
              { color: theme.color['status.failed'] },
            ]}
          >
            {headerText}
          </Text>
          {totalTime && (
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.muted'] },
              ]}
            >
              {`· ${totalTime}`}
            </Text>
          )}
          {open ? (
            <CaretUp size={16} color={theme.color['status.failed']} />
          ) : (
            <CaretDown size={16} color={theme.color['status.failed']} />
          )}
        </Pressable>
        {trailing}
      </View>
      {open && (
        <View
          style={{
            marginLeft: 8,
            paddingLeft: theme.space['4'],
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderLeftColor: theme.color.line,
            gap: theme.space['1'],
          }}
        >
          {failedActivities.map((step, i) => (
            <FailedStepRow key={`${step.tool}-${i}`} step={step} />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: { flex: 1, minWidth: 0 },
  row: { flexDirection: 'row', alignItems: 'center' },
  stepNote: { maxWidth: '35%', flexShrink: 1 },
  linkBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start' },
});
