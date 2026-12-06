// Mobile pairing screen (PRODUCT 6): scan the QR code from desktop Settings → Devices or paste the
// pairing link, confirm device name, redeem with kind: 'app', and poll claim until allowed.
import {
  claimPairing,
  parsePairingUrl,
  redeemPairing,
  type ParsedPairingUrl,
} from '@quokka/client-core';
import { t } from '@quokka/strings';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Device from 'expo-device';
import { useLocalSearchParams } from 'expo-router';
import { LinkSimple, QrCode, XCircle } from 'phosphor-react-native';
import { useEffect, useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BrandLockup } from '../src/components/brand-mark.tsx';
import {
  Alert,
  Button,
  Card,
  EmptyState,
  KeyboardContainer,
  WorkingRing,
} from '../src/components/ui.tsx';
import { useQuokka } from '../src/state/quokka.tsx';
import { monoStyle, textStyle, useTheme } from '../src/theme/index.tsx';

const POLL_MS = 2000;

type Step =
  | { step: 'start' }
  | { step: 'scan' }
  | { step: 'paste' }
  | { step: 'name'; parsed: ParsedPairingUrl }
  | { step: 'waiting'; origin: string; claim: string }
  | { step: 'denied' | 'expired' };

function defaultDeviceName(): string {
  const raw =
    Device.modelName || Device.deviceName || (Platform.OS === 'android' ? 'Android' : 'iPhone');
  return raw.slice(0, 60);
}

