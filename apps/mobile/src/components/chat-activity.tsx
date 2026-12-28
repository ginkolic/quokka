// Conversation live-reply brand indicator for mobile (DESIGN 1, 2, 4, 5, 8, 9, 11, 15).
// All tool calls—both routine and failed—stay out of settled replies. Live turns display the
// eating-leaf Quokka mark and gently reveal a calm phase label and elapsed seconds after ~2.5s.
import type { LiveReplyPhase } from '@quokka/client-core';
import type { ChatActivity } from '@quokka/protocol';
import { useEffect, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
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
  step,
}: {
  phase: LiveReplyPhase;
  since: string | number | undefined;
  delayMs?: number;
  /** What a task is doing right now, as the hub says it; a conversation reply has none. */
  step?: string | undefined;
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
              style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
            >
              {step}
            </Text>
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
