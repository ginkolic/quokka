// The 在哪 field of a start card for a task on several repositories, on the phone (PRODUCT 3.2;
// DESIGN 3, 4, 7, 10, 12). Same rules as the web card: project name first, each repository can be
// switched between 改 and 只读 or removed for this task only, and the last one left to change stays.
import {
  HANDOFF_REPO_FOLD,
  isLastWritable,
  summarizeRepoEdits,
  toggleRepoAccess,
  toggleRepoRemoved,
  type HandoffRepoEdit,
} from '@quokka/client-core';
import type { TaskProposal } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { monoStyle, textStyle, useTheme } from '../theme/index.tsx';
import { Button, Chip } from './ui.tsx';

export function HandoffRepos({
  proposal,
  edits,
  onChange,
  disabled,
}: {
  proposal: TaskProposal;
  edits: HandoffRepoEdit[];
  onChange: (edits: HandoffRepoEdit[]) => void;
  disabled: boolean;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const proposed = proposal.repositories ?? [];
  const shown = open ? edits : edits.slice(0, HANDOFF_REPO_FOLD);
  const hidden = edits.length - HANDOFF_REPO_FOLD;
  const counts = summarizeRepoEdits(edits);
  const summary = [
    t('handoff.repos.write', { count: counts.write }),
    ...(counts.readonly ? [t('handoff.repos.readonly', { count: counts.readonly })] : []),
    ...(counts.removed ? [t('handoff.repos.removed', { count: counts.removed })] : []),
  ].join(' · ');
  const edited = counts.removed > 0 || edits.some((e, i) => e.access !== proposed[i]?.access);
  const secondary = textStyle(theme, 'secondary', 'regular');

  return (
    <View style={{ gap: theme.space['2'] }}>
      {proposal.project ? (
        <Text
          style={[
            textStyle(theme, 'secondary', 'semibold'),
            { color: theme.color['text.primary'] },
          ]}
        >
          {proposal.project}
        </Text>
      ) : null}
      <View
        style={{
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.color.line,
          borderRadius: theme.radius.mark,
        }}
      >
        {shown.map((edit, index) => {
          const last = isLastWritable(edits, index);
          const access =
            edit.access === 'write'
              ? t('handoff.repos.access.write')
              : t('handoff.repos.access.readonly');
          const suffixed = proposed[index]?.branch;
          return (
            <View
              key={`${edit.source}:${edit.name}`}
              style={[
                styles.row,
                {
                  gap: theme.space['2'],
                  paddingHorizontal: theme.space['3'],
                  paddingVertical: theme.space['1'],
                  borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.color.line,
                },
              ]}
            >
              <View style={styles.name}>
                <Text
                  style={[
                    monoStyle(theme, 'secondary'),
                    {
                      color: edit.removed ? theme.color['text.muted'] : theme.color['text.primary'],
                      textDecorationLine: edit.removed ? 'line-through' : 'none',
                    },
                  ]}
                >
                  {/* The zero-width space lets a narrow row break after the owner, not inside a name. */}
                  {edit.name.replace('/', '/\u200b')}
                </Text>
                {edit.source === 'local' ? (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('handoff.repos.local')}
                  </Text>
                ) : null}
                {!edit.removed &&
                edit.access === 'write' &&
                suffixed &&
                suffixed !== proposal.branch ? (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'regular'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('handoff.repos.branchSuffix', { branch: suffixed })}
                  </Text>
                ) : null}
              </View>
              {!edit.removed ? (
                <Chip
                  surface="page"
                  disabled={disabled || last}
                  accessibilityLabel={t('handoff.repos.accessAria', { repo: edit.name, access })}
                  onPress={() => onChange(toggleRepoAccess(edits, index))}
                >
                  {access}
                </Chip>
              ) : null}
              <Button
                variant="ghost"
                disabled={disabled || (!edit.removed && last)}
                accessibilityLabel={
                  edit.removed
                    ? t('handoff.repos.restoreAria', { repo: edit.name })
                    : t('handoff.repos.removeAria', { repo: edit.name })
                }
                onPress={() => onChange(toggleRepoRemoved(edits, index))}
              >
                {edit.removed ? t('handoff.repos.restore') : t('handoff.repos.remove')}
              </Button>
            </View>
          );
        })}
      </View>
      {hidden > 0 ? (
        <View style={styles.start}>
          <Button variant="ghost" onPress={() => setOpen(!open)}>
            {open ? t('handoff.repos.less') : t('handoff.repos.more', { count: hidden })}
          </Button>
        </View>
      ) : null}
      <Text style={[secondary, { color: theme.color['text.secondary'] }]}>
        {summary}
        {proposal.branch ? (
          <>
            {` · ${t('handoff.newBranch')} `}
            <Text style={monoStyle(theme, 'secondary')}>{proposal.branch}</Text>
          </>
        ) : null}
      </Text>
      {edited ? (
        <Text
          style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
        >
          {t('handoff.repos.onlyThisTask')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  name: {
    flex: 1,
    minWidth: 0,
  },
  start: {
    alignItems: 'flex-start',
  },
});
