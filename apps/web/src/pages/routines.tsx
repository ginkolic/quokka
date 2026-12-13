// Routines (Today redesign §5.7, Routines.dc.html, PhonePage.dc.html routines):
// headline-first list separated by hairlines, unread "新一期" badge cleared on open, inline
// settings panel with clean interval labels (e.g. "每 8 小时"), failed runs with "立即运行",
// Reminders & Paused ("恢复") sections, and a sticky bottom composer to ask the assistant.
import {
  canAskAssistant,
  deleteRoutine,
  finishedRoutineLabel,
  isFinishedRoutine,
  latestRoutineRunMs,
  runRoutine,
  sendMessage,
  updateRoutine,
  type NeedsYouState,
} from '@quokka/client-core';
import type { Routine } from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  ArrowUp,
  CaretLeft,
  CaretRight,
  Check,
  Clock,
  Repeat,
  SlidersHorizontal,
  XCircle,
} from '@phosphor-icons/react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { EmptyState, LinkButton, SignedOut, SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  BackLink,
  Button,
  CheckboxField,
  ConfirmDialog,
  LiveElapsed,
  OfflineBanner,
  Switch,
  TimePicker24,
  WorkingRing,
} from '../components/ui.tsx';
import {
  navigate,
  navigateTo,
  onLinkClick,
  openedFrom,
  PATHS,
  PLACE_LABEL_KEYS,
  routineReportPath,
  type PagePlace,
} from '../lib/router.ts';
import { desktopBridge, isLocalDesktopDaemon } from '../lib/desktop.ts';
import { markRoutinesSeen } from '../lib/since-left-seen.ts';
import { dayAndTime } from '../lib/time.ts';
import { useNow } from '../lib/use-now.ts';
import {
  formatRoutineSchedule,
  isQuietRoutineResult,
  isRoutineUnread,
  markRoutineRead,
  reportDetailPreview,
  splitReportResult,
  useRoutineReadMap,
} from './report.tsx';

const PHONE_MEDIA_QUERY = '(max-width: 639px)';

function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(PHONE_MEDIA_QUERY).matches : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(PHONE_MEDIA_QUERY);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return phone;
}

type Result = { ok: true } | { ok: false; status: number; message?: string };

const problem = (result: Result) =>
  result.ok
    ? undefined
    : result.status === 0
      ? t('needsYou.actOffline')
      : (result.message ?? t('routines.failed'));

/** Build the header summary line: "下一次是 09:00 的每日简报。". */
export function nextRoutineSummary(
  routines: readonly Routine[],
  now: number,
  phone = false,
): string | undefined {
  let soonest: { routine: Routine; at: number } | undefined;
  for (const routine of routines) {
    if (!routine.enabled || !routine.nextRunAt) continue;
    const at = Date.parse(routine.nextRunAt);
    if (Number.isNaN(at)) continue;
    if (!soonest || at < soonest.at) {
      soonest = { routine, at };
    }
  }
  if (!soonest) return undefined;
  const when = dayAndTime(soonest.routine.nextRunAt!, now);
  return t('routines.p5.nextSummary', {
    when,
    title: soonest.routine.title,
  });
}

/** Order active non-reminder routines: desktop puts failed below quiet (Routines), phone puts failed right after unread (PhoneRoutines). */
export function sortActiveRoutines(
  routines: readonly Routine[],
  readMap: Readonly<Record<string, string>>,
  phone = false,
): Routine[] {
  const rank = (r: Routine): number => {
    if (isRoutineUnread(r, readMap)) return 0;
    if (phone) {
      if (r.lastStatus === 'failed' || r.lastStatus === 'missed') return 1;
      if (r.lastStatus === 'done' && r.lastResult?.trim() && isQuietRoutineResult(r.lastResult)) {
        return 2;
      }
      if (r.lastStatus === 'done' && r.lastResult?.trim()) return 3;
      return 4;
    }
    if (r.lastStatus === 'done' && r.lastResult?.trim() && !isQuietRoutineResult(r.lastResult)) {
      return 1;
    }
    if (r.lastStatus === 'done' && r.lastResult?.trim()) return 2;
    if (r.lastStatus === 'failed' || r.lastStatus === 'missed') return 3;
    return 4;
  };
  return [...routines].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return (b.lastRunAt ?? b.createdAt).localeCompare(a.lastRunAt ?? a.createdAt);
  });
}

/**
 * Routines only run while Quokka does. Shown when something is set to run and Quokka does not start
 * by itself on this computer; turning it on here keeps the row until the page is left.
 */
