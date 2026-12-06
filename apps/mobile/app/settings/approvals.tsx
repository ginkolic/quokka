// Settings → Approvals & Grants (PhoneSettingsApprovals board, PRODUCT 5, #117): three radio
// cards, full-access warning, always-visible confirm-floor card, today's audit link, standing
// grants with ghost revoke, and ask-next-time rules.
import type { ApprovalMode, Grant } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { Stack, useRouter } from 'expo-router';
import {
  CaretDown,
  CaretRight,
  CircleIcon as Circle,
  RadioButton,
  Warning,
} from 'phosphor-react-native';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Alert,
  BottomSheet,
  Button,
  Card,
  OfflineBanner,
  SkeletonRows,
  useSettle,
} from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../../src/theme/index.tsx';

const CONFIRM_FLOOR_KEYS = [
  'settings.approvals.confirmFloor.send',
  'settings.approvals.confirmFloor.public',
  'settings.approvals.confirmFloor.money',
  'settings.approvals.confirmFloor.deleteCloud',
  'settings.approvals.confirmFloor.credentials',
] as const;

export default function ApprovalsSettingsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const settle = useSettle();
  const { client, state } = useQuokka();
  const approvals = state.settings?.approvals;
  const grants = state.settings?.grants ?? [];
  const askRules = state.settings?.askRules ?? [];
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [revoking, setRevoking] = useState<Grant | undefined>();
  const [sandboxDetailOpen, setSandboxDetailOpen] = useState(false);

  const options: {
    mode: ApprovalMode;
    title: `settings.mode.${ApprovalMode}`;
    body: 'settings.mode.askBody' | 'settings.mode.autoBody' | 'settings.mode.fullBody';
    subBody?: 'settings.approvals.autoSubBody';
    unavailable: string | undefined;
    detail?: string | undefined;
  }[] = approvals
    ? [
        {
          mode: 'auto',
          title: 'settings.mode.auto',
          body: 'settings.mode.autoBody',
          subBody: 'settings.approvals.autoSubBody',
          unavailable: approvals.auto ? undefined : t('settings.mode.autoNeedsModel'),
        },
        {
          mode: 'ask',
          title: 'settings.mode.ask',
          body: 'settings.mode.askBody',
          unavailable: undefined,
        },
        {
          mode: 'full',
          title: 'settings.mode.full',
          body: 'settings.mode.fullBody',
          unavailable: approvals.fullAccess ? undefined : (approvals.fullAccessReason ?? ''),
          detail: approvals.fullAccess ? undefined : approvals.fullAccessDetail,
        },
      ]
    : [];

  const revokeAskRule = async (ruleId: number) => {
    if (!client) return;
    setSaving(true);
    setError(undefined);
    const result = await client.revokeAskRule(ruleId);
    setSaving(false);
    if (!result.ok) {
      setError(
        result.status === 0 ? t('needsYou.actOffline') : (result.message ?? t('settings.failed')),
      );
    }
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
          paddingBottom: theme.space['4'] + insets.bottom,
          gap: theme.space['4'],
        }}
      >
        <Text
          accessibilityRole="header"
          style={[
            textStyle(theme, 'display', 'semibold'),
            { color: theme.color['text.primary'], paddingHorizontal: theme.space['1'] },
          ]}
        >
          {t('settings.nav.approvals')}
        </Text>

        {state.connection === 'reconnecting' && <OfflineBanner message={t('needsYou.offline')} />}

        {!approvals ? (
          <SkeletonRows count={3} />
        ) : (
          <>
            <View style={{ gap: theme.space['2'] }}>
              <Text
                accessibilityRole="header"
                style={[
                  textStyle(theme, 'secondary', 'semibold'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.approvals.title')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'caption', 'regular'),
                  { color: theme.color['text.muted'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.approvals.scopeNote')}
              </Text>
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel={t('settings.approvals.title')}
                style={{ gap: theme.space['2'] }}
              >
                {options.map((opt) => {
                  const checked = approvals.mode === opt.mode;
                  const disabled = saving || opt.unavailable !== undefined;
                  return (
                    <View
                      key={opt.mode}
                      style={{
                        borderRadius: theme.radius.card,
                        borderWidth: checked ? 2 : 0,
                        borderColor: checked ? theme.color.accent : 'transparent',
                        backgroundColor: checked
                          ? theme.color['accent.soft']
                          : theme.color['surface.card'],
                      }}
                    >
                      <Pressable
                        accessibilityRole="radio"
                        accessibilityState={{ checked, disabled }}
                        disabled={disabled}
                        onPress={() => {
                          if (!client || checked) return;
                          setSaving(true);
                          setError(undefined);
                          void client.setApprovalMode(opt.mode).then((res) => {
                            setSaving(false);
                            if (!res.ok)
                              setError(
                                res.status === 0
                                  ? t('needsYou.actOffline')
                                  : (res.message ?? t('settings.failed')),
                              );
                          });
                        }}
                        style={{
                          flexDirection: 'row',
                          alignItems: 'flex-start',
                          minHeight: 64,
                          paddingHorizontal: theme.space['4'],
                          paddingVertical: theme.space['3'],
                          gap: theme.space['3'],
                          opacity: disabled && !checked ? 0.5 : 1,
                        }}
                      >
                        <View style={{ marginTop: theme.space['1'] }}>
                          {checked ? (
                            <RadioButton size={20} color={theme.color.accent} />
                          ) : (
                            <Circle size={20} color={theme.color.line} />
                          )}
                        </View>
                        <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                          <Text
                            style={[
                              textStyle(theme, 'body', 'semibold'),
                              { color: theme.color['text.primary'] },
                            ]}
                          >
                            {t(opt.title)}
                          </Text>
                          <Text
                            style={[
                              textStyle(theme, 'secondary', 'regular'),
                              { color: theme.color['text.secondary'] },
                            ]}
                          >
                            {t(opt.body)}
                          </Text>
                          {opt.subBody && !opt.unavailable && (
                            <Text
                              style={[
                                textStyle(theme, 'secondary', 'regular'),
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {t(opt.subBody)}
                            </Text>
                          )}
                          {opt.unavailable && (
                            <Text
                              style={[
                                textStyle(theme, 'caption', 'regular'),
                                { color: theme.color['text.muted'] },
                              ]}
                            >
                              {opt.unavailable}
                            </Text>
                          )}
                        </View>
                      </Pressable>
                      {opt.detail && (
                        <View
                          style={{
                            paddingHorizontal: theme.space['4'],
                            paddingBottom: theme.space['3'],
                            paddingLeft: theme.space['4'] + 20 + theme.space['3'],
                            gap: theme.space['2'],
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded: sandboxDetailOpen }}
                            onPress={() => setSandboxDetailOpen((open) => !open)}
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              alignSelf: 'flex-start',
                              minHeight: 44,
                              gap: theme.space['1'],
                            }}
                          >
                            <Text
                              style={[
                                textStyle(theme, 'caption', 'medium'),
                                { color: theme.color['text.secondary'] },
                              ]}
                            >
                              {t('settings.mode.detail')}
                            </Text>
                            <CaretDown
                              size={16}
                              color={theme.color['text.secondary']}
                              style={{
                                transform: [{ rotate: sandboxDetailOpen ? '180deg' : '0deg' }],
                              }}
                            />
                          </Pressable>
                          {sandboxDetailOpen && (
                            <ScrollView
                              nestedScrollEnabled
                              style={{
                                maxHeight: 180,
                                backgroundColor: theme.color['surface.sunken'],
                                borderRadius: theme.radius.mark,
                              }}
                              contentContainerStyle={{ padding: theme.space['3'] }}
                            >
                              <Text
                                selectable
                                style={[
                                  monoStyle(theme, 'caption'),
                                  { color: theme.color['text.secondary'] },
                                ]}
                              >
                                {opt.detail}
                              </Text>
                            </ScrollView>
                          )}
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
            </View>

            {approvals.mode === 'full' && (
              <View
                style={[
                  styles.topRow,
                  {
                    gap: theme.space['2'],
                    backgroundColor: theme.color['status.needsYou.soft'],
                    borderRadius: theme.radius.card,
                    paddingHorizontal: theme.space['4'],
                    paddingVertical: theme.space['3'],
                  },
                ]}
              >
                <View style={{ marginTop: theme.space['1'] }}>
                  <Warning size={16} color={theme.color['status.needsYou']} />
                </View>
                <Text
                  style={[
                    styles.flex1,
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('settings.approvals.fullWarn')}
                </Text>
              </View>
            )}

            <Card
              style={{
                borderWidth: 0,
                padding: theme.space['4'],
                gap: theme.space['3'],
              }}
            >
              <Text
                style={[
                  textStyle(theme, 'body', 'semibold'),
                  { color: theme.color['text.primary'] },
                ]}
              >
                {t('settings.approvals.confirmFloorTitle')}
              </Text>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'] },
                ]}
              >
                {t('settings.approvals.confirmFloorBody')}
              </Text>
              <View style={{ gap: theme.space['1'] }}>
                {CONFIRM_FLOOR_KEYS.map((key) => (
                  <Text
                    key={key}
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.primary'] },
                    ]}
                  >
                    {`• ${t(key)}`}
                  </Text>
                ))}
              </View>
            </Card>

            <View style={{ paddingHorizontal: theme.space['1'], alignItems: 'flex-start' }}>
              <Button
                variant="link"
                onPress={() =>
                  router.push({ pathname: '/settings/audit', params: { range: 'today' } })
                }
              >
                <Text
                  style={[textStyle(theme, 'secondary', 'medium'), { color: theme.color.accent }]}
                >
                  {t('settings.approvals.seeTodayAudit')}
                </Text>
                <CaretRight size={16} color={theme.color.accent} />
              </Button>
            </View>

            <View style={{ gap: theme.space['3'] }}>
              <Text
                style={[
                  textStyle(theme, 'secondary', 'semibold'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {t('settings.grants.title')}
              </Text>
              {grants.length > 0 && (
                <Card style={styles.borderlessCard}>
                  {grants.map((grant, idx) => (
                    <View
                      key={grant.id}
                      style={[
                        styles.row,
                        {
                          padding: theme.space['4'],
                          gap: theme.space['3'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                        <Text
                          numberOfLines={2}
                          style={[
                            textStyle(theme, 'body', 'medium'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {grant.what}
                        </Text>
                        <Text
                          numberOfLines={2}
                          style={[
                            textStyle(theme, 'secondary', 'regular'),
                            { color: theme.color['text.secondary'] },
                          ]}
                        >
                          {grant.taskId
                            ? grant.taskTitle
                              ? t('settings.grants.task', { title: grant.taskTitle })
                              : t('settings.grants.taskGone')
                            : t('settings.grants.always')}
                        </Text>
                      </View>
                      <Button variant="ghost" disabled={saving} onPress={() => setRevoking(grant)}>
                        {t('settings.grants.revoke')}
                      </Button>
                    </View>
                  ))}
                </Card>
              )}
              <Text
                style={[
                  textStyle(theme, 'secondary', 'regular'),
                  { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                ]}
              >
                {grants.length === 0 ? t('settings.grants.empty') : t('settings.grants.footnote')}
              </Text>
            </View>

            {askRules.length > 0 && (
              <View style={{ gap: theme.space['3'] }}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'semibold'),
                    { color: theme.color['text.secondary'], paddingHorizontal: theme.space['1'] },
                  ]}
                >
                  {t('settings.askRules.title')}
                </Text>
                <Card style={styles.borderlessCard}>
                  {askRules.map((rule, idx) => (
                    <View
                      key={rule.id}
                      style={[
                        styles.row,
                        {
                          padding: theme.space['4'],
                          gap: theme.space['3'],
                          borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.color.line,
                        },
                      ]}
                    >
                      <View style={[styles.flex1, { gap: theme.space['1'] }]}>
                        <Text
                          numberOfLines={2}
                          style={[
                            textStyle(theme, 'body', 'medium'),
                            { color: theme.color['text.primary'] },
                          ]}
                        >
                          {rule.what}
                        </Text>
                        <Text
                          numberOfLines={2}
                          style={[
                            monoStyle(theme, 'caption'),
                            { color: theme.color['text.muted'] },
                          ]}
                        >
                          {rule.target ? `${rule.target} · ${rule.tool}` : rule.tool}
                        </Text>
                      </View>
                      <Button
                        variant="ghost"
                        disabled={saving}
                        onPress={settle.guard(() => void revokeAskRule(rule.id), { moves: true })}
                      >
                        {t('audit.action.revokeRule')}
                      </Button>
                    </View>
                  ))}
                </Card>
              </View>
            )}
          </>
        )}

        <Alert message={error} />
      </ScrollView>

      <BottomSheet
        open={Boolean(revoking)}
        onClose={() => setRevoking(undefined)}
        title={t('settings.grants.revokeConfirmTitle')}
      >
        {revoking && (
          <View style={{ gap: theme.space['3'] }}>
            <Text
              style={[
                textStyle(theme, 'secondary', 'regular'),
                { color: theme.color['text.secondary'] },
              ]}
            >
              {t('settings.grants.revokeConfirmBody', { what: revoking.what })}
            </Text>
            <View style={[styles.row, { gap: theme.space['2'] }]}>
              <Button
                variant="danger"
                disabled={saving}
                style={styles.flex1}
                onPress={() => {
                  if (!client) return;
                  setSaving(true);
                  void client.revokeGrant(revoking.id).then((res) => {
                    setSaving(false);
                    setRevoking(undefined);
                    if (!res.ok) setError(res.message ?? t('settings.failed'));
                  });
                }}
              >
                {t('settings.grants.revoke')}
              </Button>
              <Button variant="ghost" onPress={() => setRevoking(undefined)}>
                {t('common.cancel')}
              </Button>
            </View>
          </View>
        )}
      </BottomSheet>
    </>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  borderlessCard: {
    borderWidth: 0,
    overflow: 'hidden',
  },
});
