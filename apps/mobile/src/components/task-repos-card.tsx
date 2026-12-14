// What a task on several repositories changed, on the phone (PRODUCT 3.2; DESIGN 4, 7, 9, 10, 12).
// Only repositories with changes get a row, folded by default; the rest share one quiet line.
import {
  groupRepoChanges,
  repoChangesLine,
  type RepoChangeFile,
  type RepoChanges,
} from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { CaretDown } from 'phosphor-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';

function RepoRow({ entry, first }: { entry: RepoChanges; first: boolean }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const { repo } = entry;
  const caption = textStyle(theme, 'caption', 'regular');
  return (
    <View
      style={{
        borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
        borderTopColor: theme.color.line,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={[
          styles.row,
          {
            gap: theme.space['2'],
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['2'],
          },
        ]}
      >
        <CaretDown
          size={16}
          color={theme.color['text.muted']}
          style={{ transform: [{ rotate: open ? '180deg' : '0deg' }] }}
        />
        <Text
          style={[
            monoStyle(theme, 'secondary'),
            styles.name,
            { color: theme.color['text.primary'] },
          ]}
        >
          {repo.name}
        </Text>
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'] },
          ]}
        >
          {t('task.repos.fileCount', { count: entry.files.length })}
        </Text>
        {entry.added > 0 ? (
          <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['diff.added'] }]}>
            {`+${entry.added}`}
          </Text>
        ) : null}
        {entry.removed > 0 ? (
          <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['diff.removed'] }]}>
            {`−${entry.removed}`}
          </Text>
        ) : null}
        {repo.pushState === 'unpushed' ? (
          <Text
            style={[
              caption,
              {
                color: theme.color['text.secondary'],
                backgroundColor: theme.color['surface.sunken'],
                borderRadius: theme.radius.mark,
                paddingHorizontal: theme.space['2'],
                paddingVertical: theme.space['1'],
              },
            ]}
          >
            {t('task.repos.unpushed')}
          </Text>
        ) : repo.pushState === 'pushed' ? (
          <Text style={[caption, { color: theme.color['text.muted'] }]}>
            {t('task.repos.pushed')}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View
          style={{
            gap: theme.space['1'],
            paddingLeft: theme.space['4'] + 16 + theme.space['2'],
            paddingRight: theme.space['4'],
            paddingBottom: theme.space['3'],
          }}
        >
          {entry.files.map((file) => (
            <View key={file.path} style={[styles.row, { gap: theme.space['2'] }]}>
              <Text
                style={[
                  monoStyle(theme, 'secondary'),
                  styles.name,
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {file.path}
              </Text>
              {file.added > 0 ? (
                <Text style={[monoStyle(theme, 'secondary'), { color: theme.color['diff.added'] }]}>
                  {`+${file.added}`}
                </Text>
              ) : null}
              {file.removed > 0 ? (
                <Text
                  style={[monoStyle(theme, 'secondary'), { color: theme.color['diff.removed'] }]}
                >
                  {`−${file.removed}`}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function TaskReposBlock({
  task,
  files,
}: {
  task: Task;
  /** What changed, or undefined when it could not be read. */
  files: readonly RepoChangeFile[] | undefined;
}) {
  const theme = useTheme();
  const repos = task.repositories ?? [];
  if (repos.length === 0) return null;
  const { changed, unchanged } = groupRepoChanges(repos, files ?? []);
  const title = task.project
    ? t('task.repos.whereProject', { project: task.project, count: repos.length })
    : t('task.repos.where', { count: repos.length });
  return (
    <View
      accessibilityLabel={title}
      style={{
        backgroundColor: theme.color['surface.card'],
        borderRadius: theme.radius.card,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.color.line,
        overflow: 'hidden',
      }}
    >
      <View
        style={[
          styles.row,
          {
            gap: theme.space['2'],
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['3'],
            borderBottomWidth: changed.length + unchanged.length > 0 ? StyleSheet.hairlineWidth : 0,
            borderBottomColor: theme.color.line,
          },
        ]}
      >
        <Text
          style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {title}
        </Text>
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            { color: theme.color['text.secondary'] },
          ]}
        >
          {repoChangesLine(task, files && changed.length)}
        </Text>
      </View>
      {changed.map((entry, index) => (
        <RepoRow key={entry.repo.name} entry={entry} first={index === 0} />
      ))}
      {unchanged.length > 0 ? (
        <Text
          style={[
            textStyle(theme, 'secondary', 'regular'),
            {
              color: theme.color['text.muted'],
              paddingHorizontal: theme.space['4'],
              paddingVertical: theme.space['3'],
              borderTopWidth: changed.length > 0 ? StyleSheet.hairlineWidth : 0,
              borderTopColor: theme.color.line,
            },
          ]}
        >
          {files
            ? t('task.repos.unchanged', {
                count: unchanged.length,
                names: unchanged.map((r) => r.name).join('、'),
              })
            : unchanged.map((r) => r.name).join('、')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
  },
  name: {
    flex: 1,
    minWidth: 120,
  },
});