function AutostartRow() {
  const desktop = desktopBridge();
  const [on, setOn] = useState<boolean | undefined>();
  const [offered, setOffered] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const titleId = useId();

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void desktop
      .getInfo()
      .then((info) => {
        if (!active || !isLocalDesktopDaemon(info)) return;
        setOn(info.autoStart);
        setOffered(!info.autoStart);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [desktop]);

  if (!desktop || !offered || on === undefined) return null;
  return (
    <div className="flex flex-col gap-1 rounded-card border border-line bg-surface-card px-4 py-3">
      <div className="flex min-h-11 items-center gap-3">
        <span id={titleId} className="flex min-w-0 flex-1 flex-col">
          <span className="text-body text-text-primary">{t('routines.autostart')}</span>
          <span className="text-secondary text-text-secondary">{t('routines.autostartBody')}</span>
        </span>
        <Switch
          checked={on}
          disabled={saving}
          aria-labelledby={titleId}
          onCheckedChange={(checked) => {
            setSaving(true);
            setFailed(false);
            void desktop
              .setAutoStart(checked)
              .then(setOn)
              .catch(() => setFailed(true))
              .finally(() => setSaving(false));
          }}
        />
      </div>
      {failed && (
        <p role="alert" className="text-secondary text-status-failed">
          {t('settings.failed')}
        </p>
      )}
    </div>
  );
}

/** The brief's time: 24-hour HH:MM and weekdays only. */
function BriefTimeForm({
  routine,
  onError,
  onDone,
  confirmMode = false,
}: {
  routine: Routine;
  onError: (message: string | undefined) => void;
  onDone?: () => void;
  confirmMode?: boolean;
}) {
  const daily = routine.schedule.type === 'daily' ? routine.schedule : undefined;
  const initialTime = daily?.time ?? '09:00';
  const initialWeekdays = daily?.weekdays ?? true;
  const [time, setTime] = useState(initialTime);
  const [weekdays, setWeekdays] = useState(initialWeekdays);
  const [saving, setSaving] = useState(false);
  const weekdaysId = useId();
  const dirty = time !== initialTime || weekdays !== initialWeekdays;
  // Chosen days of the week are set in conversation; changing only the time keeps them.
  const keptDays = daily?.days && !weekdays ? { days: daily.days } : {};

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setSaving(true);
        const body =
          confirmMode && !dirty
            ? { confirmed: true }
            : {
                schedule: { type: 'daily' as const, time, weekdays, ...keptDays },
                ...(confirmMode ? { confirmed: true } : {}),
              };
        void updateRoutine(routine.id, body).then((result) => {
          setSaving(false);
          onError(problem(result));
          if (result.ok) onDone?.();
        });
      }}
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center gap-4">
        <TimePicker24 value={time} onChange={setTime} disabled={saving} />
        <CheckboxField
          id={weekdaysId}
          checked={weekdays}
          onCheckedChange={setWeekdays}
          disabled={saving}
        >
          <span className="text-secondary">{t('routines.weekdaysOnly')}</span>
        </CheckboxField>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          variant={confirmMode ? 'primary' : 'secondary'}
          loading={saving}
          loadingLabel={t('common.saving')}
        >
          {confirmMode
            ? dirty
              ? t('routines.saveNewTime')
              : t('routines.keepTime')
            : t('routines.save')}
        </Button>
        {!confirmMode && onDone && (
          <Button variant="ghost" disabled={saving} onClick={onDone}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
    </form>
  );
}

