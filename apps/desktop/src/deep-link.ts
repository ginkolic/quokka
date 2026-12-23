// Parses `quokka://` deep links into in-app web paths, matching apps/mobile's scheme contract:
//   quokka://needs-you                         -> /needs-you
//   quokka://needs-you?approval=<id>           -> /needs-you?approval=<id>
//   quokka://approval/<id>                     -> /needs-you?approval=<id>
//   quokka://tasks/<id>                        -> /tasks/<id>
//   quokka://routines/<id>/runs/<runId>        -> /routines/<id>/runs/<runId>
//   quokka://settings/<section>[?tab=...]      -> /settings/<section>[?tab=...]
//   quokka://assistant | tasks | routines | settings -> /<place>

const TOP_PLACES = new Set([
  'today',
  'chat',
  'assistant',
  'needs-you',
  'tasks',
  'routines',
  'settings',
]);
const SAFE_ID = /^[\w-]{1,64}$/;
const SETTINGS_SECTIONS = new Set([
  'assistant',
  'workers',
  'projects',
  'approvals',
  'routines',
  'plugins',
  'skills',
  'memory',
  'general',
  'devices',
  'records',
  'appearance',
  'cleanup',
  'desktop',
  'audit',
  'usage',
]);
const SAFE_SETTINGS_QUERY_KEYS = new Set(['tab', 'range', 'auth']);

/** Parse a `quokka://` deep-link URL into an internal SPA path, or undefined if invalid. */
export function parseDeepLink(rawUrl: string): string | undefined {
  if (rawUrl.includes('..')) return undefined;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'quokka:') return undefined;

  const host = url.hostname.toLowerCase();
  const segments = url.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (host === 'approval') {
    if (segments.length !== 1) return undefined;
    const id = segments[0];
    if (!id || !SAFE_ID.test(id)) return undefined;
    return `/needs-you?approval=${encodeURIComponent(id)}`;
  }

  if (host === 'today') {
    if (segments.length !== 0) return undefined;
    const approval = url.searchParams.get('approval');
    if (approval && SAFE_ID.test(approval)) {
      return `/today?approval=${encodeURIComponent(approval)}`;
    }
    return '/today';
  }

  if (host === 'needs-you') {
    if (segments.length !== 0) return undefined;
    const approval = url.searchParams.get('approval');
    if (approval && SAFE_ID.test(approval)) {
      return `/needs-you?approval=${encodeURIComponent(approval)}`;
    }
    return '/needs-you';
  }

  if (host === 'tasks') {
    if (segments.length > 1) return undefined;
    const id = segments[0];
    if (!id) return '/tasks';
    if (!SAFE_ID.test(id)) return undefined;
    return `/tasks/${encodeURIComponent(id)}`;
  }

  if (host === 'routines') {
    if (segments.length === 0) return '/routines';
    if (segments.length === 3 && segments[1] === 'runs') {
      const routineId = segments[0];
      const runId = segments[2];
      if (!routineId || !runId || !SAFE_ID.test(routineId) || !SAFE_ID.test(runId)) {
        return undefined;
      }
      return `/routines/${encodeURIComponent(routineId)}/runs/${encodeURIComponent(runId)}`;
    }
    return undefined;
  }

  if (host === 'settings') {
    if (segments.length > 1) return undefined;
    const section = segments[0]?.toLowerCase();
    if (section && !SETTINGS_SECTIONS.has(section)) return undefined;
    const params = new URLSearchParams();
    for (const [key, value] of url.searchParams.entries()) {
      if (SAFE_SETTINGS_QUERY_KEYS.has(key) && SAFE_ID.test(value)) {
        params.set(key, value);
      }
    }
    const qs = params.toString();
    const base = section ? `/settings/${section}` : '/settings';
    return qs ? `${base}?${qs}` : base;
  }

  if (TOP_PLACES.has(host) && segments.length === 0) {
    return `/${host}`;
  }

  return undefined;
}

/** Extract the first valid `quokka://` deep link from process argv (Windows/Linux). */
export function findDeepLinkArg(argv: readonly string[]): string | undefined {
  for (const arg of argv) {
    if (arg.toLowerCase().startsWith('quokka://')) {
      const path = parseDeepLink(arg);
      if (path) return path;
    }
  }
  return undefined;
}
