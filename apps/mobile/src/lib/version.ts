// Formats the mobile app version and optional OTA/build commit for Settings → App.
export interface MobileVersionInput {
  runtimeVersion?: string | null | undefined;
  appVersion?: string | null | undefined;
  envVersion?: string | null | undefined;
  commit?: string | null | undefined;
  updateId?: string | null | undefined;
  isEmbeddedLaunch?: boolean | undefined;
}

/** Normalize a semantic version with a single leading `v` (e.g. `v0.1.0`). */
function normalizeVersion(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return `v${trimmed.replace(/^v/i, '')}`;
}

/** Short 7-char lowercase hex prefix from a commit SHA or Expo update UUID. */
function shortHex(raw: string | null | undefined): string | undefined {
  const cleaned = raw?.trim().replaceAll('-', '');
  if (!cleaned || !/^[0-9a-f]{7,}$/i.test(cleaned)) return undefined;
  return cleaned.slice(0, 7).toLowerCase();
}

/**
 * Format the version shown on Settings → App (e.g. `v0.1.0 · db8a17e`).
 * Prefers the embedded git commit SHA; when an OTA bundle has no commit metadata,
 * falls back to the short Expo update ID so updates remain distinguishable.
 */
export function formatMobileVersion(input: MobileVersionInput): string {
  const version =
    normalizeVersion(input.runtimeVersion) ??
    normalizeVersion(input.appVersion) ??
    normalizeVersion(input.envVersion) ??
    'v0.1.0';
  const commit = shortHex(input.commit);
  if (commit) return `${version} · ${commit}`;
  if (input.isEmbeddedLaunch === false) {
    const updateTag = shortHex(input.updateId);
    if (updateTag) return `${version} · ${updateTag}`;
  }
  return version;
}
