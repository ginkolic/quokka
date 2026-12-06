import type { ExpoConfig } from 'expo/config';

const RUNTIME_VERSION = '0.1.0';

const config: ExpoConfig = {
  name: 'Quokka',
  slug: 'quokka',
  version: RUNTIME_VERSION,
  runtimeVersion: RUNTIME_VERSION,
  scheme: 'quokka',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  // Quiet Ink dark-tile squinting-smile Quokka badge (DESIGN 9; brand.ink #1C1C1A).
  icon: './assets/icon.png',
  updates: {
    enabled: true,
    // Overridden at runtime to the user's paired Quokka daemon (/api/mobile-updates/manifest).
    url: 'https://localhost/api/mobile-updates/manifest',
    checkAutomatically: 'NEVER',
    fallbackToCacheTimeout: 0,
    disableAntiBrickingMeasures: true,
  },
  android: {
    package: 'dev.quokka.app',
    softwareKeyboardLayoutMode: 'resize',
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      monochromeImage: './assets/monochrome-icon.png',
      backgroundColor: '#1C1C1A',
    },
  },
  ios: {
    bundleIdentifier: 'dev.quokka.app',
    supportsTablet: true,
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-font',
    'expo-camera',
    'expo-image-picker',
    'expo-updates',
  ],
  experiments: {
    typedRoutes: true,
  },
};

export default config;
