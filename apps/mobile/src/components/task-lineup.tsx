// Several agents on one task (DESIGN 4), the phone's version: the lineup in a metadata line, one
// agent's part of the stream, and the row that waits for the person to hand the task over.
import { lineupLabel, taskLineup, type AssignmentGroup } from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretDown, CaretRight, Check } from 'phosphor-react-native';
import { Fragment, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { textStyle, useTheme } from '../theme/index.tsx';
import { Button } from './ui.tsx';

/** `claude › codex`, or the one agent of any other task. Goes inside a text line. */
export function TaskLineup({ task }: { task: Pick<Task, 'runtime' | 'assignments'> }) {
  const theme = useTheme();
  const lineup = taskLineup(task);
  if (!lineup) return <Text>{task.runtime}</Text>;
  return (
    <Text accessibilityLabel={lineupLabel(lineup)}>
      {lineup.map((item) => (
        <Fragment key={item.key}>
          {item.separator !== '' && (
            <Text style={{ color: theme.color['text.muted'] }}>{item.separator}</Text>
          )}
          <Text
            style={
              item.state === 'current'
                ? {
                    color: theme.color['text.primary'],
                    fontWeight: textStyle(theme, 'caption', 'semibold').fontWeight,
                  }
                : { color: theme.color['text.muted'] }
            }
          >
            {item.runtime}
          </Text>
        </Fragment>
      ))}
    </Text>
  );
}

/**
 * One agent's part of the stream. A part that was already over when the page opened is one row; one
 * that ends while the page is open stays open, so nothing moves under the reader.
 */
export function MobileAssignmentSection<T>({
  group,
  divided,
  children,
}: {
  group: AssignmentGroup<T>;
  /** Set apart from the part before it. */
  divided: boolean;
  children: ReactNode;
}) {
  const theme = useTheme();
  const finished = group.finished !== undefined;
  const [open, setOpen] = useState(!finished);

  const Caret = open ? CaretDown : CaretRight;
  return (
    <View
      style={[
        { gap: theme.space['3'] },
        divided
          ? {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
              paddingTop: theme.space['4'],
            }
          : undefined,
      ]}
    >
      {finished ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            group.completed ? t('task.lineup.partDone', { part: group.finished! }) : group.finished
          }
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((v) => !v)}
          style={({ pressed }) => [
            styles.row,
            {
              minHeight: theme.size.touch,
              gap: theme.space['2'],
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          {group.completed && <Check size={16} weight="bold" color={theme.color['status.done']} />}
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              styles.flex1,
              { color: theme.color['text.secondary'] },
            ]}
          >
            {group.finished}
          </Text>
          <Caret size={16} color={theme.color['text.muted']} />
        </Pressable>
      ) : (
        // A task with one agent has no caption. It keeps the same frame, so the page does not start
        // over under the reader when another agent is added.
        group.caption !== undefined && (
          <Text
            accessibilityRole="header"
            style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
          >
            {group.caption}
          </Text>
        )
      )}
      {(!finished || open) && <View style={{ gap: theme.space['4'] }}>{children}</View>}
    </View>
  );
}

/** One fact and one button; the button takes its own row when it does not fit beside the fact. */
export function MobileHandoverRow({
  headline,
  runtime,
  withNote,
  busy,
  disabled,
  onHandOver,
}: {
  headline: string;
  runtime: string;
  /** The composer holds a draft, which goes along. */
  withNote: boolean;
  busy: boolean;
  disabled: boolean;
  onHandOver: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.row,
        styles.wrap,
        {
          gap: theme.space['2'],
          borderWidth: 1,
          borderColor: theme.color['status.needsYou'],
          borderRadius: theme.radius.card,
          backgroundColor: theme.color['surface.card'],
          paddingLeft: theme.space['4'],
          paddingRight: theme.space['2'],
          paddingVertical: theme.space['2'],
        },
      ]}
    >
      <View style={[styles.row, styles.fact, { gap: theme.space['2'] }]}>
        <View
          style={{
            width: theme.space['2'],
            height: theme.space['2'],
            borderRadius: theme.radius.full,
            backgroundColor: theme.color['status.needsYou'],
          }}
        />
        <Text
          style={[
            textStyle(theme, 'body', 'regular'),
            styles.flex1,
            { color: theme.color['text.primary'] },
          ]}
        >
          {headline}
        </Text>
      </View>
      <Button
        variant="primary"
        loading={busy}
        disabled={disabled}
        onPress={onHandOver}
        style={styles.grow}
      >
        {t(withNote ? 'task.handover.giveWithNote' : 'task.handover.give', { runtime })}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexWrap: 'wrap' },
  flex1: { flex: 1 },
  fact: { flexGrow: 1, flexShrink: 1, flexBasis: 180 },
  grow: { flexGrow: 1 },
});