function ActiveRoutineBlock({
  routine,
  now,
  offline,
  unread,
  open,
  onToggleOpen,
}: {
  routine: Routine;
  now: number;
  offline: boolean;
  unread: boolean;
  open: boolean;
  onToggleOpen: () => void;
}) {
  const [error, setError] = useState<string | undefined>();
  const [editingTime, setEditingTime] = useState(false);
  const [running, setRunning] = useState(false);
  const [runStarted, setRunStarted] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [quietBusy, setQuietBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const runTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (runTimer.current) clearTimeout(runTimer.current);
    };
  }, []);

  const isRunning = Boolean(routine.running) || running;
  const failed = routine.lastStatus === 'failed';
  const missed = routine.lastStatus === 'missed';
  const scheduleLabel = formatRoutineSchedule(routine);
  const whenLabel = routine.lastRunAt ? dayAndTime(routine.lastRunAt, now) : scheduleLabel;
  const { headline, detail } = splitReportResult(routine.lastResult);
  const detailPreview = reportDetailPreview(detail);
  const quiet = !failed && !missed && isQuietRoutineResult(routine.lastResult);
  const hasReport = Boolean(routine.lastRunAt && routine.lastResult?.trim() && !failed && !missed);
  const hasDetail = Boolean(detailPreview);
  const reportHref = routineReportPath(
    routine.id,
    routine.lastRunId ?? routine.lastRunAt ?? 'latest',
  );
  const instructionText =
    routine.text?.trim() || (routine.kind === 'brief' ? t('routines.p5.briefAutoInstruction') : '');

  const handleRunNow = () => {
    if (running || offline) return;
    setRunning(true);
    setError(undefined);
    void runRoutine(routine.id).then((result) => {
      setRunning(false);
      const err = problem(result);
      setError(err);
      if (result.ok) {
        setRunStarted(true);
        if (runTimer.current) clearTimeout(runTimer.current);
        runTimer.current = setTimeout(() => setRunStarted(false), 2500);
      }
    });
  };

  const handlePause = () => {
    if (pausing || offline) return;
    setPausing(true);
    setError(undefined);
    void updateRoutine(routine.id, { enabled: false }).then((result) => {
      setPausing(false);
      setError(problem(result));
    });
  };

  const phoneMeta = t('routines.p5.phoneMeta', { title: routine.title, when: whenLabel });

  const missedText = (() => {
    const reason = headline || t('routines.p5.missedFallback');
    const keyword = t('routines.p5.missedPrefix', { reason: '' }).slice(0, 2);
    return keyword && reason.includes(keyword) ? reason : t('routines.p5.missedPrefix', { reason });
  })();

  const phoneSettingsBtn = (
    <button
      type="button"
      onClick={onToggleOpen}
      aria-expanded={open}
      aria-label={t('routines.p5.settingsLabel', { title: routine.title })}
      title={t('routines.p5.settingsLabel', { title: routine.title })}
      className={
        'flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary ' +
        (open ? 'bg-surface-sunken text-text-primary' : 'bg-transparent')
      }
    >
      <SlidersHorizontal aria-hidden size={20} />
    </button>
  );

  return (
    <article
      aria-label={routine.title}
      className="flex flex-col tablet:gap-1 tablet:border-b tablet:border-line tablet:pt-3 tablet:pb-4"
    >
      {/* Phone card row layout (PhonePage.dc.html routines) */}
      <div className="tablet:hidden">
        {failed ? (
          <div className="flex min-h-18 items-center gap-2 py-3 pr-2 pl-5">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-secondary text-text-secondary tabular-nums">
                {phoneMeta}
              </span>
              <span className="inline-flex items-start gap-2 text-body text-status-failed">
                <XCircle aria-hidden size={16} className="mt-1 shrink-0" />
                <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
                  {t('routines.p5.failedPrefix', {
                    reason: headline || t('routine.check.failed'),
                  })}
                </span>
              </span>
            </span>
            {!offline && (
              <Button
                variant="secondary"
                loading={isRunning}
                loadingLabel={t('routines.running')}
                onClick={handleRunNow}
                className="shrink-0 rounded-full"
              >
                {t('routines.runNow')}
              </Button>
            )}
            {phoneSettingsBtn}
          </div>
        ) : missed ? (
          <div className="flex min-h-18 items-center gap-2 py-3 pr-2 pl-5">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-secondary text-text-secondary tabular-nums">
                {phoneMeta}
              </span>
              <span className="inline-flex min-w-0 items-start gap-2 text-body text-text-secondary">
                <Clock aria-hidden size={16} className="mt-1 shrink-0 text-text-muted" />
                <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{missedText}</span>
              </span>
            </span>
            {!offline && (
              <Button
                variant="secondary"
                loading={isRunning}
                loadingLabel={t('routines.running')}
                onClick={handleRunNow}
                className="shrink-0 rounded-full"
              >
                {t('routines.runNow')}
              </Button>
            )}
            {phoneSettingsBtn}
          </div>
        ) : hasReport ? (
          <div className="flex min-h-18 items-center gap-1 pr-2">
            <a
              href={reportHref}
              onClick={(event) => {
                if (routine.lastRunAt) markRoutineRead(routine.id, routine.lastRunAt);
                onLinkClick(reportHref, 'routines')(event);
              }}
              className="flex min-h-18 min-w-0 flex-1 items-center gap-2 py-3 pr-2 pl-5 text-text-primary transition-colors hover:bg-surface-sunken"
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-secondary text-text-secondary tabular-nums">
                  {phoneMeta}
                </span>
                <span
                  className={
                    'line-clamp-2 text-body [overflow-wrap:anywhere] text-text-primary ' +
                    (unread || hasDetail ? 'font-semibold' : 'font-normal')
                  }
                >
                  {headline}
                </span>
                {unread && (
                  <span className="text-secondary font-medium text-accent">
                    {t('routines.p5.newIssue')}
                  </span>
                )}
                {routine.running ? (
                  <span className="inline-flex items-center gap-1.5 text-caption text-accent">
                    <WorkingRing size="xs" tone="accent" />
                    <span>{t('routines.running')}</span>
                    <LiveElapsed since={routine.runningSince} prefix="· " />
                  </span>
                ) : (
                  runStarted && (
                    <span className="inline-flex items-center gap-1 text-caption text-status-done">
                      <Check aria-hidden size={16} />
                      {t('routines.runStarted')}
                    </span>
                  )
                )}
              </span>
              {hasDetail && (
                <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
              )}
            </a>
            {phoneSettingsBtn}
          </div>
        ) : (
          <button
            type="button"
            onClick={onToggleOpen}
            aria-expanded={open}
            className="flex min-h-18 w-full items-center gap-2 py-3 pr-3 pl-5 text-left transition-colors hover:bg-surface-sunken"
          >
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-secondary text-text-secondary tabular-nums">
                {phoneMeta}
              </span>
              <span className="text-body text-text-muted">{t('routines.p5.noRunsYet')}</span>
            </span>
          </button>
        )}
      </div>

      {/* Desktop hairline row layout (Routines.dc.html) */}
      <div className="hidden flex-col gap-1 tablet:flex">
        {/* Meta header row: name, schedule, last run time, unread badge, and grey settings icon */}
        <div className="flex items-center gap-3">
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-secondary">
            <span className="font-semibold [overflow-wrap:anywhere] text-text-primary">
              {routine.title}
            </span>
            <span className="text-text-muted tabular-nums">
              {routine.lastRunAt ? `${scheduleLabel} · ${whenLabel}` : scheduleLabel}
            </span>
            {unread && <span className="text-text-secondary">{t('routines.p5.newIssue')}</span>}
            {routine.running ? (
              <span className="inline-flex items-center gap-1.5 text-caption text-accent">
                <WorkingRing size="xs" tone="accent" />
                <span>{t('routines.running')}</span>
                <LiveElapsed since={routine.runningSince} prefix="· " />
              </span>
            ) : (
              runStarted && (
                <span className="inline-flex items-center gap-1 text-caption text-status-done">
                  <Check aria-hidden size={16} />
                  {t('routines.runStarted')}
                </span>
              )
            )}
          </span>
          <button
            type="button"
            onClick={onToggleOpen}
            aria-expanded={open}
            aria-label={t('routines.p5.settingsLabel', { title: routine.title })}
            title={t('routines.p5.settingsLabel', { title: routine.title })}
            className={
              'flex size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary ' +
              (open ? 'bg-surface-sunken text-text-primary' : 'bg-transparent')
            }
          >
            <SlidersHorizontal aria-hidden size={20} />
          </button>
        </div>

        {/* Headline and detail */}
        {failed ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="inline-flex min-w-0 flex-[1_1_240px] items-start gap-2 text-body text-status-failed">
              <XCircle aria-hidden size={16} className="mt-1 shrink-0" />
              <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
                {t('routines.p5.failedPrefix', {
                  reason: headline || t('routine.check.failed'),
                })}
              </span>
            </span>
            {!offline && (
              <Button
                variant="secondary"
                loading={isRunning}
                loadingLabel={t('routines.running')}
                onClick={handleRunNow}
              >
                {t('routines.runNow')}
              </Button>
            )}
          </div>
        ) : missed ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="inline-flex min-w-0 flex-[1_1_240px] items-start gap-2 text-body text-text-secondary">
              <Clock aria-hidden size={16} className="mt-1 shrink-0 text-text-muted" />
              <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{missedText}</span>
            </span>
            {!offline && (
              <Button
                variant="secondary"
                loading={isRunning}
                loadingLabel={t('routines.running')}
                onClick={handleRunNow}
              >
                {t('routines.runNow')}
              </Button>
            )}
          </div>
        ) : quiet ? (
          <a
            href={reportHref}
            onClick={(event) => {
              if (routine.lastRunAt) markRoutineRead(routine.id, routine.lastRunAt);
              onLinkClick(reportHref, 'routines')(event);
            }}
            className="inline-flex min-h-11 items-center text-body text-text-secondary transition-colors hover:text-text-primary"
          >
            {headline}
          </a>
        ) : hasReport ? (
          <a
            href={reportHref}
            onClick={(event) => {
              if (routine.lastRunAt) markRoutineRead(routine.id, routine.lastRunAt);
              onLinkClick(reportHref, 'routines')(event);
            }}
            className="group flex min-h-11 flex-col justify-center gap-1 text-text-primary"
          >
            <span className="line-clamp-2 text-heading font-semibold [overflow-wrap:anywhere] transition-colors group-hover:text-accent">
              {headline}
            </span>
            {detailPreview && (
              <span className="line-clamp-2 text-body [overflow-wrap:anywhere] text-text-secondary">
                {detailPreview}
              </span>
            )}
          </a>
        ) : (
          <p className="text-body text-text-muted">{t('routines.p5.noRunsYet')}</p>
        )}
      </div>

      {/* Brief first-time confirmation banner */}
      {routine.kind === 'brief' && !routine.confirmed && (
        <section
          aria-label={t('routines.confirmTitle')}
          className="mx-4 mt-1 mb-3 flex flex-col gap-3 rounded-card bg-status-needs-you-soft px-4 py-3 tablet:mx-0 tablet:mt-2 tablet:mb-0"
        >
          <p className="text-secondary font-medium text-text-primary">
            {t('routines.confirmTitle')}
          </p>
          <BriefTimeForm routine={routine} onError={setError} confirmMode />
        </section>
      )}

      {/* Collapsible inline settings panel (Routines.dc.html) */}
      {open && (
        <div className="mx-4 mt-1 mb-3 flex flex-col gap-3 rounded-card bg-surface-sunken p-4 text-secondary tablet:mx-0 tablet:mt-2 tablet:mb-0">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="w-18 shrink-0 text-text-secondary">
              {t('routines.p5.fieldSchedule')}
            </span>
            <span className="min-w-0 flex-[1_1_240px] text-text-primary">
              {scheduleLabel}
              {routine.kind === 'brief' && routine.confirmed && !editingTime && (
                <button
                  type="button"
                  onClick={() => setEditingTime(true)}
                  className="ml-3 text-secondary font-medium text-accent hover:underline"
                >
                  {t('routines.changeTime')}
                </button>
              )}
            </span>
          </div>

          {routine.kind === 'brief' && editingTime && (
            <div className="py-1">
              <BriefTimeForm
                routine={routine}
                onError={setError}
                onDone={() => setEditingTime(false)}
              />
            </div>
          )}

          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="w-18 shrink-0 text-text-secondary">{t('routines.p5.fieldNext')}</span>
            <span className="min-w-0 flex-[1_1_240px] text-text-primary tabular-nums">
              {routine.nextRunAt ? dayAndTime(routine.nextRunAt, now) : t('routines.paused')}
            </span>
          </div>

          {instructionText && (
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <span className="w-18 shrink-0 text-text-secondary">
                {t('routines.p5.fieldInstruction')}
              </span>
              <span className="min-w-0 max-h-48 flex-[1_1_240px] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-text-primary">
                {instructionText}
              </span>
            </div>
          )}

          {routine.kind === 'check' && (
            <div className="flex items-center justify-between gap-4 border-t border-line pt-3">
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-secondary font-medium text-text-primary">
                  {t('routines.quietWhenOk')}
                </span>
                <span className="text-caption text-text-muted">
                  {t('routines.quietWhenOkHint')}
                </span>
              </span>
              <Switch
                checked={routine.quietWhenOk === true}
                disabled={offline || quietBusy}
                aria-label={t('routines.quietWhenOk')}
                onCheckedChange={(next) => {
                  setQuietBusy(true);
                  setError(undefined);
                  void updateRoutine(routine.id, { quietWhenOk: next }).then((result) => {
                    setQuietBusy(false);
                    setError(problem(result));
                  });
                }}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {!offline && (
              <>
                {!failed && !missed && (
                  <Button
                    variant="secondary"
                    loading={isRunning}
                    loadingLabel={t('routines.running')}
                    onClick={handleRunNow}
                  >
                    {t('routines.runNow')}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  loading={pausing}
                  loadingLabel={t('common.processing')}
                  onClick={handlePause}
                >
                  {t('routines.pause')}
                </Button>
              </>
            )}
            {routine.lastRunAt && (
              <a
                href={reportHref}
                onClick={onLinkClick(reportHref, 'routines')}
                className="inline-flex min-h-11 items-center rounded-button px-3 text-secondary font-medium text-accent transition-colors hover:bg-surface-card"
              >
                {t('routines.p5.viewHistory')}
              </a>
            )}
            <span className="flex-1" />
            <Button
              variant="danger"
              disabled={offline || deleting}
              onClick={() => setConfirmDelete(true)}
            >
              {t('routines.delete')}
            </Button>
          </div>
        </div>
      )}

      <Alert message={error} />

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('routines.deleteConfirmTitle', { title: routine.title })}
        body={t('routines.deleteConfirmBody')}
        confirmLabel={t('routines.delete')}
        busyLabel={t('common.deleting')}
        destructive
        busy={deleting}
        onConfirm={() => {
          setDeleting(true);
          void deleteRoutine(routine.id).then((result) => {
            setDeleting(false);
            setConfirmDelete(false);
            setError(problem(result));
          });
        }}
      />
    </article>
  );
}

function ReminderRow({
  routine,
  now,
  offline,
}: {
  routine: Routine;
  now: number;
  offline: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pausing, setPausing] = useState(false);
  const scheduleLabel = formatRoutineSchedule(routine);
  const whenLabel = routine.nextRunAt ? dayAndTime(routine.nextRunAt, now) : scheduleLabel;

  return (
    <div className="flex flex-col tablet:border-b tablet:border-line">
      <div className="flex min-h-15 items-center gap-3 px-5 py-3 tablet:min-h-12 tablet:px-0 tablet:py-0">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-3 text-left tablet:pointer-events-none"
        >
          <span className="min-w-0 flex-1 break-words text-body text-text-primary">
            {routine.title}
          </span>
          <span className="shrink-0 text-secondary text-text-secondary tabular-nums tablet:text-caption tablet:text-text-muted">
            {whenLabel}
          </span>
        </button>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={t('routines.p5.settingsLabel', { title: routine.title })}
          title={t('routines.p5.settingsLabel', { title: routine.title })}
          className={
            'hidden size-11 shrink-0 items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary tablet:flex ' +
            (open ? 'bg-surface-sunken text-text-primary' : 'bg-transparent')
          }
        >
          <SlidersHorizontal aria-hidden size={20} />
        </button>
      </div>

      {open && (
        <div className="mx-4 mb-3 flex flex-col gap-3 rounded-card bg-surface-sunken p-4 text-secondary tablet:mx-0">
          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            <span className="w-18 shrink-0 text-text-secondary">
              {t('routines.p5.fieldSchedule')}
            </span>
            <span className="min-w-0 flex-[1_1_240px] text-text-primary">{scheduleLabel}</span>
          </div>
          {routine.text && (
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <span className="w-18 shrink-0 text-text-secondary">
                {t('routines.reminderContentLabel')}
              </span>
              <span className="min-w-0 max-h-48 flex-[1_1_240px] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-text-primary">
                {routine.text}
              </span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {!offline && (
              <Button
                variant="ghost"
                loading={pausing}
                loadingLabel={t('common.processing')}
                onClick={() => {
                  setPausing(true);
                  void updateRoutine(routine.id, { enabled: false }).then((res) => {
                    setPausing(false);
                    setError(problem(res));
                  });
                }}
              >
                {t('routines.pause')}
              </Button>
            )}
            <span className="flex-1" />
            <Button
              variant="danger"
              disabled={offline || deleting}
              onClick={() => setConfirmDelete(true)}
            >
              {t('routines.delete')}
            </Button>
          </div>
          <Alert message={error} />
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('routines.deleteConfirmTitle', { title: routine.title })}
        body={t('routines.deleteConfirmBody')}
        confirmLabel={t('routines.delete')}
        busyLabel={t('common.deleting')}
        destructive
        busy={deleting}
        onConfirm={() => {
          setDeleting(true);
          void deleteRoutine(routine.id).then((result) => {
            setDeleting(false);
            setConfirmDelete(false);
            setError(problem(result));
          });
        }}
      />
    </div>
  );
}

function PausedRoutineRow({
  routine,
  offline,
  finished = false,
  onDeleted,
}: {
  routine: Routine;
  offline: boolean;
  /** A one-off whose time has passed: it is over, so there is nothing to resume. */
  finished?: boolean;
  onDeleted?: ((title: string) => void) | undefined;
}) {
  const [resuming, setResuming] = useState(false);
  const [running, setRunning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const handleResume = () => {
    if (resuming || offline) return;
    setResuming(true);
    setError(undefined);
    void updateRoutine(routine.id, { enabled: true }).then((result) => {
      setResuming(false);
      setError(problem(result));
    });
  };

  const handleRunNow = () => {
    if (running || offline) return;
    setRunning(true);
    setError(undefined);
    void runRoutine(routine.id).then((result) => {
      setRunning(false);
      setError(problem(result));
    });
  };

  return (
    <div className="flex flex-col tablet:border-b tablet:border-line tablet:last:border-b-0">
      <div className="flex min-h-15 flex-wrap items-center gap-3 py-2 pr-3 pl-5 tablet:min-h-12 tablet:gap-3 tablet:px-0 tablet:py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="min-w-0 break-words text-body font-medium text-text-primary">
            {routine.title}
          </span>
          <span className="rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-muted">
            {finished
              ? `${finishedRoutineLabel(routine)} · ${formatRoutineSchedule(routine)}`
              : t('routines.paused')}
          </span>
        </div>
        {!offline && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {!finished && (
              <>
                <Button
                  variant="ghost"
                  loading={running}
                  loadingLabel={t('common.processing')}
                  onClick={handleRunNow}
                >
                  {t('routines.runNow')}
                </Button>
                <Button
                  variant="secondary"
                  loading={resuming}
                  loadingLabel={t('common.processing')}
                  onClick={handleResume}
                  className="shrink-0 rounded-full tablet:rounded-button"
                >
                  {t('routines.resume')}
                </Button>
              </>
            )}
            <Button variant="ghost" disabled={deleting} onClick={() => setConfirmDelete(true)}>
              {t('routines.delete')}
            </Button>
          </div>
        )}
      </div>
      <Alert message={error} />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('routines.deleteConfirmTitle', { title: routine.title })}
        body={t('routines.deleteConfirmBody')}
        confirmLabel={t('routines.delete')}
        busyLabel={t('common.deleting')}
        destructive
        busy={deleting}
        onConfirm={() => {
          setDeleting(true);
          void deleteRoutine(routine.id).then((result) => {
            setDeleting(false);
            setConfirmDelete(false);
            if (result.ok) onDeleted?.(routine.title);
            else setError(problem(result));
          });
        }}
      />
    </div>
  );
}

function RoutinesComposer({
  state,
  embedded = false,
}: {
  state: NeedsYouState;
  embedded?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const inputId = useId();
  const offline = state.connection !== 'live';
  const canChat = canAskAssistant(state.assistant);
  const canSubmit = draft.trim().length > 0 && !sending && !offline;

  const submit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || offline) return;
    if (!canChat) {
      navigateTo(PATHS.settings, 'routines');
      return;
    }
    setSending(true);
    setError(undefined);
    const res = await sendMessage(trimmed);
    setSending(false);
    if (!res.ok) {
      setError(res.status === 0 ? t('needsYou.actOffline') : (res.message ?? t('routines.failed')));
      return;
    }
    setDraft('');
    navigateTo(PATHS.chat, 'routines');
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <div
      className={
        embedded
          ? 'sticky bottom-0 z-10 mt-auto bg-surface-page pt-3 pb-1'
          : 'sticky bottom-0 z-10 mt-auto -mx-4 -mb-[calc(env(safe-area-inset-bottom)+24px)] bg-surface-grouped px-4 pt-2 pb-[calc(env(safe-area-inset-bottom)+14px)] tablet:-mx-8 tablet:-mb-8 tablet:bg-surface-page tablet:px-8 tablet:pb-6'
      }
    >
      <form
        onSubmit={handleSubmit}
        className="flex min-h-13 items-center gap-2 rounded-card bg-surface-card p-1 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent tablet:min-h-0 tablet:rounded-sheet tablet:border tablet:border-line tablet:p-2"
      >
        <label htmlFor={inputId} className="sr-only">
          {t('routines.p5.composerPlaceholder')}
        </label>
        <input
          id={inputId}
          type="text"
          value={draft}
          disabled={sending || offline}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('routines.p5.composerPlaceholder')}
          className="min-h-11 min-w-0 flex-1 border-0 bg-transparent px-4 text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:opacity-50 tablet:px-3"
        />
        <button
          type="submit"
          disabled={!canSubmit}
          aria-busy={sending || undefined}
          aria-label={sending ? t('assistant.sending') : t('routines.p5.composerSend')}
          title={sending ? t('assistant.sending') : t('routines.p5.composerSend')}
          className={
            'flex size-11 shrink-0 items-center justify-center rounded-full transition-colors ' +
            (canSubmit
              ? 'bg-accent text-accent-on hover:bg-accent-hover'
              : 'bg-surface-sunken text-text-muted')
          }
        >
          {sending ? <WorkingRing size="sm" tone="accent" /> : <ArrowUp aria-hidden size={20} />}
        </button>
      </form>
      <Alert message={error} />
    </div>
  );
}

export function RoutinesPage({
  state,
  embedded = false,
}: {
  state: NeedsYouState;
  embedded?: boolean;
}) {
  const now = useNow(30_000);
  const isPhone = useIsPhone();
  const readMap = useRoutineReadMap();
  const [openId, setOpenId] = useState<string | null>(null);
  const [browserFrom, setBrowserFrom] = useState<PagePlace | undefined>(() =>
    typeof window !== 'undefined' ? openedFrom() : undefined,
  );
  const { routines, connection } = state;
  const latestRunMs = useMemo(() => latestRoutineRunMs(routines), [routines]);
  const latestRunMsRef = useRef<number | undefined>(latestRunMs);
  latestRunMsRef.current = latestRunMs;
  const hasLoadedRoutinesRef = useRef(routines !== undefined);
  if (routines !== undefined) hasLoadedRoutinesRef.current = true;

  useEffect(() => {
    if (routines === undefined) return;
    if (typeof document === 'undefined' || document.visibilityState === 'hidden') return;
    markRoutinesSeen(latestRunMs);
  }, [latestRunMs, routines]);

  useEffect(() => {
    const syncSeen = () => {
      if (!hasLoadedRoutinesRef.current) return;
      if (document.visibilityState !== 'hidden') markRoutinesSeen(latestRunMsRef.current);
    };
    document.addEventListener('visibilitychange', syncSeen);
    return () => {
      document.removeEventListener('visibilitychange', syncSeen);
      syncSeen();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setBrowserFrom(openedFrom());
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const activeReports = useMemo(
    () =>
      sortActiveRoutines(
        (routines ?? []).filter(
          (r) => r.enabled && r.kind !== 'reminder' && !isFinishedRoutine(r, now),
        ),
        readMap,
        isPhone,
      ),
    [routines, readMap, isPhone, now],
  );
  const reminders = useMemo(
    () =>
      (routines ?? []).filter(
        (r) => r.enabled && r.kind === 'reminder' && !isFinishedRoutine(r, now),
      ),
    [routines, now],
  );
  const finished = useMemo(
    () => (routines ?? []).filter((r) => isFinishedRoutine(r, now)),
    [routines, now],
  );
  const paused = useMemo(
    () => (routines ?? []).filter((r) => !r.enabled && !isFinishedRoutine(r, now)),
    [routines, now],
  );
  const desktopSummary = useMemo(
    () => (routines ? nextRoutineSummary(routines, now, false) : undefined),
    [routines, now],
  );
  const phoneSummary = useMemo(
    () => (routines ? nextRoutineSummary(routines, now, true) : undefined),
    [routines, now],
  );

  const [deletedTitle, setDeletedTitle] = useState<string | undefined>();

  if (connection === 'signedOut') return <SignedOut />;

  const offline = connection !== 'live';
  const notSet = state.assistant !== undefined && state.assistant.runtime === undefined;
  const remindersId = 'routines-reminders-heading';
  const pausedId = 'routines-paused-heading';
  const finishedId = 'routines-finished-heading';
  const phoneBack: PagePlace = browserFrom ?? 'chat';
  const phoneBackLabel = t(PLACE_LABEL_KEYS[phoneBack]);

  return (
    <div
      className={
        embedded
          ? 'flex min-h-0 min-w-0 flex-1 flex-col gap-6'
          : '-mx-4 -mt-4 -mb-[calc(env(safe-area-inset-bottom)+24px)] flex min-h-0 min-w-0 flex-1 flex-col gap-6 bg-surface-grouped px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:mx-0 tablet:mt-0 tablet:mb-0 tablet:gap-8 tablet:bg-transparent tablet:p-0'
      }
    >
      <div className="flex min-w-0 flex-1 flex-col gap-6 tablet:gap-8">
        {!embedded && connection === 'reconnecting' && (
          <OfflineBanner message={t('needsYou.offline')} />
        )}

        {embedded ? (
          (desktopSummary || phoneSummary || (routines && routines.length > 0)) && (
            <p className="text-secondary text-text-secondary">
              {(isPhone ? phoneSummary : desktopSummary) ??
                (routines && routines.length > 0 ? t('routines.p5.noUpcoming') : '')}
            </p>
          )
        ) : (
          <div className="flex flex-col gap-3 tablet:gap-2">
            {/* Phone top back chevron (PhonePage.dc.html routines); desktop only shows BackLink if opened from another place */}
            <div className="flex items-center tablet:hidden">
              <a
                href={PATHS[phoneBack]}
                aria-label={t('nav.backTo', { place: phoneBackLabel })}
                onClick={(event) => {
                  if (
                    event.button !== 0 ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey
                  ) {
                    return;
                  }
                  event.preventDefault();
                  if (browserFrom) {
                    window.history.back();
                  } else {
                    navigate(phoneBack);
                  }
                }}
                className="-ml-2 flex size-11 items-center justify-center rounded-row text-text-primary transition-colors hover:bg-surface-sunken"
              >
                <CaretLeft aria-hidden size={24} className="shrink-0" />
              </a>
            </div>
            {browserFrom && (
              <div className="hidden tablet:block">
                <BackLink from={browserFrom} hasHistory />
              </div>
            )}

            <header className="flex flex-col gap-2 px-1 tablet:gap-1 tablet:px-0">
              <h1 className="text-display font-semibold text-text-primary">{t('nav.routines')}</h1>
              <p className="hidden text-body text-text-secondary tablet:block">
                {desktopSummary ??
                  (routines && routines.length > 0 ? t('routines.p5.noUpcoming') : '')}
              </p>
              <p className="text-body text-text-secondary tablet:hidden">
                {phoneSummary ??
                  (routines && routines.length > 0 ? t('routines.p5.noUpcoming') : '')}
              </p>
            </header>
          </div>
        )}

        {deletedTitle && (
          <p
            role="status"
            className="rounded-card border border-line bg-surface-card px-4 py-3 text-secondary text-text-secondary"
          >
            {t('routines.deletedFeedback', { name: deletedTitle })}
          </p>
        )}

        {routines === undefined ? (
          <section
            aria-label={t('routines.list')}
            aria-busy
            className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line"
          >
            <p className="sr-only">{t('routines.loading')}</p>
            <SkeletonRows />
          </section>
        ) : routines.length === 0 ? (
          <section
            aria-label={t('routines.list')}
            className="overflow-hidden rounded-card bg-surface-card tablet:border tablet:border-line"
          >
            <EmptyState icon={Repeat} title={t('routines.emptyTitle')}>
              <p className="max-w-100 text-secondary text-text-secondary">
                {t(notSet ? 'routines.emptyNotSet' : 'routines.emptyBody')}
              </p>
              {notSet && (
                <LinkButton href={PATHS.settings} onClick={onLinkClick('settings', 'routines')}>
                  {t('assistant.openSettings')}
                </LinkButton>
              )}
            </EmptyState>
          </section>
        ) : (
          <>
            {(activeReports.length > 0 || reminders.length > 0) && <AutostartRow />}
            {activeReports.length > 0 && (
              <section
                aria-label={t('routines.p5.activeSection')}
                className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-card tablet:divide-y-0 tablet:overflow-visible tablet:rounded-none tablet:border-t tablet:border-line tablet:bg-transparent"
              >
                {activeReports.map((routine) => (
                  <ActiveRoutineBlock
                    key={routine.id}
                    routine={routine}
                    now={now}
                    offline={offline}
                    unread={isRoutineUnread(routine, readMap)}
                    open={openId === routine.id}
                    onToggleOpen={() =>
                      setOpenId((prev) => (prev === routine.id ? null : routine.id))
                    }
                  />
                ))}
              </section>
            )}

            {reminders.length > 0 && (
              <section aria-labelledby={remindersId} className="flex flex-col gap-3 tablet:gap-0">
                <h2
                  id={remindersId}
                  className="px-1 text-heading font-semibold text-text-primary tablet:border-b tablet:border-line tablet:px-0 tablet:pb-2 tablet:text-secondary tablet:font-medium tablet:text-text-muted"
                >
                  {t('routines.p5.sectionReminders')}
                </h2>
                <div className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-card tablet:divide-y-0 tablet:overflow-visible tablet:rounded-none tablet:bg-transparent">
                  {reminders.map((routine) => (
                    <ReminderRow key={routine.id} routine={routine} now={now} offline={offline} />
                  ))}
                </div>
              </section>
            )}

            {paused.length > 0 && (
              <section aria-labelledby={pausedId} className="flex flex-col gap-3 tablet:gap-0">
                <h2
                  id={pausedId}
                  className="px-1 text-heading font-semibold text-text-primary tablet:border-b tablet:border-line tablet:px-0 tablet:pb-2 tablet:text-secondary tablet:font-medium tablet:text-text-muted"
                >
                  {t('routines.p5.sectionPaused')}
                </h2>
                <div className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-card tablet:divide-y-0 tablet:overflow-visible tablet:rounded-none tablet:bg-transparent">
                  {paused.map((routine) => (
                    <PausedRoutineRow
                      key={routine.id}
                      routine={routine}
                      offline={offline}
                      onDeleted={setDeletedTitle}
                    />
                  ))}
                </div>
              </section>
            )}

            {finished.length > 0 && (
              <section aria-labelledby={finishedId} className="flex flex-col gap-3 tablet:gap-0">
                <h2
                  id={finishedId}
                  className="px-1 text-heading font-semibold text-text-primary tablet:border-b tablet:border-line tablet:px-0 tablet:pb-2 tablet:text-secondary tablet:font-medium tablet:text-text-muted"
                >
                  {t('routines.finished.section')}
                </h2>
                <div className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-card tablet:divide-y-0 tablet:overflow-visible tablet:rounded-none tablet:bg-transparent">
                  {finished.map((routine) => (
                    <PausedRoutineRow
                      key={routine.id}
                      routine={routine}
                      offline={offline}
                      finished
                      onDeleted={setDeletedTitle}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      <RoutinesComposer state={state} embedded={embedded} />
    </div>
  );
}
