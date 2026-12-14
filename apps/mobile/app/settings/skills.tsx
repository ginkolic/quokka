// Settings → Skills (DESIGN 1.1, 1.4, 1.5, 1.8, 2, 5, 6, 7, 8, 9, 10, 12, 13, 15, 17.4):
// calm folded rows matching Plugins; tap a row to expand SKILL.md and metadata, toggle via button.
import { dayAndTime } from '@quokka/client-core';
import type { SkillDetail, SkillSummary } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { CaretDown, Plus, Trash, Warning } from 'phosphor-react-native';
import { useCallback, useEffect, useState } from 'react';
import {
  Alert as NativeAlert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Markdown } from '../../src/components/markdown.tsx';
import {
  Alert,
  Button,
  Card,
  OfflineBanner,
  SkeletonRows,
  WorkingRing,
} from '../../src/components/ui.tsx';
import { useNow, useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

type ApiResult = { ok: true } | { ok: false; status: number; message?: string };
const errorOf = (res: ApiResult) =>
  res.ok
    ? undefined
    : res.status === 0
      ? t('needsYou.actOffline')
      : (res.message ?? t('settings.failed'));

function slugifySkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function extractFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { body: normalized.trim() };
  const closeIdx = normalized.indexOf('\n---', 4);
  if (closeIdx === -1) return { body: normalized.trim() };
  const after = normalized.slice(closeIdx + 4);
  if (after !== '' && !after.startsWith('\n')) return { body: normalized.trim() };
  const fmLines = normalized.slice(4, closeIdx).split('\n');
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < fmLines.length; i++) {
    const match = /^(name|description)\s*:\s*(.*)$/.exec(fmLines[i]!);
    if (!match) continue;
    const key = match[1]!;
    const rest = match[2]!.trim();
    let value = '';
    if (/^[>|][+-]?$/.test(rest)) {
      const lines: string[] = [];
      while (i + 1 < fmLines.length) {
        const next = fmLines[i + 1]!;
        if (next.trim() === '') {
          lines.push('');
          i++;
        } else if (/^[ \t]+/.test(next)) {
          lines.push(next.trim());
          i++;
        } else {
          break;
        }
      }
      value = rest.startsWith('>')
        ? lines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
        : lines.join('\n').trim();
    } else {
      value = rest.replace(/^["']|["']$/g, '').trim();
    }
    if (key === 'name' && value) name = value;
    if (key === 'description' && value) description = value;
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    body: after.replace(/^\n+/, '').trim(),
  };
}

function SkillRow({
  skill,
  divider,
  now,
  onToggled,
  onRemoved,
}: {
  skill: SkillSummary;
  divider: boolean;
  now: number;
  onToggled: (next: SkillSummary) => void;
  onRemoved: (id: string) => void;
}) {
  const theme = useTheme();
  const { client } = useQuokka();
  const [expanded, setExpanded] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [detail, setDetail] = useState<SkillDetail | undefined>();
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const toggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !detail && !loadingDetail && client) {
      setLoadingDetail(true);
      setError(undefined);
      void client.skillDetail(skill.id).then((res) => {
        setLoadingDetail(false);
        if (res.ok) setDetail(res.value);
        else setError(errorOf(res));
      });
    }
  };

  const handleToggle = (value: boolean) => {
    if (!client) return;
    setBusy(true);
    setError(undefined);
    void client.setSkillEnabled(skill.id, value).then((res) => {
      setBusy(false);
      if (res.ok) onToggled(res.value);
      else setError(errorOf(res));
    });
  };

  const confirmRemove = () => {
    if (!client) return;
    NativeAlert.alert(
      t('settings.skills.removeTitle'),
      t('settings.skills.removeBody', { name: skill.name }),
      [
        { text: t('settings.skills.cancel'), style: 'cancel' },
        {
          text: t('settings.skills.remove'),
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            setError(undefined);
            void client.removeSkill(skill.id).then((res) => {
              setBusy(false);
              if (res.ok) onRemoved(skill.id);
              else setError(errorOf(res));
            });
          },
        },
      ],
    );
  };

  const installedTime = skill.installedAt ? dayAndTime(skill.installedAt, now) : undefined;
  const showSlug = skill.name.trim().toLowerCase() !== skill.id.trim().toLowerCase();

  return (
    <View
      style={{
        padding: theme.space['4'],
        gap: theme.space['3'],
        borderTopWidth: divider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: theme.color.line,
      }}
    >
      <View style={[styles.row, { gap: theme.space['3'] }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(
            expanded ? 'settings.skills.collapseLabel' : 'settings.skills.expandLabel',
            { name: skill.name },
          )}
          accessibilityState={{ expanded }}
          onPress={toggleExpand}
          style={styles.headerPress}
        >
          <View style={[styles.titleRow, { gap: theme.space['2'] }]}>
            <CaretDown
              size={16}
              color={theme.color['text.muted']}
              style={{ transform: [{ rotate: expanded ? '0deg' : '-90deg' }] }}
            />
            <Text style={[textStyle(theme, 'body', 'medium'), styles.flexShrink]}>
              {skill.name}
            </Text>
            <Text
              style={[
                textStyle(theme, 'caption', 'medium'),
                {
                  color: skill.enabled ? theme.color['status.done'] : theme.color['text.secondary'],
                },
              ]}
            >
              {t(skill.enabled ? 'settings.skills.on' : 'settings.skills.off')}
            </Text>
            {skill.hasScripts && (
              <View style={[styles.inlineRow, { gap: theme.space['1'] }]}>
                <Warning size={16} color={theme.color['status.needsYou']} />
                <Text
                  style={[
                    textStyle(theme, 'caption', 'regular'),
                    { color: theme.color['status.needsYou'] },
                  ]}
                >
                  {t('settings.skills.scriptsBadge')}
                </Text>
              </View>
            )}
          </View>
          <Text
            numberOfLines={expanded ? undefined : 1}
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'], marginTop: theme.space['1'] },
            ]}
          >
            {skill.description}
          </Text>
        </Pressable>

        <Button variant="secondary" disabled={busy} onPress={() => handleToggle(!skill.enabled)}>
          {t(skill.enabled ? 'settings.skills.turnOff' : 'settings.skills.turnOn')}
        </Button>
      </View>

      {expanded && (
        <View style={{ gap: theme.space['3'] }}>
          <View style={[styles.badgesRow, { gap: theme.space['2'] }]}>
            {showSlug && (
              <Text style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}>
                {skill.id}
              </Text>
            )}
            {skill.installedBy && (
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t(
                  skill.installedBy === 'assistant'
                    ? 'settings.skills.installedBy.assistant'
                    : 'settings.skills.installedBy.user',
                )}
              </Text>
            )}
            {installedTime && (
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {installedTime}
              </Text>
            )}
            {skill.hasScripts && (
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['status.needsYou'] },
                ]}
              >
                {t('settings.skills.scriptsNote')}
              </Text>
            )}
            {skill.sourceUrl && (
              <Pressable
                accessibilityRole="link"
                onPress={() => void WebBrowser.openBrowserAsync(skill.sourceUrl!)}
              >
                <Text
                  style={[textStyle(theme, 'caption', 'medium'), { color: theme.color.accent }]}
                >
                  {t('settings.skills.sourceLink')}
                </Text>
              </Pressable>
            )}
          </View>

          {skill.files.length > 0 && (
            <View style={[styles.badgesRow, { gap: theme.space['2'] }]}>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('settings.skills.filesLabel')}
              </Text>
              {(showAllFiles ? skill.files : skill.files.slice(0, 12)).map((file) => {
                const isScript = skill.scriptFiles.includes(file);
                return (
                  <View
                    key={file}
                    style={[
                      styles.badge,
                      {
                        maxWidth: '100%',
                        backgroundColor: isScript
                          ? theme.color['status.needsYou.soft']
                          : theme.color['surface.sunken'],
                        borderRadius: theme.radius.mark,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      style={[
                        monoStyle(theme, 'caption'),
                        {
                          maxWidth: '100%',
                          color: isScript
                            ? theme.color['status.needsYou']
                            : theme.color['text.secondary'],
                        },
                      ]}
                    >
                      {file}
                    </Text>
                  </View>
                );
              })}
              {skill.files.length > 12 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showAllFiles }}
                  onPress={() => setShowAllFiles((v) => !v)}
                  style={{
                    minHeight: theme.size.touch,
                    justifyContent: 'center',
                    paddingHorizontal: theme.space['2'],
                  }}
                >
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {showAllFiles
                      ? t('common.showLess')
                      : t('settings.skills.moreFiles', { count: skill.files.length - 12 })}
                  </Text>
                </Pressable>
              )}
            </View>
          )}

          {loadingDetail ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.space['2'] }}>
              <WorkingRing size={12} borderWidth={2} color={theme.color.accent} />
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.muted'] },
                ]}
              >
                {t('settings.skills.loadingContent')}
              </Text>
            </View>
          ) : detail ? (
            <ScrollView
              nestedScrollEnabled
              style={{
                maxHeight: 320,
                borderRadius: theme.radius.card,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.color.line,
                backgroundColor: theme.color['surface.page'],
              }}
              contentContainerStyle={{ padding: theme.space['3'] }}
            >
              <Markdown>{detail.content}</Markdown>
            </ScrollView>
          ) : null}

          {skill.origin === 'managed' && (
            <View style={styles.actionsRow}>
              <Button variant="danger" disabled={busy} onPress={confirmRemove}>
                <Trash size={16} color={theme.color['status.failed']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['status.failed'] },
                  ]}
                >
                  {t('settings.skills.remove')}
                </Text>
              </Button>
            </View>
          )}
        </View>
      )}

      {error && <Alert message={error} />}
    </View>
  );
}

