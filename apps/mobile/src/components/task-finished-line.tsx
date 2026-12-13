// One quiet line where a task's newest result arrived, when its card is further up the conversation
// (DESIGN 4). It names the task and how it ended, and opens it; the card keeps the conclusion.
import { clockTime } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useRouter } from 'expo-router';
import { CaretRight } from 'phosphor-react-native';
import { Pressable, StyleSheet, Text } from 'react-native';
import { textStyle, useTheme } from '../theme/index.tsx';
import { StatusMark } from './ui.tsx';

export function MobileTaskFinishedLine({ task, at }: { task: Task; at: string }) {
  const theme = useTheme();
  const router = useRouter();
  const status = t(`task.status.${task.status}`);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${task.title} ${status}`}
      onPress={() =>
        router.push({ pathname: '/tasks/[id]', params: { id: task.id, from: 'chat' } })
      }
      style={({ pressed }) => [
        styles.row,
        { minHeight: theme.size.touch, gap: theme.space['2'], opacity: pressed ? 0.78 : 1 },
      ]}
    >
      <StatusMark status={task.status} />
      <Text
        numberOfLines={1}
        style={[
          textStyle(theme, 'secondary', 'medium'),
          styles.title,
          { color: theme.color['text.primary'] },
        ]}
      >
        {task.title}
      </Text>
      <Text
        style={[textStyle(theme, 'secondary', 'regular'), { color: theme.color['text.secondary'] }]}
      >
        {status}
      </Text>
      <Text
        style={[
          textStyle(theme, 'caption', 'regular'),
          styles.time,
          { color: theme.color['text.muted'] },
        ]}
      >
        {clockTime(at)}
      </Text>
      <CaretRight size={14} color={theme.color['text.muted']} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  title: { flexShrink: 1 },
  time: { marginLeft: 'auto', fontVariant: ['tabular-nums'] },
});
