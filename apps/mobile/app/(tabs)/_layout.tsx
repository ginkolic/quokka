// Primary mobile stack (PRODUCT 6, DESIGN 2): Conversation-first home (`/` with Living Quokka
// header + 1:1 Right-Push Left Desk), plus standalone Tasks, Needs you, Routines, and Settings
// screens. Connection status appears in stack headers ONLY when disconnected or signed out.
import { t } from '@quokka/strings';
import { Stack } from 'expo-router';
import { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { ConnectionState } from '../../src/components/ui.tsx';
import { useQuokka } from '../../src/state/quokka.tsx';
import { useTheme } from '../../src/theme/index.tsx';

function HeaderOfflineState() {
  const theme = useTheme();
  const { state, reconnect } = useQuokka();
  if (state.connection === 'live' || state.connection === 'connecting') return null;
  return (
    <View style={[styles.headerRight, { paddingRight: theme.space['2'] }]}>
      <ConnectionState connection={state.connection} onReconnect={reconnect} />
    </View>
  );
}

const renderHeaderRight = () => <HeaderOfflineState />;

export default function HomeStackLayout() {
  const theme = useTheme();
  const screenOptions = useMemo(
    () => ({
      headerStyle: { backgroundColor: theme.color['surface.page'] },
      headerTintColor: theme.color['text.primary'],
      headerShadowVisible: false,
      contentStyle: { backgroundColor: theme.color['surface.page'] },
      headerRight: renderHeaderRight,
    }),
    [theme.color],
  );

  return (
    <Stack screenOptions={screenOptions}>
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="chat" options={{ headerShown: false }} />
      <Stack.Screen name="needs-you" options={{ headerShown: false }} />
      <Stack.Screen
        name="tasks"
        options={{
          headerShown: true,
          title: t('nav.tasks'),
        }}
      />
      <Stack.Screen
        name="routines"
        options={{
          headerShown: true,
          title: t('settings.nav.routines'),
        }}
      />
      <Stack.Screen
        name="settings"
        options={{
          headerShown: true,
          title: t('nav.settings'),
        }}
      />
    </Stack>
  );
}

const styles = StyleSheet.create({
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});
