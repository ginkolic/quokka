// Pure mobile push & lock-screen notification rules (README §4.4 #7, §5.3 PhoneNotify; #118).
// Push transport (APNs / FCM) is not built yet (PRODUCT §9, README §6.2.6); this module defines
// the decisions-and-reminders filter, quiet-hours ("夜里先攒着", 22:00–08:00) batching queue, lock-screen
// copy formatting, and open-only routing contract so delivery plugs straight into these rules.
import { isReminderItem, isUrgentFindingItem } from '@quokka/client-core';
import type { Approval, Event, NeedsYouItem } from '@quokka/protocol';
import { t } from '@quokka/strings';

export const QUIET_HOURS_START = 22;
export const QUIET_HOURS_END = 8;

export interface MobilePushSettings {
  /** Device setting "夜里先攒着" (owned by #117): hold nighttime pushes until morning. */
  quietHoursEnabled: boolean;
  /** Local hour (0–23) when quiet hours begin; defaults to 22 (22:00). */
  quietStartHour?: number;
  /** Local hour (0–23) when quiet hours end and held pushes flush; defaults to 8 (08:00). */
  quietEndHour?: number;
}

export const DEFAULT_MOBILE_PUSH_SETTINGS: Readonly<Required<MobilePushSettings>> = {
  quietHoursEnabled: false,
  quietStartHour: QUIET_HOURS_START,
  quietEndHour: QUIET_HOURS_END,
};

/** The sole action a lock-screen or push notification may offer: open the app, never decide. */
export interface MobilePushAction {
  readonly kind: 'open';
  readonly label: string;
}

export type MobileDecisionRoute =
  { pathname: '/decision/[id]'; params: { id: string } } | { pathname: '/needs-you' };

export interface MobilePushPayload {
  id: string;
  kind: 'approval' | 'question' | 'reminder' | 'finding';
  title: string;
  body: string;
  route: MobileDecisionRoute;
  actions: readonly [MobilePushAction];
  approvalId?: string;
  confirmFloor?: boolean;
  createdAt: string;
}

export interface MobilePushStepResult {
  deliverNow: MobilePushPayload[];
  deferred: MobilePushPayload[];
}

/** Route opened when tapping a mobile push notification or an approval in-app event pill. */
export function mobileDecisionRoute(approvalId?: string): MobileDecisionRoute {
  return approvalId
    ? { pathname: '/decision/[id]', params: { id: approvalId } }
    : { pathname: '/needs-you' };
}

/** A reminder fires every time it is due, under the same item id, so the moment is in its key. */
const reminderKey = (item: NeedsYouItem): string => `ny:${item.id}@${item.createdAt}`;

/**
 * Items that require the user's decision (approvals and questions) are pushed to the phone, and so
 * are reminders, which the user asked for (see `isReminderItem`), and urgent findings in what they
 * asked to watch (see `isUrgentFindingItem`). Routine reports, passive event feeds (`event`), and
 * finished or failed tasks are never pushed by default (README §4.4 #7, PhoneNotify).
 */
export function isPushableDecisionItem(
  item: NeedsYouItem,
): item is NeedsYouItem & { kind: 'approval' | 'question' } {
  return item.kind === 'approval' || item.kind === 'question';
}

/** Format a concise lock-screen body matching PhoneNotify (reason + reversibility cue). */
export function formatMobilePushBody(why: string, approval?: Approval): string {
  const detail = why.trim();
  if (!approval) return detail;
  const effect =
    approval.confirmFloor || !approval.reversible
      ? t('approval.irreversible')
      : t('approval.reversible');
  if (!detail) return effect;
  if (detail.includes(effect)) return detail;
  return t('notify.bodyJoin', { detail, effect });
}

function normalizeHour(hour: number | undefined, fallback: number): number {
  if (hour === undefined || !Number.isFinite(hour)) return fallback;
  const floored = Math.floor(hour);
  return ((floored % 24) + 24) % 24;
}

