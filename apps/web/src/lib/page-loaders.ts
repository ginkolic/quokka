// Lazy page loaders and hover/idle route preloading (DESIGN 2, first-load budget).
// Centralizing lazy wrappers here keeps Settings independent from Routines, puts ReportPage in
// its own chunk, and lets navigation links warm the target chunk before click lands.
import { preloadMarkdown } from '../components/rich-text.tsx';
import { lazyPage } from './lazy-page.tsx';

export const TodayPage = lazyPage(() => import('../pages/today.tsx').then((m) => m.TodayPage));
export const RoutinesPage = lazyPage(() =>
  import('../pages/routines.tsx').then((m) => m.RoutinesPage),
);
export const SettingsPage = lazyPage(
  () => import('../pages/settings.tsx').then((m) => m.SettingsPage),
  { fallbackClassName: 'p-6 tablet:p-8' },
);
export const TaskPage = lazyPage(() => import('../pages/task.tsx').then((m) => m.TaskPage), {
  fallbackClassName: 'mx-auto w-full max-w-(--qk-reading-width) px-4 py-6 tablet:px-8',
});
export const ReportPage = lazyPage(() => import('../pages/report.tsx').then((m) => m.ReportPage));
export const ReportPanel = lazyPage(
  () => import('../pages/report.tsx').then((m) => m.ReportPanel),
  { fallbackClassName: 'px-4 py-6' },
);

/** Warm the Markdown chunk and every non-initial page during idle time. */
export function preloadAllPages(): void {
  preloadMarkdown();
  TodayPage.preload();
  TaskPage.preload();
  SettingsPage.preload();
  RoutinesPage.preload();
  ReportPage.preload();
}

/** Warm the chunk(s) required for an internal route path on pointer/focus intent. */
export function preloadRoute(path: string): void {
  if (path === '/today' || path.startsWith('/today?') || path === '/needs-you') {
    TodayPage.preload();
    return;
  }
  if (path.startsWith('/tasks/')) {
    preloadMarkdown();
    TaskPage.preload();
    return;
  }
  if (path.startsWith('/routines/')) {
    preloadMarkdown();
    ReportPage.preload();
    return;
  }
  if (path === '/settings/routines' || path === '/routines') {
    SettingsPage.preload();
    RoutinesPage.preload();
    return;
  }
  if (path.startsWith('/settings')) {
    SettingsPage.preload();
  }
}
