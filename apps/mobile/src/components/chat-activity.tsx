// Conversation live-reply brand indicator for mobile (DESIGN 1, 2, 4, 5, 8, 9, 11, 15).
// All tool calls—both routine and failed—stay out of settled replies. Live turns display the
// eating-leaf Quokka mark, gently reveal a calm phase label and elapsed seconds after ~2.5s, and
// offer a collapsed 1-line live tool disclosure when main-assistant tools are active.
import { formatActivityDuration, type LiveReplyPhase } from '@quokka/client-core';
import type { ChatActivity } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretDown, CaretRight, Check, XCircle } from 'phosphor-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { textStyle, useTheme } from '../theme/index.tsx';
import { QuokkaEatingMark } from './brand-mark.tsx';
import { LiveElapsed, usePrefersReducedMotion, WorkingRing } from './ui.tsx';

const LIVE_TOOLS_MAX = 8;

/**
 * Brand live-reply indicator for mobile conversations (DESIGN 4, 9, 11).
 * Shows the animated eating-leaf Quokka mark immediately; after ~2.5s of waiting,
 * gently reveals a calm, tool-agnostic phase label and elapsed seconds.
 */
export function ConversationLiveIndicator({
  phase,
  since,
  delayMs = 2500,
  step,
  activities,
}: {
  phase: LiveReplyPhase;
  since: string | number | undefined;
  delayMs?: number;
  /** What a task is doing right now, as the hub says it; a conversation reply has none. */
  step?: string | undefined;
  /** In-flight main-assistant tool calls for optional collapsed live inspection. */
  activities?: readonly ChatActivity[] | undefined;
}) {
  const theme = useTheme();
  const reducedMotion = usePrefersReducedMotion();
  const [showLabel, setShowLabel] = useState(delayMs <= 0);
  const [toolsExpanded, setToolsExpanded] = useState(false);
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
  const visibleActivities =
    activities && activities.length > 0 ? activities.slice(-LIVE_TOOLS_MAX) : [];
  const runningTool = visibleActivities.findLast((act) => act.status === 'running');
  const summaryText = runningTool
    ? t('assistant.liveToolsCurrent', {
        label: runningTool.label,
        count: activities?.length ?? visibleActivities.length,
      })
    : t('assistant.liveToolsSummary', {
        count: activities?.length ?? visibleActivities.length,
      });

  return (
    <View style={{ gap: theme.space['1'] }}>
      <View
        accessible
        accessibilityLiveRegion="polite"
        accessibilityLabel={phase.label}
        style={[styles.row, { gap: theme.space['3'], minHeight: 32 }]}
      >
        <QuokkaEatingMark size={28} reducedMotion={reducedMotion} />
        {showLabel ? (
          <View style={{ flex: 1, minWidth: 0 }}>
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
            {step ? (
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {step}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      {visibleActivities.length > 0 ? (
        <View style={{ marginLeft: 40, gap: theme.space['1'] }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('assistant.liveToolsAria')}
            accessibilityState={{ expanded: toolsExpanded }}
            onPress={() => setToolsExpanded((open) => !open)}
            style={({ pressed }) => [
              styles.row,
              {
                gap: theme.space['1'],
                minHeight: 32,
                opacity: pressed ? 0.65 : 1,
              },
            ]}
          >
            {toolsExpanded ? (
              <CaretDown size={12} color={theme.color['text.muted']} />
            ) : (
              <CaretRight size={12} color={theme.color['text.muted']} />
            )}
            <Text
              numberOfLines={1}
              style={[
                textStyle(theme, 'caption', 'regular'),
                { color: theme.color['text.muted'], flexShrink: 1 },
              ]}
            >
              {summaryText}
            </Text>
          </Pressable>
          {toolsExpanded ? (
            <View
              style={{
                borderLeftWidth: StyleSheet.hairlineWidth,
                borderLeftColor: theme.color.line,
                paddingLeft: theme.space['3'],
                gap: theme.space['1'],
              }}
            >
              {visibleActivities.map((act, idx) => {
                const durationText =
                  act.durationMs !== undefined ? formatActivityDuration(act.durationMs) : undefined;
                const isRunning = act.status === 'running';
                const isFailed = act.status === 'failed';
                return (
                  <View
                    key={`${act.tool}-${idx}`}
                    style={[styles.row, { gap: theme.space['2'], paddingVertical: 2 }]}
                  >
                    {isRunning ? (
                      <WorkingRing size={12} borderWidth={1.5} color={theme.color.accent} />
                    ) : isFailed ? (
                      <XCircle size={13} color={theme.color['status.failed']} />
                    ) : (
                      <Check size={13} color={theme.color['status.done']} />
                    )}
                    <Text
                      numberOfLines={1}
                      style={[
                        textStyle(theme, 'caption', 'regular'),
                        {
                          flex: 1,
                          color: isFailed
                            ? theme.color['status.failed']
                            : isRunning
                              ? theme.color['text.primary']
                              : theme.color['text.secondary'],
                        },
                      ]}
                    >
                      {act.note ? `${act.label} · ${act.note}` : act.label}
                    </Text>
                    {durationText ? (
                      <Text
                        style={[
                          textStyle(theme, 'caption', 'regular'),
                          {
                            color: theme.color['text.muted'],
                            fontVariant: ['tabular-nums'],
                          },
                        ]}
                      >
                        {durationText}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Settled conversation turns never render inline tool-call groups (routine or failed, DESIGN 1, 4,
 * 15): outcomes, errors, and full records are surfaced by the assistant's reply, turn error
 * recovery, cards, and Audit.
 */
export function ChatActivityGroup(_props: { activities: ChatActivity[]; trailing?: ReactNode }) {
  return null;
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
});
