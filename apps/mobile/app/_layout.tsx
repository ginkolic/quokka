// Root layout: SafeArea + QuokkaProvider + MobileNavProvider + global overlays (EventPillHost,
// QuickSwitchSheet) + AuthGate redirecting unpaired devices to /pair.
import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { EventPillHost } from '../src/components/event-pill.tsx';
import { QuickSwitchSheet } from '../src/components/thumb-nav.tsx';
import { AppearanceProvider } from '../src/state/appearance.tsx';
import { MobileNavProvider } from '../src/state/mobile-nav.tsx';
import { QuokkaProvider, useQuokka } from '../src/state/quokka.tsx';
import { useTheme } from '../src/theme/index.tsx';

function RootNavigator() {
  const theme = useTheme();
  const router = useRouter();
  const segments = useSegments();
  const { ready, session } = useQuokka();

  useEffect(() => {
    if (!ready) return;
    const onPair = segments[0] === 'pair';
    if (!session && !onPair) {
      router.replace('/pair');
    } else if (session && onPair) {
      router.replace('/');
    }
  }, [ready, session, segments, router]);

  return (
    <>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: theme.color['surface.page'] },
        }}
      >
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="assistant" />
        <Stack.Screen name="pair" />
        <Stack.Screen name="tasks/[id]" />
        <Stack.Screen name="settings/assistant" />
        <Stack.Screen name="settings/workers" />
        <Stack.Screen name="settings/projects" />
        <Stack.Screen name="settings/plugins" />
        <Stack.Screen name="settings/skills" />
        <Stack.Screen name="settings/memory" />
        <Stack.Screen name="settings/approvals" />
        <Stack.Screen name="settings/audit" />
        <Stack.Screen name="settings/usage" />
        <Stack.Screen name="settings/devices" />
        <Stack.Screen name="settings/appearance" />
        <Stack.Screen name="settings/cleanup" />
      </Stack>
      {session && (
        <>
          <EventPillHost />
          <QuickSwitchSheet />
        </>
      )}
    </>
  );
}

function RootShell() {
  const theme = useTheme();
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: theme.color['surface.page'] }}>
      <SafeAreaProvider>
        <QuokkaProvider>
          <MobileNavProvider>
            <StatusBar style={theme.mode === 'dark' ? 'light' : 'dark'} />
            <RootNavigator />
          </MobileNavProvider>
        </QuokkaProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

export default function RootLayout() {
  return (
    <AppearanceProvider>
      <RootShell />
    </AppearanceProvider>
  );
}