export default function SkillsSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const now = useNow(30_000);
  const { client, state } = useQuokka();
  const [skills, setSkills] = useState<SkillSummary[] | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const [adding, setAdding] = useState(false);
  const [id, setId] = useState('');
  const [description, setDescription] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [content, setContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [addError, setAddError] = useState<string | undefined>();

  const load = useCallback(
    async (isRefresh = false) => {
      if (!client) return;
      if (isRefresh) setRefreshing(true);
      setError(undefined);
      const res = await client.skillsList();
      if (isRefresh) setRefreshing(false);
      if (res.ok) setSkills(res.value);
      else setError(errorOf(res));
    },
    [client],
  );

  useEffect(() => {
    void load();
  }, [load, state.settings]);

  const handleContentChange = (next: string) => {
    setContent(next);
    if (next.trimStart().startsWith('---\n')) {
      const parsed = extractFrontmatter(next);
      if (parsed.name && !id.trim()) setId(slugifySkillName(parsed.name));
      if (parsed.description && !description.trim()) setDescription(parsed.description);
    }
  };

  const resetForm = () => {
    setId('');
    setDescription('');
    setSourceUrl('');
    setContent('');
    setAddError(undefined);
    setAdding(false);
  };

  const handleInstall = async () => {
    if (!client) return;
    const parsed = extractFrontmatter(content);
    const finalId = id.trim() || (parsed.name ? slugifySkillName(parsed.name) : '');
    const finalName = parsed.name || finalId;
    const finalDesc = description.trim() || parsed.description || '';
    setSaving(true);
    setAddError(undefined);
    const res = await client.installSkill({
      id: finalId,
      ...(finalName ? { name: finalName } : {}),
      description: finalDesc,
      content: parsed.body,
      ...(sourceUrl.trim() ? { sourceUrl: sourceUrl.trim() } : {}),
    });
    setSaving(false);
    if (res.ok) {
      resetForm();
      void load();
    } else {
      setAddError(errorOf(res));
    }
  };

  const managed = (skills ?? []).filter((s) => s.origin === 'managed');
  const external = (skills ?? []).filter((s) => s.origin === 'external');
  const showGroupTitles = managed.length > 0 && external.length > 0;

  const inputStyle = {
    minHeight: 44,
    borderRadius: theme.radius.row,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.color.line,
    backgroundColor: theme.color['surface.page'],
    paddingHorizontal: theme.space['3'],
    paddingVertical: theme.space['2'],
    color: theme.color['text.primary'],
  };

  return (
    <>
      <Stack.Screen
        options={{
          headerShown: true,
          title: '',
          headerBackTitle: t('nav.settings'),
          headerStyle: { backgroundColor: theme.color['surface.grouped'] },
          headerTintColor: theme.color['text.primary'],
          headerShadowVisible: false,
        }}
      />
      <ScrollView
        style={[styles.flex1, { backgroundColor: theme.color['surface.grouped'] }]}
        contentContainerStyle={{
          padding: theme.space['4'],
          paddingBottom: Math.max(insets.bottom, theme.space['4']) + theme.space['4'],
          gap: theme.space['4'],
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void load(true)}
            tintColor={theme.color.accent}
          />
        }
      >
        <Text
          accessibilityRole="header"
          style={[textStyle(theme, 'display', 'semibold'), { color: theme.color['text.primary'] }]}
        >
          {t('settings.skills.title')}
        </Text>

        {state.connection === 'reconnecting' && (
          <OfflineBanner
            message={t(state.items === undefined ? 'needsYou.readOffline' : 'needsYou.offline')}
          />
        )}

        {error && (
          <View style={{ gap: theme.space['2'] }}>
            <Alert message={error} />
            <Button variant="secondary" onPress={() => void load()}>
              <Text style={textStyle(theme, 'secondary', 'medium')}>
                {t('settings.skills.retry')}
              </Text>
            </Button>
          </View>
        )}

        {skills === undefined ? (
          <Card style={styles.borderlessCard}>
            <SkeletonRows />
          </Card>
        ) : skills.length === 0 ? (
          <Text
            style={[
              textStyle(theme, 'secondary', 'regular'),
              { color: theme.color['text.secondary'] },
            ]}
          >
            {t('settings.skills.empty')}
          </Text>
        ) : (
          <>
            {managed.length > 0 && (
              <View style={{ gap: theme.space['2'] }}>
                {showGroupTitles && (
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.skills.managedGroup')}
                  </Text>
                )}
                <Card style={styles.borderlessCard}>
                  {managed.map((skill, idx) => (
                    <SkillRow
                      key={skill.id}
                      skill={skill}
                      divider={idx > 0}
                      now={now}
                      onToggled={(next) =>
                        setSkills((prev) => prev?.map((s) => (s.id === next.id ? next : s)))
                      }
                      onRemoved={(removedId) =>
                        setSkills((prev) => prev?.filter((s) => s.id !== removedId))
                      }
                    />
                  ))}
                </Card>
              </View>
            )}

            {external.length > 0 && (
              <View style={{ gap: theme.space['2'] }}>
                <View style={[styles.inlineRow, { gap: theme.space['2'] }]}>
                  <Text
                    style={[
                      textStyle(theme, 'caption', 'medium'),
                      { color: theme.color['text.muted'] },
                    ]}
                  >
                    {t('settings.skills.externalGroup')}
                  </Text>
                  <Text style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}>
                    {t('settings.skills.externalTag')}
                  </Text>
                </View>
                <Card style={styles.borderlessCard}>
                  {external.map((skill, idx) => (
                    <SkillRow
                      key={skill.id}
                      skill={skill}
                      divider={idx > 0}
                      now={now}
                      onToggled={(next) =>
                        setSkills((prev) => prev?.map((s) => (s.id === next.id ? next : s)))
                      }
                      onRemoved={(removedId) =>
                        setSkills((prev) => prev?.filter((s) => s.id !== removedId))
                      }
                    />
                  ))}
                </Card>
              </View>
            )}
          </>
        )}

        {!adding ? (
          <Button variant="secondary" onPress={() => setAdding(true)}>
            <Plus size={16} color={theme.color['text.primary']} />
            <Text style={textStyle(theme, 'secondary', 'medium')}>
              {t('settings.skills.addOpen')}
            </Text>
          </Button>
        ) : (
          <Card
            style={[styles.borderlessCard, { padding: theme.space['4'], gap: theme.space['3'] }]}
          >
            <Text style={textStyle(theme, 'body', 'semibold')}>
              {t('settings.skills.addTitle')}
            </Text>

            <View style={{ gap: theme.space['1'] }}>
              <Text style={textStyle(theme, 'secondary', 'medium')}>
                {t('settings.skills.idField')}
              </Text>
              <TextInput
                value={id}
                onChangeText={setId}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('settings.skills.idPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                style={[inputStyle, monoStyle(theme, 'secondary')]}
              />
            </View>

            <View style={{ gap: theme.space['1'] }}>
              <Text style={textStyle(theme, 'secondary', 'medium')}>
                {t('settings.skills.descField')}
              </Text>
              <TextInput
                value={description}
                onChangeText={setDescription}
                placeholder={t('settings.skills.descPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                style={[inputStyle, textStyle(theme, 'secondary')]}
              />
            </View>

            <View style={{ gap: theme.space['1'] }}>
              <Text style={textStyle(theme, 'secondary', 'medium')}>
                {t('settings.skills.sourceField')}
              </Text>
              <TextInput
                value={sourceUrl}
                onChangeText={setSourceUrl}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder={t('settings.skills.sourcePlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                style={[inputStyle, monoStyle(theme, 'secondary')]}
              />
            </View>

            <View style={{ gap: theme.space['1'] }}>
              <Text style={textStyle(theme, 'secondary', 'medium')}>
                {t('settings.skills.contentField')}
              </Text>
              <TextInput
                value={content}
                onChangeText={handleContentChange}
                multiline
                numberOfLines={6}
                textAlignVertical="top"
                placeholder={t('settings.skills.contentPlaceholder')}
                placeholderTextColor={theme.color['text.muted']}
                style={[
                  inputStyle,
                  monoStyle(theme, 'secondary'),
                  { minHeight: 140, maxHeight: 240 },
                ]}
              />
            </View>

            {addError && <Alert message={addError} />}

            <View style={[styles.actionsRow, { gap: theme.space['2'] }]}>
              <Button
                variant="primary"
                loading={saving}
                loadingLabel={t('settings.skills.installing')}
                onPress={() => void handleInstall()}
              >
                {t('settings.skills.install')}
              </Button>
              <Button variant="secondary" disabled={saving} onPress={resetForm}>
                <Text style={textStyle(theme, 'secondary', 'medium')}>
                  {t('settings.skills.cancel')}
                </Text>
              </Button>
            </View>
          </Card>
        )}
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: { flex: 1 },
  borderlessCard: { borderWidth: 0 },
  flexShrink: { flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerPress: { flex: 1, minHeight: 44, justifyContent: 'center' },
  titleRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  inlineRow: { flexDirection: 'row', alignItems: 'center' },
  badgesRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  badge: { paddingHorizontal: 8, paddingVertical: 2 },
  actionsRow: { flexDirection: 'row', alignItems: 'center' },
});
