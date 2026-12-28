// Universal zero-custom MobileTaskNextCard (DESIGN 1, 3, 4, 5, 7, 10, 12, 15):
// Mirrors web's TaskNextCard using native Expo tokens: amber-bordered card for `pending-next`
// with full-width primary dynamic action, quiet alternative rows, and two-column universal
// closure buttons (settle / discard); quiet external-wait card for `watching`.
import { pendingHandover, pickCrossReviewRuntime } from '@quokka/client-core';
import type { DynamicNextAction, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as WebBrowser from 'expo-web-browser';
import { ArrowRight, ArrowSquareOut, Clock, LockSimple, ShieldCheck } from 'phosphor-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useQuokka } from '../state/quokka.tsx';
import { textStyle, useTheme } from '../theme/index.tsx';
import { Alert, Button, Card, WorkingRing } from './ui.tsx';

export interface MobileTaskNextCardProps {
  task: Task;
  offline?: boolean | undefined;
}

function actionBadgeLabel(action: DynamicNextAction): string | undefined {
  if (action.executor === 'tool' || action.crossesBoundary) {
    return action.capabilityHint
      ? t('task.closure.executorConfirmWithCap', { capability: action.capabilityHint })
      : t('task.closure.executorTool');
  }
  if (action.capabilityHint) {
    return t('task.closure.executorWithCap', { capability: action.capabilityHint });
  }
  return undefined;
}

export function MobileTaskNextCard({ task, offline = false }: MobileTaskNextCardProps) {
  const theme = useTheme();
  const { client, state } = useQuokka();
  const closure = task.closure;
  const [busyId, setBusyId] = useState<string | undefined>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const crossReviewRuntime = pickCrossReviewRuntime(task, state.settings?.workers.runtimes);

  // Waiting between two agents is one row above the composer, not a choice at the end.
  if (!closure || pendingHandover(task)) return null;

  const busy = busyId !== undefined;
  const canDiscard = task.workspaceState !== 'cleaned';

  const run = async (
    key: string,
    call: (
      c: NonNullable<typeof client>,
    ) => ReturnType<NonNullable<typeof client>['advanceTaskNext']>,
    after?: () => void,
  ) => {
    if (!client) return;
    setBusyId(key);
    setError(undefined);
    const res = await call(client);
    setBusyId(undefined);
    if (res.ok) {
      setConfirmDiscard(false);
      after?.();
      return;
    }
    setError(res.status === 0 ? t('needsYou.actOffline') : res.message || t('needsYou.itemFailed'));
  };

  if (closure.stage === 'watching' && closure.watch) {
    const watch = closure.watch;
    return (
      <Card style={[styles.clip, { borderWidth: 1, borderColor: theme.color.line }]}>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            backgroundColor: theme.color['surface.sunken'],
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['2'],
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: theme.color.line,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
            <Clock size={16} color={theme.color.accent} />
            <Text
              style={[
                textStyle(theme, 'secondary', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('task.closure.watchingTitle')}
            </Text>
          </View>
          <Text
            style={[textStyle(theme, 'caption', 'regular'), { color: theme.color['text.muted'] }]}
          >
            {t(
              watch.kind === 'event-source'
                ? 'task.closure.watchingEventSource'
                : 'task.closure.watchingRoutine',
            )}
          </Text>
        </View>
        <View style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
          <View
            style={{
              backgroundColor: theme.color['surface.sunken'],
              borderRadius: theme.radius.row,
              padding: theme.space['3'],
              gap: theme.space['1'],
            }}
          >
            <Text
              style={[textStyle(theme, 'body', 'semibold'), { color: theme.color['text.primary'] }]}
            >
              {watch.summary}
            </Text>
            {watch.detail && (
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {watch.detail}
              </Text>
            )}
          </View>
          {error && <Alert message={error} />}
          <View style={{ flexDirection: 'row', gap: theme.space['2'] }}>
            {watch.url && (
              <Button
                variant="secondary"
                style={styles.flex1}
                onPress={() => void WebBrowser.openBrowserAsync(watch.url!)}
              >
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('needsYou.open')}
                </Text>
                <ArrowSquareOut size={16} color={theme.color['text.secondary']} />
              </Button>
            )}
            <Button
              variant="secondary"
              style={styles.flex1}
              disabled={offline || busy}
              loading={busyId === 'settle'}
              loadingLabel={t('task.closure.settling')}
              onPress={() =>
                void run('settle', (c) => c.advanceTaskNext(task.id, { kind: 'settle' }))
              }
            >
              <Text
                style={[
                  textStyle(theme, 'secondary', 'medium'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('task.closure.settle')}
              </Text>
            </Button>
          </View>
        </View>
      </Card>
    );
  }

  if (task.status !== 'waiting' || closure.stage !== 'pending-next') return null;

  const actions = closure.nextActions ?? [];
  const primaryAction = actions.find((a) => a.primary) ?? actions[0];
  const altActions = primaryAction ? actions.filter((a) => a.id !== primaryAction.id) : [];

  const triggerDynamic = (action: DynamicNextAction) => {
    void run(`action:${action.id}`, (c) =>
      c.advanceTaskNext(task.id, { kind: 'action', actionId: action.id }),
    );
  };

  return (
    <Card
      style={[
        styles.clip,
        {
          borderWidth: 1,
          borderColor: theme.color['status.needsYou'],
        },
      ]}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: theme.color['status.needsYou.soft'],
          paddingHorizontal: theme.space['4'],
          paddingVertical: theme.space['2'],
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.color.line,
          gap: theme.space['2'],
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
          <View
            style={{
              width: 9,
              height: 9,
              borderRadius: 9999,
              backgroundColor: theme.color['status.needsYou'],
            }}
          />
          <Text
            style={[
              textStyle(theme, 'secondary', 'semibold'),
              { color: theme.color['status.needsYou'] },
            ]}
          >
            {t('task.closure.pendingTitle')}
          </Text>
        </View>
        {closure.reasonLabel && (
          <Text
            numberOfLines={1}
            style={[
              textStyle(theme, 'caption', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {closure.reasonLabel}
          </Text>
        )}
      </View>

      <View style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
        <Text
          style={[textStyle(theme, 'heading', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {closure.headline}
        </Text>

        {closure.pendingChecks && closure.pendingChecks.length > 0 && (
          <View
            style={{
              backgroundColor: theme.color['surface.sunken'],
              borderRadius: theme.radius.row,
              padding: theme.space['3'],
              gap: theme.space['1'],
            }}
          >
            <Text
              style={[textStyle(theme, 'caption', 'medium'), { color: theme.color['text.muted'] }]}
            >
              {t('task.closure.pendingChecksTitle')}
            </Text>
            {closure.pendingChecks.map((check, idx) => (
              <Text
                key={`${idx}-${check}`}
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                · {check}
              </Text>
            ))}
          </View>
        )}

        {primaryAction &&
          (() => {
            const badge = actionBadgeLabel(primaryAction);
            return (
              <View style={{ gap: theme.space['1'] }}>
                <Button
                  variant="primary"
                  disabled={offline || busy}
                  loading={busyId === `action:${primaryAction.id}`}
                  onPress={() => triggerDynamic(primaryAction)}
                >
                  {primaryAction.crossesBoundary && (
                    <LockSimple size={16} color={theme.color['accent.on']} />
                  )}
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['accent.on'] },
                    ]}
                  >
                    {primaryAction.label}
                  </Text>
                </Button>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {badge ? `${badge} · ${primaryAction.summary}` : primaryAction.summary}
                </Text>
              </View>
            );
          })()}

        {altActions.map((action) => {
          const isBusy = busyId === `action:${action.id}`;
          const badge = actionBadgeLabel(action);
          return (
            <Pressable
              key={action.id}
              accessibilityRole="button"
              disabled={offline || busy}
              onPress={() => triggerDynamic(action)}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                minHeight: theme.size.touch,
                paddingHorizontal: theme.space['3'],
                paddingVertical: theme.space['2'],
                borderRadius: theme.radius.row,
                borderWidth: 1,
                borderColor: theme.color.line,
                backgroundColor: pressed
                  ? theme.color['surface.sunken']
                  : theme.color['surface.card'],
                opacity: offline || busy ? 0.6 : 1,
                gap: theme.space['2'],
              })}
            >
              <View style={[styles.flex1, { gap: 2 }]}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
                  {action.crossesBoundary && (
                    <LockSimple size={14} color={theme.color['status.needsYou']} />
                  )}
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'semibold'),
                      styles.flex1,
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {action.label}
                  </Text>
                </View>
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {badge ? `${badge} · ${action.summary}` : action.summary}
                </Text>
              </View>
              {isBusy ? (
                <WorkingRing size={16} />
              ) : (
                <ArrowRight size={16} color={theme.color['text.muted']} />
              )}
            </Pressable>
          );
        })}

        {crossReviewRuntime && (
          <Pressable
            accessibilityRole="button"
            disabled={offline || busy}
            onPress={() =>
              void run('cross-review', (c) =>
                c.advanceTaskNext(task.id, {
                  kind: 'cross-review',
                  runtime: crossReviewRuntime,
                }),
              )
            }
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              minHeight: theme.size.touch,
              paddingHorizontal: theme.space['3'],
              paddingVertical: theme.space['2'],
              borderRadius: theme.radius.row,
              borderWidth: 1,
              borderColor: theme.color.line,
              backgroundColor: pressed
                ? theme.color['surface.sunken']
                : theme.color['surface.card'],
              opacity: offline || busy ? 0.6 : 1,
              gap: theme.space['2'],
            })}
          >
            <View style={[styles.flex1, { gap: 2 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['1'] }}>
                <ShieldCheck size={15} color={theme.color['text.secondary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'semibold'),
                    styles.flex1,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('task.crossReview.button', { runtime: crossReviewRuntime })}
                </Text>
              </View>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('task.crossReview.summary', { runtime: crossReviewRuntime })}
              </Text>
            </View>
            {busyId === 'cross-review' ? (
              <WorkingRing size={16} />
            ) : (
              <ArrowRight size={16} color={theme.color['text.muted']} />
            )}
          </Pressable>
        )}

        {error && <Alert message={error} />}

        <View
          style={{
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
            paddingTop: theme.space['3'],
            flexDirection: 'row',
            gap: theme.space['2'],
          }}
        >
          {confirmDiscard ? (
            <>
              <Button
                variant="danger"
                style={styles.flex1}
                disabled={offline || busy}
                loading={busyId === 'discard'}
                loadingLabel={t('task.closure.discarding')}
                onPress={() =>
                  void run('discard', (c) => c.advanceTaskNext(task.id, { kind: 'discard' }))
                }
              >
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['status.failed'] },
                  ]}
                >
                  {t('task.closure.discardConfirm')}
                </Text>
              </Button>
              <Button variant="ghost" disabled={busy} onPress={() => setConfirmDiscard(false)}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('common.cancel')}
                </Text>
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="secondary"
                style={styles.flex1}
                disabled={offline || busy}
                loading={busyId === 'settle'}
                loadingLabel={t('task.closure.settling')}
                onPress={() =>
                  void run('settle', (c) => c.advanceTaskNext(task.id, { kind: 'settle' }))
                }
              >
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('task.closure.settle')}
                </Text>
              </Button>
              {canDiscard && (
                <Button
                  variant="secondary"
                  style={styles.flex1}
                  disabled={offline || busy}
                  onPress={() => setConfirmDiscard(true)}
                >
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'medium'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('task.closure.discard')}
                  </Text>
                </Button>
              )}
            </>
          )}
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  flex1: { flex: 1 },
});
