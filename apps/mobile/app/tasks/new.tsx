// Mobile direct "+ 新会话" task session launcher (PRODUCT 3.2, DESIGN 2, 4):
// Native single-page launcher for standalone workspaces, local git mounts, projects, or GitHub
// repositories, with mandate/runtime/model/thinking selection and image attachment support.
import type { NewTask, TaskMandate } from '@quokka/protocol';
import { t } from '@quokka/strings';
import * as Haptics from 'expo-haptics';
import { Stack, useRouter } from 'expo-router';
import { CaretLeft, ImageSquare, LockSimple, PaperPlaneTilt } from 'phosphor-react-native';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BrandMark } from '../../src/components/brand-mark.tsx';
import {
  ComposerAttachmentFeedback,
  ComposerAttachmentModals,
  ComposerAttachmentStrip,
  useMobileImageDraft,
} from '../../src/components/composer-attachments.tsx';
import { MobileTaskCockpitPicker } from '../../src/components/task-session-blocks.tsx';
import {
  Alert,
  bottomBarPadding,
  Card,
  KEYBOARD_DISMISS_MODE,
  KeyboardContainer,
  useKeyboardVisible,
  WorkingRing,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const TARGET_STANDALONE = 'standalone';
const TARGET_GITHUB = 'github';

function deriveTaskTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return t('tasks.newSession');
  const cleaned = firstLine.replace(/^#{1,6}\s+/, '').trim();
  const chars = Array.from(cleaned);
  return chars.length > 60 ? `${chars.slice(0, 59).join('').trimEnd()}…` : cleaned;
}

function OptionPill({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        minHeight: 38,
        paddingHorizontal: theme.space['3'],
        borderRadius: theme.radius.full,
        justifyContent: 'center',
        backgroundColor: selected ? theme.color['accent.soft'] : theme.color['surface.sunken'],
      }}
    >
      <Text
        style={[
          textStyle(theme, 'caption', selected ? 'semibold' : 'regular'),
          { color: theme.color['text.primary'] },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export default function NewTaskSessionScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const keyboardVisible = useKeyboardVisible();
  const { client, state } = useQuokka();

  const workers = state.settings?.workers;
  const availableRuntimes = useMemo(
    () => (workers?.runtimes ?? []).filter((w) => !w.unavailable),
    [workers],
  );
  const gitMounts = useMemo(
    () => (state.settings?.mounts ?? []).filter((m) => m.mode === 'git-worktree' && m.available),
    [state.settings?.mounts],
  );
  const projects = useMemo(() => state.settings?.projects ?? [], [state.settings?.projects]);

  const [target, setTarget] = useState<string>(TARGET_STANDALONE);
  const [githubRepo, setGithubRepo] = useState('');
  const [mandate, setMandate] = useState<TaskMandate>('workspace-write');
  const [runtime, setRuntime] = useState<string>(
    () => workers?.runtime ?? availableRuntimes[0]?.name ?? 'codex',
  );
  const [model, setModel] = useState<string | undefined>();
  const [thinking, setThinking] = useState<string | undefined>();
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (workers?.runtime && !availableRuntimes.some((w) => w.name === runtime)) {
      setRuntime(workers.runtime);
    }
  }, [workers?.runtime, availableRuntimes, runtime]);

  useEffect(() => {
    setModel(undefined);
    setThinking(undefined);
  }, [runtime]);

  const offline = state.connection !== 'live';
  const imageDraft = useMobileImageDraft({
    client,
    offline,
    disabled: submitting,
  });

  const needsGithubInput = target === TARGET_GITHUB;
  const hasValidTarget = !needsGithubInput || /^[\w.-]+\/[\w.-]+$/.test(githubRepo.trim());
  const hasDraft = prompt.trim().length > 0 || imageDraft.images.length > 0;
  const ready =
    Boolean(client) &&
    !offline &&
    !submitting &&
    !imageDraft.uploading &&
    hasValidTarget &&
    hasDraft;

  const selectedRuntimeInfo = workers?.runtimes.find((w) => w.name === runtime);
  const boundaryNote =
    mandate === 'readonly-compute'
      ? t('tasks.newSessionBoundaryCompute')
      : mandate === 'readonly-inspect'
        ? t('tasks.newSessionBoundaryInspect')
        : t('tasks.newSessionBoundaryWrite');

  const handleBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  const submit = async () => {
    if (!ready || !client) return;
    setSubmitting(true);
    setError(undefined);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      let attachmentIds: string[] = [];
      if (imageDraft.images.length > 0) {
        const uploaded = await imageDraft.prepareAndUploadAll();
        if (!uploaded.ok) return;
        attachmentIds = uploaded.items
          .map((item) => item.attachment?.id)
          .filter((id): id is string => typeof id === 'string');
      }
      const goalText = prompt.trim();
      const effectiveGoal = goalText || t('assistant.imageCount', { count: attachmentIds.length });
      const payload: NewTask = {
        title: deriveTaskTitle(effectiveGoal),
        goal: effectiveGoal,
        mandate,
        ...(runtime ? { runtime } : {}),
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      };
      if (target.startsWith('project:')) {
        payload.project = target.slice('project:'.length);
      } else if (target.startsWith('mount:')) {
        payload.repository = target.slice('mount:'.length);
      } else if (target === TARGET_GITHUB) {
        payload.repository = githubRepo.trim();
      }
      const res = await client.createTask(payload);
      if (!res.ok) {
        setError(
          res.status === 0
            ? t('task.instruct.offline')
            : (res.message ?? t('task.session.noAvailableTarget')),
        );
        return;
      }
      setPrompt('');
      imageDraft.clearImages();
      router.replace({ pathname: '/tasks/[id]', params: { id: res.value.id, from: 'tasks' } });
    } finally {
      setSubmitting(false);
    }
  };

  const examples = [
    t('tasks.newSessionExample1'),
    t('tasks.newSessionExample2'),
    t('tasks.newSessionExample3'),
  ];

  return (
    <View style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <View
        style={{
          paddingTop: insets.top,
          paddingHorizontal: theme.space['3'],
          backgroundColor: theme.color['surface.grouped'],
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.color.line,
        }}
      >
        <View style={[styles.inlineRow, { minHeight: 48, gap: theme.space['2'] }]}>
          <Pressable
            accessibilityRole="button"
            onPress={handleBack}
            style={[styles.inlineRow, { minHeight: theme.size.touch, gap: theme.space['1'] }]}
          >
            <CaretLeft size={20} color={theme.color['text.secondary']} />
            <Text
              style={[
                textStyle(theme, 'secondary', 'medium'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('nav.tasks')}
            </Text>
          </Pressable>
          <View style={styles.flex1} />
          <Text
            style={[
              textStyle(theme, 'secondary', 'semibold'),
              { color: theme.color['text.primary'] },
            ]}
          >
            {t('tasks.newSession')}
          </Text>
          <View style={styles.flex1} />
        </View>
      </View>

      <KeyboardContainer style={styles.flex1}>
        <ScrollView
          style={styles.flex1}
          keyboardDismissMode={KEYBOARD_DISMISS_MODE}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            padding: theme.space['4'],
            gap: theme.space['4'],
            paddingBottom: theme.space['6'],
          }}
        >
          <View style={{ gap: theme.space['2'] }}>
            <BrandMark size={32} />
            <Text
              style={[
                textStyle(theme, 'title', 'semibold'),
                { color: theme.color['text.primary'] },
              ]}
            >
              {t('tasks.newSessionTitle')}
            </Text>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('tasks.newSessionSubtitle')}
            </Text>
          </View>

          <Alert message={error} />

          <Card style={{ borderWidth: 0, padding: theme.space['4'], gap: theme.space['4'] }}>
            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('tasks.newSessionTargetLabel')}
              </Text>
              <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
                <OptionPill
                  label={t('tasks.newSessionTargetStandalone')}
                  selected={target === TARGET_STANDALONE}
                  onPress={() => setTarget(TARGET_STANDALONE)}
                />
                {projects.map((proj) => (
                  <OptionPill
                    key={proj.id}
                    label={t('tasks.newSessionTargetProject', {
                      name: proj.name,
                      count: proj.repositories.length,
                    })}
                    selected={target === `project:${proj.name}`}
                    onPress={() => setTarget(`project:${proj.name}`)}
                  />
                ))}
                {gitMounts.map((mount) => (
                  <OptionPill
                    key={mount.alias}
                    label={t('tasks.newSessionTargetLocalRepo', { alias: mount.alias })}
                    selected={target === `mount:${mount.alias}`}
                    onPress={() => setTarget(`mount:${mount.alias}`)}
                  />
                ))}
                <OptionPill
                  label={t('tasks.newSessionTargetGithubRepo')}
                  selected={target === TARGET_GITHUB}
                  onPress={() => setTarget(TARGET_GITHUB)}
                />
              </View>
              {needsGithubInput && (
                <TextInput
                  value={githubRepo}
                  onChangeText={setGithubRepo}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={t('tasks.newSessionGithubPlaceholder')}
                  placeholderTextColor={theme.color['text.muted']}
                  style={[
                    monoStyle(theme, 'secondary'),
                    {
                      minHeight: theme.size.touch,
                      paddingHorizontal: theme.space['3'],
                      borderRadius: theme.radius.row,
                      backgroundColor: theme.color['surface.sunken'],
                      color: theme.color['text.primary'],
                    },
                  ]}
                />
              )}
            </View>

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('tasks.newSessionMandateLabel')}
              </Text>
              <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
                <OptionPill
                  label={t('tasks.newSessionMandateWrite')}
                  selected={mandate === 'workspace-write'}
                  onPress={() => setMandate('workspace-write')}
                />
                <OptionPill
                  label={t('tasks.newSessionMandateInspect')}
                  selected={mandate === 'readonly-inspect'}
                  onPress={() => setMandate('readonly-inspect')}
                />
                <OptionPill
                  label={t('tasks.newSessionMandateCompute')}
                  selected={mandate === 'readonly-compute'}
                  onPress={() => setMandate('readonly-compute')}
                />
              </View>
            </View>

            <View style={{ gap: theme.space['2'] }}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'medium'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('tasks.newSessionRuntimeLabel')}
              </Text>
              <View style={[styles.chipWrap, { gap: theme.space['2'] }]}>
                {(availableRuntimes.length > 0 ? availableRuntimes : [{ name: runtime }]).map(
                  (w) => (
                    <OptionPill
                      key={w.name}
                      label={w.name}
                      selected={runtime === w.name}
                      onPress={() => setRuntime(w.name)}
                    />
                  ),
                )}
              </View>
            </View>
          </Card>

          <View style={{ gap: theme.space['2'] }}>
            {examples.map((ex, idx) => (
              <Pressable
                key={idx}
                accessibilityRole="button"
                disabled={submitting}
                onPress={() => setPrompt(ex)}
                style={({ pressed }) => ({
                  paddingHorizontal: theme.space['3'],
                  paddingVertical: theme.space['2'] + 2,
                  borderRadius: theme.radius.card,
                  backgroundColor: pressed
                    ? theme.color['surface.sunken']
                    : theme.color['surface.card'],
                })}
              >
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {ex}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>

        <View
          style={{
            paddingHorizontal: theme.space['4'],
            paddingTop: theme.space['2'],
            paddingBottom: keyboardVisible ? theme.space['2'] : bottomBarPadding(insets.bottom),
            gap: theme.space['2'],
            backgroundColor: theme.color['surface.grouped'],
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.color.line,
          }}
        >
          <ComposerAttachmentFeedback
            error={imageDraft.error}
            permissionDenied={imageDraft.permissionDenied}
            hasFailedImages={imageDraft.hasFailedImages}
            disabled={submitting || imageDraft.uploading}
            onOpenSettings={imageDraft.openSystemSettings}
            onRetryAll={() => void imageDraft.prepareAndUploadAll()}
          />
          <View style={[styles.inlineRow, styles.spaceBetween, { gap: theme.space['2'] }]}>
            <MobileTaskCockpitPicker
              client={client}
              runtime={runtime}
              currentModel={selectedRuntimeInfo?.model}
              currentThinking={selectedRuntimeInfo?.thinking}
              selectedModel={model}
              selectedThinking={thinking}
              disabled={submitting}
              onChange={(next) => {
                setModel(next.model);
                setThinking(next.thinking);
              }}
            />
            <View style={[styles.inlineRow, { gap: theme.space['1'], flexShrink: 1 }]}>
              <LockSimple size={12} color={theme.color['text.muted']} />
              <Text
                numberOfLines={1}
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'], flexShrink: 1 },
                ]}
              >
                {boundaryNote}
              </Text>
            </View>
          </View>

          <View
            style={{
              backgroundColor: theme.color['surface.card'],
              borderRadius: theme.radius.sheet,
              padding: theme.space['1'],
            }}
          >
            <ComposerAttachmentStrip
              images={imageDraft.images}
              disabled={submitting || imageDraft.uploading}
              onPreview={imageDraft.setPreviewSrc}
              onRemove={imageDraft.removeImage}
              onRetry={(key) => void imageDraft.retryImage(key)}
            />
            <View style={[styles.composerRow, { gap: theme.space['1'] }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('assistant.addImage')}
                disabled={submitting || offline || !imageDraft.canAddMore}
                onPress={imageDraft.openPicker}
                style={[
                  styles.iconBtn,
                  {
                    width: theme.size.touch,
                    height: theme.size.touch,
                    borderRadius: theme.radius.full,
                    opacity: submitting || offline || !imageDraft.canAddMore ? 0.4 : 1,
                  },
                ]}
              >
                <ImageSquare size={20} color={theme.color['text.secondary']} />
              </Pressable>
              <TextInput
                value={prompt}
                onChangeText={setPrompt}
                editable={!submitting && !offline}
                multiline
                maxLength={8000}
                placeholder={t('tasks.newSessionPromptPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                style={[
                  textStyle(theme, 'body', 'regular'),
                  styles.flex1,
                  {
                    minHeight: theme.size.touch,
                    maxHeight: 140,
                    color: theme.color['text.primary'],
                    paddingHorizontal: theme.space['1'],
                    paddingVertical: theme.space['2'],
                  },
                ]}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  submitting ? t('tasks.newSessionStarting') : t('tasks.newSessionStart')
                }
                disabled={!ready}
                onPress={() => void submit()}
                style={[
                  styles.iconBtn,
                  {
                    width: theme.size.touch,
                    height: theme.size.touch,
                    borderRadius: theme.radius.full,
                    backgroundColor: ready ? theme.color.accent : theme.color['surface.sunken'],
                  },
                ]}
              >
                {submitting || imageDraft.uploading ? (
                  <WorkingRing size={14} borderWidth={2} color={theme.color.accent} />
                ) : (
                  <PaperPlaneTilt
                    size={18}
                    weight="fill"
                    color={ready ? theme.color['accent.on'] : theme.color['text.muted']}
                  />
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardContainer>

      <ComposerAttachmentModals
        pickerOpen={imageDraft.pickerOpen}
        onClosePicker={() => imageDraft.setPickerOpen(false)}
        onPickLibrary={() => void imageDraft.pickFromLibrary()}
        onTakePhoto={() => void imageDraft.takePhoto()}
        previewSrc={imageDraft.previewSrc}
        onClosePreview={() => imageDraft.setPreviewSrc(undefined)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  spaceBetween: {
    justifyContent: 'space-between',
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  iconBtn: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
