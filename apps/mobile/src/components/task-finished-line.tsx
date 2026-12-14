// Where a task's newest result arrived, when its card is further up the conversation (DESIGN 4):
// the task, how it ended and its conclusion, unframed. It opens the task; the card keeps the actions.
import { clockTime, taskConversationConclusion } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useRouter } from 'expo-router';
import { CaretRight } from 'phosphor-react-native';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { textStyle, useTheme } from '../theme/index.tsx';
import { StatusMark } from './ui.tsx';

export function MobileTaskFinishedLine({ task, at }: { task: Task; at: string }) {
  const theme = useTheme();
  const router = useRouter();
  const status = t(`task.status.${task.status}`);
  const conclusion = taskConversationConclusion(task);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={[task.title, status, conclusion].filter(Boolean).join(' ')}
      onPress={() =>
        router.push({ pathname: '/tasks/[id]', params: { id: task.id, from: 'chat' } })
      }
      style={({ pressed }) => [
        styles.line,
        {
          minHeight: theme.size.touch,
          paddingVertical: theme.space['2'],
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      <View style={[styles.row, { gap: theme.space['2'] }]}>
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
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'] },
          ]}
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
      </View>
      {conclusion && (
        <Text
          numberOfLines={2}
          style={[
            textStyle(theme, 'secondary', 'regular'),
            {
              marginLeft: theme.space['6'],
              color: theme.color[task.status === 'failed' ? 'status.failed' : 'text.secondary'],
            },
          ]}
        >
          {conclusion}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  line: { justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center' },
  title: { flexShrink: 1 },
  time: { marginLeft: 'auto', fontVariant: ['tabular-nums'] },
});
