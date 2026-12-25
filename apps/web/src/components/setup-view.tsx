// What a new user sees first: what was found on this computer, what was chosen from it, and what is
// still missing. Conversation, the default place, shows it until it is dismissed or there is
// something to talk about; Needs you shows the same view while it has nothing else (DESIGN 2, 13).
import {
  BRIEF_CONFIRM_ID,
  setPlugin,
  updateRoutine,
  type NeedsYouState,
} from '@quokka/client-core';
import { t } from '@quokka/strings';
import { Check, LockSimple } from '@phosphor-icons/react';
import { useState } from 'react';
import { onLinkClick, PATHS, settingsPath, type PagePlace } from '../lib/router.ts';
import { BrandMark } from './brand-mark.tsx';
import { Alert, Button, buttonClass, cardClass } from './ui.tsx';

export const TODAY_SETUP_DONE_KEY = 'quokka:today-setup-done';

export type TodayMode = 'loading' | 'signed-out' | 'setup' | 'first-day' | 'quiet' | 'active';

export function readLocalFlag(key: string): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeLocalFlag(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable in private browsing or restricted contexts.
  }
}

export function resolveTodayMode(state: NeedsYouState, setupDismissed: boolean): TodayMode {
  if (state.connection === 'signedOut') return 'signed-out';
  if (state.items === undefined) return 'loading';

  const hasItems = state.items.length > 0;
  const hasTasks = state.tasks.length > 0;
  const userMessages = (state.assistant?.messages ?? []).filter(
    (m) => !m.routineId && (m.role === 'user' || m.role === 'assistant'),
  );
  const hasChat = userMessages.length > 0;
  const hasRoutineRuns = (state.routines ?? []).some((r) => Boolean(r.lastRunAt));
  const unconfirmedBrief = (state.routines ?? []).some((r) => r.kind === 'brief' && !r.confirmed);
  const onlyBriefConfirm =
    hasItems && state.items.length === 1 && state.items[0]?.id === BRIEF_CONFIRM_ID;

  if (
    !setupDismissed &&
    state.settings !== undefined &&
    unconfirmedBrief &&
    !hasTasks &&
    !hasChat &&
    !hasRoutineRuns &&
    (!hasItems || onlyBriefConfirm)
  ) {
    return 'setup';
  }

  if (!hasItems && !hasTasks && !hasChat && !hasRoutineRuns) {
    return 'first-day';
  }

  if (!hasItems) return 'quiet';
  return 'active';
}

export function formatWorkerNames(state: NeedsYouState): string | undefined {
  const available = (state.settings?.workers.runtimes ?? [])
    .filter((w) => !w.unavailable)
    .map((w) => w.name);
  if (available.length === 0) return undefined;
  return available.join(' / ');
}