export default function PairScreen() {
  const theme = useTheme();
  const { setSession, signedOutReason } = useQuokka();
  const params = useLocalSearchParams<{ url?: string }>();
  const [permission, requestPermission] = useCameraPermissions();

  const [state, setState] = useState<Step>(() => {
    const incoming =
      typeof params.url === 'string'
        ? parsePairingUrl(params.url, { allowHttp: __DEV__ })
        : undefined;
    return incoming ? { step: 'name', parsed: incoming } : { step: 'start' };
  });
  const [rawUrl, setRawUrl] = useState('');
  const [name, setName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  // Poll /api/pair/claim every 2s until the desktop user allows or denies.
  useEffect(() => {
    if (state.step !== 'waiting') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const base = `${state.origin}/api`;
    const ask = () => {
      void claimPairing(state.claim, { base }).then((result) => {
        if (stopped) return;
        if (!result.ok) {
          setError(result.status === 0 ? t('pair.offline') : result.message);
        } else if (result.value.status === 'allowed' && result.value.device && result.value.token) {
          void setSession({
            origin: state.origin,
            token: result.value.token,
            deviceId: result.value.device.id,
            deviceName: result.value.device.name,
          });
          return;
        } else if (result.value.status === 'denied' || result.value.status === 'expired') {
          setState({ step: result.value.status });
          return;
        } else {
          setError(undefined);
        }
        timer = setTimeout(ask, POLL_MS);
      });
    };
    ask();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [state, setSession]);

  const handleScanned = (data: string) => {
    const parsed = parsePairingUrl(data, { allowHttp: __DEV__ });
    if (!parsed) {
      setError(t('mobile.pair.badUrl'));
      return;
    }
    setError(undefined);
    setState({ step: 'name', parsed });
  };

  const submitName = async (parsed: ParsedPairingUrl) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    const result = await redeemPairing(parsed.secret, name.trim() || defaultDeviceName(), 'app', {
      base: `${parsed.origin}/api`,
    });
    setBusy(false);
    if (result.ok) {
      setState({ step: 'waiting', origin: parsed.origin, claim: result.value.claim });
    } else {
      setError(result.status === 0 ? t('pair.offline') : result.message);
    }
  };

  return (
    <SafeAreaView style={[styles.flex1, { backgroundColor: theme.color['surface.page'] }]}>
      <KeyboardContainer>
        <ScrollView
          contentContainerStyle={{
            paddingHorizontal: theme.space['4'],
            paddingVertical: theme.space['8'],
            gap: theme.space['6'],
          }}
          keyboardShouldPersistTaps="handled"
        >
          <BrandLockup />

          {signedOutReason && state.step === 'start' && (
            <Alert message={t('mobile.pair.signedOutNotice')} />
          )}

          {state.step === 'start' && (
            <View style={{ gap: theme.space['4'] }}>
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  style={[
                    textStyle(theme, 'title', 'semibold'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('pair.title')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('signedOut.deviceBody')}
                </Text>
              </View>
              <Button
                variant="primary"
                onPress={() => {
                  setError(undefined);
                  setState({ step: 'scan' });
                }}
              >
                <QrCode size={20} color={theme.color['accent.on']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['accent.on'] },
                  ]}
                >
                  {t('mobile.pair.scanButton')}
                </Text>
              </Button>
              <Button
                variant="secondary"
                onPress={() => {
                  setError(undefined);
                  setState({ step: 'paste' });
                }}
              >
                <LinkSimple size={20} color={theme.color['text.primary']} />
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('mobile.pair.pasteButton')}
                </Text>
              </Button>
            </View>
          )}

          {state.step === 'scan' && (
            <View style={{ gap: theme.space['4'] }}>
              {!permission?.granted ? (
                <Card style={{ padding: theme.space['4'], gap: theme.space['3'] }}>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('mobile.pair.cameraDenied')}
                  </Text>
                  <Button variant="primary" onPress={() => void requestPermission()}>
                    {t('mobile.pair.cameraGrant')}
                  </Button>
                </Card>
              ) : (
                <View style={{ gap: theme.space['3'] }}>
                  <View
                    style={[
                      styles.cameraFrame,
                      {
                        borderRadius: theme.radius.card,
                        borderColor: theme.color.line,
                        borderWidth: StyleSheet.hairlineWidth,
                        overflow: 'hidden',
                      },
                    ]}
                  >
                    <CameraView
                      style={StyleSheet.absoluteFill}
                      facing="back"
                      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                      onBarcodeScanned={(event) => handleScanned(event.data)}
                    />
                  </View>
                  <Text
                    style={[
                      textStyle(theme, 'secondary', 'regular'),
                      styles.centerText,
                      { color: theme.color['text.secondary'] },
                    ]}
                  >
                    {t('mobile.pair.scanHint')}
                  </Text>
                </View>
              )}
              <Alert message={error} />
              <View style={[styles.row, { gap: theme.space['2'] }]}>
                <Button
                  variant="secondary"
                  style={styles.flex1}
                  onPress={() => {
                    setError(undefined);
                    setState({ step: 'paste' });
                  }}
                >
                  {t('mobile.pair.pasteButton')}
                </Button>
                <Button
                  variant="ghost"
                  onPress={() => {
                    setError(undefined);
                    setState({ step: 'start' });
                  }}
                >
                  {t('common.cancel')}
                </Button>
              </View>
            </View>
          )}

          {state.step === 'paste' && (
            <View style={{ gap: theme.space['4'] }}>
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('mobile.pair.pasteLabel')}
                </Text>
                <TextInput
                  value={rawUrl}
                  onChangeText={setRawUrl}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder={t('mobile.pair.pastePlaceholder')}
                  placeholderTextColor={theme.color['text.muted']}
                  style={[
                    monoStyle(theme, 'secondary'),
                    {
                      minHeight: theme.size.touch,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.card'],
                      borderColor: theme.color.line,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: theme.radius.button,
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['2'],
                    },
                  ]}
                />
              </View>
              <Alert message={error} />
              <View style={[styles.row, { gap: theme.space['2'] }]}>
                <Button
                  variant="primary"
                  style={styles.flex1}
                  disabled={!rawUrl.trim()}
                  onPress={() => handleScanned(rawUrl)}
                >
                  {t('mobile.pair.pasteSubmit')}
                </Button>
                <Button
                  variant="ghost"
                  onPress={() => {
                    setError(undefined);
                    setState({ step: 'start' });
                  }}
                >
                  {t('common.cancel')}
                </Button>
              </View>
            </View>
          )}

          {state.step === 'name' && (
            <View style={{ gap: theme.space['4'] }}>
              <View style={{ gap: theme.space['2'] }}>
                <Text
                  style={[
                    textStyle(theme, 'title', 'semibold'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('pair.title')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('pair.body')}
                </Text>
                <Text style={[monoStyle(theme, 'caption'), { color: theme.color['text.muted'] }]}>
                  {state.parsed.origin}
                </Text>
              </View>
              <View style={{ gap: theme.space['1'] }}>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'medium'),
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('pair.name')}
                </Text>
                <TextInput
                  value={name}
                  editable={!busy}
                  onChangeText={setName}
                  maxLength={60}
                  placeholder={t('pair.namePlaceholder')}
                  placeholderTextColor={theme.color['text.muted']}
                  style={[
                    textStyle(theme, 'body', 'regular'),
                    {
                      minHeight: theme.size.touch,
                      color: theme.color['text.primary'],
                      backgroundColor: theme.color['surface.card'],
                      borderColor: theme.color.line,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: theme.radius.button,
                      paddingHorizontal: theme.space['3'],
                      paddingVertical: theme.space['2'],
                    },
                  ]}
                />
              </View>
              <Alert message={error} />
              <View style={[styles.row, { gap: theme.space['2'] }]}>
                <Button
                  variant="primary"
                  style={styles.flex1}
                  loading={busy}
                  loadingLabel={t('pair.joining')}
                  onPress={() => void submitName(state.parsed)}
                >
                  {t('pair.join')}
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onPress={() => {
                    setError(undefined);
                    setState({ step: 'start' });
                  }}
                >
                  {t('common.cancel')}
                </Button>
              </View>
            </View>
          )}

          {state.step === 'waiting' && (
            <Card>
              <View
                style={{
                  alignItems: 'center',
                  paddingHorizontal: theme.space['6'],
                  paddingVertical: theme.space['12'],
                  gap: theme.space['3'],
                }}
              >
                <WorkingRing size={24} borderWidth={2} color={theme.color.accent} />
                <Text
                  style={[
                    textStyle(theme, 'heading', 'semibold'),
                    styles.centerText,
                    { color: theme.color['text.primary'] },
                  ]}
                >
                  {t('pair.waitingTitle')}
                </Text>
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.centerText,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t('pair.waitingBody')}
                </Text>
                <Alert message={error} />
                <Button variant="ghost" onPress={() => setState({ step: 'start' })}>
                  {t('common.cancel')}
                </Button>
              </View>
            </Card>
          )}

          {(state.step === 'denied' || state.step === 'expired') && (
            <Card>
              <EmptyState
                icon={XCircle}
                title={t(state.step === 'denied' ? 'pair.deniedTitle' : 'pair.expiredTitle')}
              >
                <Text
                  style={[
                    textStyle(theme, 'secondary', 'regular'),
                    styles.centerText,
                    { color: theme.color['text.secondary'] },
                  ]}
                >
                  {t(state.step === 'denied' ? 'pair.deniedBody' : 'pair.again')}
                </Text>
                <Button
                  variant="primary"
                  onPress={() => {
                    setError(undefined);
                    setState({ step: 'start' });
                  }}
                >
                  {t('mobile.pair.retry')}
                </Button>
              </EmptyState>
            </Card>
          )}
        </ScrollView>
      </KeyboardContainer>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex1: {
    flex: 1,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  centerText: {
    textAlign: 'center',
  },
  cameraFrame: {
    height: 300,
    width: '100%',
  },
});