/** Check whether `now` falls inside the local quiet-hours window (default 22:00–08:00). */
export function isInQuietHours(now: Date, settings: MobilePushSettings): boolean {
  if (!settings.quietHoursEnabled) return false;
  const start = normalizeHour(settings.quietStartHour, QUIET_HOURS_START);
  const end = normalizeHour(settings.quietEndHour, QUIET_HOURS_END);
  if (start === end) return false;
  const hour = now.getHours();
  if (start > end) {
    // Overnight window, e.g. 22:00 -> 08:00 next morning.
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

/** Compute the next local Date when quiet hours end (for scheduling morning batch delivery). */
export function nextQuietHoursEnd(now: Date, settings: MobilePushSettings): Date {
  const end = normalizeHour(settings.quietEndHour, QUIET_HOURS_END);
  const target = new Date(now.getTime());
  target.setHours(end, 0, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return target;
}

/** Verify a payload offers strictly one open-only action and zero decision operations. */
export function hasOnlyOpenAction(payload: {
  readonly actions: readonly { readonly kind: string; readonly label: string }[];
}): boolean {
  if (payload.actions.length !== 1) return false;
  const sole = payload.actions[0];
  return sole !== undefined && sole.kind === 'open' && sole.label === t('notify.actionOpen');
}

/**
 * Pure push decision and quiet-hours queue state machine.
 * - Filters out initial hydration, reports, event feeds, and finished/failed tasks.
 * - Holds nighttime pushes when "夜里先攒着" is on, dropping any that settle before morning.
 * - Produces strictly open-only payloads targeting the phone decision page.
 */
export class MobilePushScheduler {
  private readonly items = new Map<string, NeedsYouItem>();
  private readonly approvals = new Map<string, Approval>();
  private readonly pendingApprovals = new Map<string, NeedsYouItem>();
  private readonly notified = new Set<string>();
  private readonly deferredQueue: MobilePushPayload[] = [];
  private settings: MobilePushSettings;

  constructor(settings: MobilePushSettings = DEFAULT_MOBILE_PUSH_SETTINGS) {
    this.settings = { ...settings };
  }

  get pendingDeferredCount(): number {
    return this.deferredQueue.length;
  }

  peekDeferred(): readonly MobilePushPayload[] {
    return [...this.deferredQueue];
  }

  setSettings(settings: MobilePushSettings): void {
    this.settings = { ...settings };
  }

  /** Seed initial snapshot without emitting pushes for already-existing items. */
  hydrate(items: readonly NeedsYouItem[], approvals: readonly Approval[]): void {
    this.items.clear();
    this.pendingApprovals.clear();
    for (const item of items) {
      this.items.set(item.id, item);
      this.notified.add(isReminderItem(item) ? reminderKey(item) : `ny:${item.id}`);
      if (item.approvalId) {
        this.notified.add(`approval:${item.approvalId}`);
      }
    }
    this.approvals.clear();
    for (const approval of approvals) {
      this.approvals.set(approval.id, approval);
      this.notified.add(`approval:${approval.id}`);
    }
  }

  /** Process one SSE event and return any notifications to deliver now or hold until morning. */
  applyEvent(event: Event, now: Date = new Date()): MobilePushStepResult {
    const data = event.data;
    switch (data.type) {
      case 'approval.updated': {
        const approval = data.approval;
        this.approvals.set(approval.id, approval);
        if (approval.state !== 'waiting') {
          this.pendingApprovals.delete(approval.id);
          this.dropDeferredByApprovalId(approval.id);
          return { deliverNow: [], deferred: [] };
        }
        const pendingItem = this.pendingApprovals.get(approval.id);
        if (!pendingItem) return { deliverNow: [], deferred: [] };
        this.pendingApprovals.delete(approval.id);
        return this.dispatchApproval(pendingItem, approval, now);
      }
      case 'needs-you.added': {
        const item = data.item;
        const alreadyKnown = this.items.has(item.id);
        this.items.set(item.id, item);
        if (isReminderItem(item)) return this.dispatchReminder(item, now);
        if (isUrgentFindingItem(item)) return this.dispatchFinding(item, now);
        if (alreadyKnown || !isPushableDecisionItem(item)) {
          return { deliverNow: [], deferred: [] };
        }
        if (item.kind === 'approval') {
          if (!item.approvalId) return { deliverNow: [], deferred: [] };
          const approval = this.approvals.get(item.approvalId);
          if (!approval) {
            this.pendingApprovals.set(item.approvalId, item);
            return { deliverNow: [], deferred: [] };
          }
          if (approval.state !== 'waiting') return { deliverNow: [], deferred: [] };
          return this.dispatchApproval(item, approval, now);
        }
        return this.dispatchQuestion(item, now);
      }
      case 'needs-you.removed': {
        const removed = this.items.get(data.id);
        this.items.delete(data.id);
        if (removed?.approvalId) {
          this.pendingApprovals.delete(removed.approvalId);
          this.dropDeferredByApprovalId(removed.approvalId);
        }
        this.dropDeferredById(
          removed && isReminderItem(removed) ? reminderKey(removed) : `ny:${data.id}`,
        );
        return { deliverNow: [], deferred: [] };
      }
      default:
        // Routine reports, finished/failed tasks, and chat messages are not pushed by default.
        return { deliverNow: [], deferred: [] };
    }
  }

  /** Release all still-waiting queued nighttime notifications once quiet hours end. */
  flushDeferred(now: Date = new Date()): MobilePushPayload[] {
    if (isInQuietHours(now, this.settings) || this.deferredQueue.length === 0) {
      return [];
    }
    return this.deferredQueue.splice(0, this.deferredQueue.length);
  }

  private dispatchApproval(
    item: NeedsYouItem,
    approval: Approval,
    now: Date,
  ): MobilePushStepResult {
    const itemKey = `ny:${item.id}`;
    const approvalKey = `approval:${approval.id}`;
    if (this.notified.has(itemKey) || this.notified.has(approvalKey)) {
      return { deliverNow: [], deferred: [] };
    }
    this.notified.add(itemKey);
    this.notified.add(approvalKey);

    const what = approval.what || item.title;
    const title = approval.confirmFloor
      ? t('notify.confirmTitle', { what })
      : t('notify.decisionTitle', { what });
    const payload: MobilePushPayload = {
      id: approvalKey,
      kind: 'approval',
      title,
      body: formatMobilePushBody(approval.why || item.why, approval),
      route: mobileDecisionRoute(approval.id),
      actions: [{ kind: 'open', label: t('notify.actionOpen') }],
      approvalId: approval.id,
      confirmFloor: approval.confirmFloor,
      createdAt: approval.createdAt || item.createdAt,
    };
    return this.enqueueOrDeliver(payload, now);
  }

  private dispatchReminder(item: NeedsYouItem, now: Date): MobilePushStepResult {
    const key = reminderKey(item);
    if (this.notified.has(key)) return { deliverNow: [], deferred: [] };
    this.notified.add(key);
    return this.enqueueOrDeliver(
      {
        id: key,
        kind: 'reminder',
        title: t('notify.reminderTitle', { what: item.title }),
        body: item.why.trim(),
        route: mobileDecisionRoute(),
        actions: [{ kind: 'open', label: t('notify.actionOpen') }],
        createdAt: item.createdAt,
      },
      now,
    );
  }

  private dispatchFinding(item: NeedsYouItem, now: Date): MobilePushStepResult {
    const key = `ny:${item.id}`;
    if (this.notified.has(key)) return { deliverNow: [], deferred: [] };
    this.notified.add(key);
    return this.enqueueOrDeliver(
      {
        id: key,
        kind: 'finding',
        title: t('notify.findingTitle', { what: item.title }),
        body: item.why.trim(),
        route: mobileDecisionRoute(),
        actions: [{ kind: 'open', label: t('notify.actionOpen') }],
        createdAt: item.createdAt,
      },
      now,
    );
  }

  private dispatchQuestion(item: NeedsYouItem, now: Date): MobilePushStepResult {
    const itemKey = `ny:${item.id}`;
    if (this.notified.has(itemKey)) {
      return { deliverNow: [], deferred: [] };
    }
    this.notified.add(itemKey);

    const title = item.title
      ? t('notify.decisionTitle', { what: item.title })
      : t('notify.decisionFallback');
    const payload: MobilePushPayload = {
      id: itemKey,
      kind: 'question',
      title,
      body: formatMobilePushBody(item.why),
      route: mobileDecisionRoute(),
      actions: [{ kind: 'open', label: t('notify.actionOpen') }],
      createdAt: item.createdAt,
    };
    return this.enqueueOrDeliver(payload, now);
  }

  private enqueueOrDeliver(payload: MobilePushPayload, now: Date): MobilePushStepResult {
    if (isInQuietHours(now, this.settings)) {
      if (!this.deferredQueue.some((entry) => entry.id === payload.id)) {
        this.deferredQueue.push(payload);
      }
      return { deliverNow: [], deferred: [payload] };
    }
    return { deliverNow: [payload], deferred: [] };
  }

  private dropDeferredById(id: string): void {
    for (let i = this.deferredQueue.length - 1; i >= 0; i--) {
      if (this.deferredQueue[i]?.id === id) {
        this.deferredQueue.splice(i, 1);
      }
    }
  }

  private dropDeferredByApprovalId(approvalId: string): void {
    for (let i = this.deferredQueue.length - 1; i >= 0; i--) {
      if (this.deferredQueue[i]?.approvalId === approvalId) {
        this.deferredQueue.splice(i, 1);
      }
    }
  }
}
