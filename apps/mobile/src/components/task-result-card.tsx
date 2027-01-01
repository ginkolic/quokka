// Compact task result card in Mobile Conversation (Issue #176, DESIGN 1.1, 4, 8, 14):
// shows title, status, runtime + start time, one-sentence structured conclusion, and 1–2 key
// facts. The card body itself is a single semantic link (`Pressable` with `accessibilityRole="link"`),
// and the optional "继续指示" action lives in a sibling footer view so interactive controls are
// never nested inside one another.
import {
  buildTaskCardSummary,
  canContinueTaskResult,
  formatTaskStartedAt,
  isPendingNextTask,
  pendingHandover,
  relativeTime,
  taskConversationConclusion,
  taskImageUrl,
  taskRounds,
} from '@quokka/client-core';
import type { Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useRouter } from 'expo-router';
import { ArrowBendUpRight, CaretRight } from 'phosphor-react-native';
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { remoteAttachmentSource } from '../lib/images.ts';
import { useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { MobileAttachmentGallery } from './composer-attachments.tsx';
import { useMobileMarkdownMedia } from './markdown-context.tsx';
import { TaskLineup } from './task-lineup.tsx';
import { Alert, Button, Card, MetaLine, StatusMark } from './ui.tsx';

export interface MobileTaskResultCardProps {
  task: Task;
  now: number;
  offline?: boolean | undefined;
  onContinueTask?: ((task: Task) => void) | undefined;
}

export function MobileTaskResultCard({
  task,
  now,
  offline = false,
  onContinueTask,
}: MobileTaskResultCardProps) {
  const theme = useTheme();
  const router = useRouter();
  const { client, session } = useQuokka();
  const { onPreviewImage } = useMobileMarkdownMedia();
  const [busyKey, setBusyKey] = useState<string | undefined>();
  const [actionError, setActionError] = useState<string | undefined>();
  const outputImageSources = useMemo(() => {
    const imgs = task.outputImages ?? [];
    if (imgs.length === 0) return [];
    const base = client?.base ?? '/api';
    return imgs.map((img) =>
      remoteAttachmentSource(taskImageUrl(task.id, img.path, base), session?.token),
    );
  }, [task.id, task.outputImages, client?.base, session?.token]);
  const pendingNext = isPendingNextTask(task);
  const closure = pendingNext ? task.closure : undefined;
  // The result cannot be read here, so handing the task over happens on its page (DESIGN 4).
  const handover = pendingHandover(task) !== undefined;
  const summaryView = buildTaskCardSummary(task);
  const canContinue = !offline && Boolean(onContinueTask) && canContinueTaskResult(task);
  const turnCount = taskRounds(task);
  const startedLabel = formatTaskStartedAt(task.createdAt || task.startedAt);
  const keyHighlights: string[] = [];
  if (summaryView.outputText) keyHighlights.push(summaryView.outputText);
  if (summaryView.prLabel && keyHighlights.length < 2) {
    keyHighlights.push(summaryView.prLabel);
  } else if (summaryView.branch && keyHighlights.length < 2) {
    keyHighlights.push(t('task.result.branch', { branch: summaryView.branch }));
  }

  const metaItems = [
    summaryView.statusLabel,
    <TaskLineup key="lineup" task={task} />,
    startedLabel,
    ...keyHighlights,
    ...(turnCount > 1 ? [t('tasks.turnsCount', { count: turnCount })] : []),
    summaryView.durationText ?? relativeTime(task.updatedAt, now),
  ];

  const compactStopped =
    task.status === 'stopped' && !summaryView.conclusion && keyHighlights.length === 0;
  const openAria = t('task.card.openAria', { title: task.title });

  const openTask = () =>
    router.push({ pathname: '/tasks/[id]', params: { id: task.id, from: 'chat' } });

  if (compactStopped) {
    return (
      <View
        style={{
          backgroundColor: theme.color['surface.sunken'],
          borderRadius: theme.radius.card,
          overflow: 'hidden',
        }}
      >
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={openAria}
          onPress={openTask}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            minHeight: theme.size.touch,
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['3'],
            gap: theme.space['3'],
            opacity: pressed ? 0.78 : 1,
          })}
        >
          <StatusMark status={task.status} />
          <View style={[styles.flex1, { gap: theme.space['1'] }]}>
            <Text
              numberOfLines={1}
              style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
            >
              {task.title}
            </Text>
            <MetaLine items={metaItems} />
          </View>
          <CaretRight size={16} color={theme.color['text.muted']} />
        </Pressable>
        {canContinue && onContinueTask && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
              paddingHorizontal: theme.space['2'],
              paddingVertical: theme.space['1'],
            }}
          >
            <Button
              variant="ghost"
              accessibilityLabel={t('assistant.taskCard.continueTask')}
              onPress={() => onContinueTask(task)}
            >
              <ArrowBendUpRight size={16} color={theme.color['text.secondary']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('assistant.taskCard.continueTask')}
              </Text>
            </Button>
          </View>
        )}
      </View>
    );
  }

  const cardConclusion = taskConversationConclusion(task);
  const primaryAction = closure?.nextActions.find((a) => a.primary) ?? closure?.nextActions[0];

  const runQuick = async (key: string, kind: 'action' | 'settle', actionId?: string) => {
    if (!client) return;
    setBusyKey(key);
    setActionError(undefined);
    const res =
      kind === 'action' && actionId
        ? await client.advanceTaskNext(task.id, { kind: 'action', actionId })
        : await client.advanceTaskNext(task.id, { kind: 'settle' });
    setBusyKey(undefined);
    if (!res.ok) {
      setActionError(
        res.status === 0 ? t('needsYou.actOffline') : res.message || t('needsYou.itemFailed'),
      );
    }
  };

  return (
    <Card
      style={[
        styles.clip,
        {
          borderWidth: 1,
          ...(pendingNext ? { borderColor: theme.color['status.needsYou'] } : {}),
        },
      ]}
    >
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={openAria}
        onPress={openTask}
        style={({ pressed }) => ({
          opacity: pressed ? 0.78 : 1,
        })}
      >
        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['3'],
            paddingBottom:
              cardConclusion || summaryView.earlier.length > 0
                ? theme.space['2']
                : theme.space['3'],
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: theme.space['3'] }}>
            <View style={{ marginTop: 4 }}>
              <StatusMark status={task.status} />
            </View>
            <View style={[styles.flex1, { gap: theme.space['1'] }]}>
              <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                <Text
                  numberOfLines={1}
                  style={[
                    textStyle(theme, 'body', 'semibold'),
                    styles.flex1,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {task.title}
                </Text>
                <CaretRight size={16} color={theme.color['text.muted']} />
              </View>
              <MetaLine items={metaItems} />
            </View>
          </View>
        </View>

        {(cardConclusion || summaryView.earlier.length > 0) && (
          <View
            style={{
              paddingHorizontal: theme.space['4'],
              paddingBottom: theme.space['3'],
              gap: theme.space['1'],
            }}
          >
            {summaryView.earlier.map((line) => (
              <Text
                key={line}
                numberOfLines={2}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {line}
              </Text>
            ))}
            <Text
              numberOfLines={2}
              style={[
                textStyle(theme, 'secondary', 'regular'),
                {
                  color:
                    task.status === 'failed'
                      ? theme.color['status.failed']
                      : theme.color['text.secondary'],
                },
              ]}
            >
              {cardConclusion && summaryView.earlier.length > 0
                ? t('task.result.earlierRound', { round: turnCount, text: cardConclusion })
                : cardConclusion}
            </Text>
          </View>
        )}
      </Pressable>

      {outputImageSources.length > 0 && onPreviewImage && (
        <View style={{ paddingHorizontal: theme.space['4'], paddingBottom: theme.space['3'] }}>
          <MobileAttachmentGallery
            align="start"
            sources={outputImageSources}
            onPreview={onPreviewImage}
          />
        </View>
      )}

      {actionError && (
        <View style={{ paddingHorizontal: theme.space['4'], paddingBottom: theme.space['2'] }}>
          <Alert message={actionError} />
        </View>
      )}

      {handover ? null : pendingNext ? (
        <View
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: theme.space['2'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            paddingHorizontal: theme.space['3'],
            paddingVertical: theme.space['2'],
          }}
        >
          {primaryAction && (
            <Button
              variant="primary"
              disabled={offline || busyKey !== undefined}
              loading={busyKey === primaryAction.id}
              onPress={() => void runQuick(primaryAction.id, 'action', primaryAction.id)}
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['accent.on'] },
                ]}
              >
                {primaryAction.label}
              </Text>
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={offline || busyKey !== undefined}
            loading={busyKey === 'settle'}
            loadingLabel={t('task.closure.settling')}
            onPress={() => void runQuick('settle', 'settle')}
          >
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('task.closure.settle')}
            </Text>
          </Button>
        </View>
      ) : (
        canContinue &&
        onContinueTask && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.color.line,
              paddingHorizontal: theme.space['2'],
              paddingVertical: theme.space['1'],
            }}
          >
            <Button
              variant="ghost"
              accessibilityLabel={t('assistant.taskCard.continueTask')}
              onPress={() => onContinueTask(task)}
            >
              <ArrowBendUpRight size={16} color={theme.color['text.secondary']} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('assistant.taskCard.continueTask')}
              </Text>
            </Button>
          </View>
        )
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  clip: {
    overflow: 'hidden',
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  flex1: {
    flex: 1,
  },
});