/** First-run setup: detected CLIs, GitHub toggle, brief time confirm, start CTA. */
export function SetupView({
  state,
  from,
  onStart,
}: {
  state: NeedsYouState;
  from: PagePlace;
  onStart: () => void;
}) {
  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const hasModel = Boolean(state.assistant?.runtime);
  const workers = formatWorkerNames(state);
  const githubPlugin = state.settings?.plugins.find((p) => p.id === 'github');
  const brief = state.routines?.find((r) => r.kind === 'brief');
  const mode = state.settings?.approvals.mode ?? 'auto';
  const modeDesc =
    mode === 'auto'
      ? t('today.setupApprovalAuto')
      : mode === 'full'
        ? t('today.setupApprovalFull')
        : t('today.setupApprovalAsk');

  const enableGithub = async () => {
    setBusy('github');
    setError(undefined);
    const res = await setPlugin('github', true);
    setBusy(undefined);
    if (!res.ok) setError(res.message ?? t('needsYou.itemFailed'));
  };

  const confirmBrief = async () => {
    if (!brief) return;
    setBusy('brief');
    setError(undefined);
    const res = await updateRoutine(brief.id, { confirmed: true });
    setBusy(undefined);
    if (!res.ok) setError(res.message ?? t('routines.failed'));
  };

  const checkBadge = (done: boolean) =>
    done ? (
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
        <Check aria-hidden size={16} />
      </span>
    ) : (
      <span aria-hidden className="size-7 shrink-0 rounded-full border-2 border-line" />
    );

  return (
    <div className="mx-auto flex w-full max-w-160 flex-col gap-8 py-8">
      <header className="flex items-center gap-5">
        <BrandMark size={72} />
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-display font-semibold text-text-primary">{t('today.setupTitle')}</h1>
          <p className="text-body text-text-secondary">
            {t(hasModel || Boolean(workers) ? 'today.setupSubtitle' : 'today.setupSubtitleEmpty')}
          </p>
        </div>
      </header>

      <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
          {checkBadge(hasModel)}
          <div className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.setupModelTitle')}</span>
            <span className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {hasModel
                ? t('today.setupModelFound', { runtime: state.assistant!.runtime! })
                : t('today.setupModelMissing')}
            </span>
          </div>
          <a
            href={settingsPath('assistant')}
            onClick={onLinkClick(settingsPath('assistant'), from)}
            className={buttonClass('ghost', 'px-3')}
          >
            {hasModel ? t('today.setupModelChange') : t('today.setupModelSet')}
          </a>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
          {checkBadge(Boolean(workers))}
          <div className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.setupWorkersTitle')}</span>
            <span className="text-secondary [overflow-wrap:anywhere] text-text-secondary">
              {workers ? t('today.setupWorkersFound', { workers }) : t('today.setupWorkersNone')}
            </span>
          </div>
          <a
            href={settingsPath('workers')}
            onClick={onLinkClick(settingsPath('workers'), from)}
            className={buttonClass('ghost', 'px-3')}
          >
            {t('today.setupWorkersView')}
          </a>
        </div>

        {githubPlugin && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
            {checkBadge(githubPlugin.on)}
            <div className="flex min-w-0 basis-52 flex-1 flex-col">
              <span className="font-semibold text-text-primary">{t('today.setupGithubTitle')}</span>
              <span className="text-secondary text-text-secondary">
                {t('today.setupGithubReady')}
              </span>
            </div>
            {githubPlugin.on ? (
              <span className="px-3 text-secondary text-text-muted">
                {t('today.setupGithubOn')}
              </span>
            ) : (
              <Button
                variant="secondary"
                loading={busy === 'github'}
                loadingLabel={t('common.enabling')}
                onClick={() => void enableGithub()}
              >
                {t('today.setupGithubOpen')}
              </Button>
            )}
          </div>
        )}

        {brief && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
            {checkBadge(brief.confirmed)}
            <div className="flex min-w-0 basis-52 flex-1 flex-col">
              <span className="font-semibold text-text-primary">{t('today.setupBriefTitle')}</span>
              <span className="text-secondary text-text-secondary">
                {t('today.setupBriefBody', { when: brief.when })}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {!brief.confirmed && (
                <Button
                  variant="secondary"
                  loading={busy === 'brief'}
                  loadingLabel={t('common.saving')}
                  onClick={() => void confirmBrief()}
                >
                  {t('today.setupBriefKeep')}
                </Button>
              )}
              <a
                href={PATHS.routines}
                onClick={onLinkClick(PATHS.routines, from)}
                className={buttonClass('ghost', 'px-3')}
              >
                {t('today.setupBriefChange')}
              </a>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 pr-4 pl-5">
          {checkBadge(true)}
          <div className="flex min-w-0 basis-52 flex-1 flex-col">
            <span className="font-semibold text-text-primary">{t('today.setupApprovalTitle')}</span>
            <span className="text-secondary text-text-secondary">{modeDesc}</span>
          </div>
          <a
            href={settingsPath('approvals')}
            onClick={onLinkClick(settingsPath('approvals'), from)}
            className={buttonClass('ghost', 'px-3')}
          >
            {t('today.setupApprovalChange')}
          </a>
        </div>
      </div>

      <Alert message={error} />

      <p className="flex items-start gap-2 text-secondary text-text-secondary">
        <LockSimple aria-hidden size={16} className="mt-1 shrink-0" />
        <span>{t('today.setupFloorNote')}</span>
      </p>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={onStart} className="min-h-12 min-w-40 px-6">
          {t('today.setupStart')}
        </Button>
        <span className="text-secondary text-text-secondary">{t('today.setupFooterNote')}</span>
      </div>
    </div>
  );
}
