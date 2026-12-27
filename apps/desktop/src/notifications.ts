// Main-process SSE event watcher for Calm native notifications and Needs you count badges.
// Runs directly in the Electron main process so items that need a decision still notify the user
// even when the main window is hidden in the system tray (DESIGN 1.1, 1.2, 2; README §4.4 #7, §5.9).
// Notifications only inform and open the app at the target item — never offer approve or deny.
import { isConversationApproval, isReminderItem, isUrgentFindingItem } from '@quokka/client-core';
import type { Approval, Event, NeedsYouItem, Task } from '@quokka/protocol';
import { t } from '@quokka/strings';

/** The sole action a desktop notification may offer: opening the app, never deciding. */
export interface DesktopNotificationAction {
  readonly kind: 'open';
  readonly label: string;
}

export interface DesktopNotificationPayload {
  id: string;
  kind: 'approval' | 'question' | 'reminder' | 'finding';
  title: string;
  body: string;
  route: string;
  actions: readonly [DesktopNotificationAction];
  approvalId?: string;
}

export interface ElectronNotificationSpec {
  title: string;
  body: string;
  actions?: { type: 'button'; text: string }[];
}

export interface EventWatcherCallbacks {
  onNeedsYouCount(count: number): void;
  onNotify(payload: DesktopNotificationPayload): void;
}

/**
 * A reminder fires every time it is due, under the same item id, so the moment is part of its key.
 */
const reminderKey = (item: NeedsYouItem): string => `ny:${item.id}@${item.createdAt}`;

/**
 * Items that require the user's decision (approvals and questions) trigger system notifications,
 * and so do reminders, which the user asked for, and urgent findings in what they asked to watch
 * (see `isUrgentFindingItem`). Routine reports, passive event feeds (`event`),
 * and finished or failed tasks are intentionally silent by default (README §4.4 #7).
 */
export function isDecisionNeedsYouItem(
  item: NeedsYouItem,
): item is NeedsYouItem & { kind: 'approval' | 'question' } {
  return item.kind === 'approval' || item.kind === 'question';
}

/** Format a concise notification body pairing the reason with reversibility when known. */
export function formatDecisionNotificationBody(why: string, approval?: Approval): string {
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

/**
 * Build Electron `Notification` options from a payload. Never sets `hasReply` and never exposes
 * approve/deny actions; on macOS, exposes a single "打开" button that opens the app.
 */
export function buildElectronNotificationOptions(
  payload: DesktopNotificationPayload,
  platform: NodeJS.Platform = process.platform,
): ElectronNotificationSpec {
  const openAction = payload.actions[0];
  return {
    title: payload.title,
    body: payload.body,
    ...(platform === 'darwin'
      ? { actions: [{ type: 'button' as const, text: openAction.label }] }
      : {}),
  };
}

function normalizePlacePath(pathname: string): string {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (clean === '/' || clean === '/assistant') return '/chat';
  if (clean === '/needs-you') return '/today';
  if (clean === '/routines') return '/settings/routines';
  return clean;
}

/** Suppress a desktop notification when the focused window is already showing the target place. */
export function shouldSuppressDesktopNotification(
  currentUrl: string | undefined,
  targetRoute: string,
  windowVisibleAndFocused: boolean,
): boolean {
  if (!windowVisibleAndFocused || !currentUrl) return false;
  try {
    const currentPath = normalizePlacePath(new URL(currentUrl).pathname);
    const targetPath = normalizePlacePath(new URL(targetRoute, 'http://localhost').pathname);
    return currentPath === targetPath;
  } catch {
    return false;
  }
}

/**
 * Pure state machine that tracks Needs you items and approvals from SSE events without firing
 * notifications during initial hydration or for reports, event feeds, and finished tasks.
 */
export class NotificationTracker {
  private readonly items = new Map<string, NeedsYouItem>();
  private readonly approvals = new Map<string, Approval>();
  private readonly pendingApprovals = new Map<string, NeedsYouItem>();
  private readonly notified = new Set<string>();
  private readonly callbacks: EventWatcherCallbacks;

  constructor(callbacks: EventWatcherCallbacks) {
    this.callbacks = callbacks;
  }

  get needsYouCount(): number {
    return this.items.size;
  }

  /** Seed initial state from REST snapshots without triggering notifications. */
  hydrate(
    items: readonly NeedsYouItem[],
    approvals: readonly Approval[],
    _tasks: readonly Task[] = [],
  ): void {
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
    this.callbacks.onNeedsYouCount(this.items.size);
  }

  /** Process one committed SSE event from `/api/events`. */
  applyEvent(event: Event): void {
    const data = event.data;
    switch (data.type) {
      case 'approval.updated': {
        const approval = data.approval;
        this.approvals.set(approval.id, approval);
        const pendingItem = this.pendingApprovals.get(approval.id);
        if (approval.state !== 'waiting') {
          this.pendingApprovals.delete(approval.id);
          return;
        }
        if (pendingItem) {
          this.pendingApprovals.delete(approval.id);
          this.emitApproval(pendingItem, approval);
        }
        return;
      }
      case 'needs-you.added': {
        const item = data.item;
        const alreadyKnown = this.items.has(item.id);
        this.items.set(item.id, item);
        this.callbacks.onNeedsYouCount(this.items.size);
        if (isReminderItem(item)) {
          this.emitReminder(item);
          return;
        }
        if (isUrgentFindingItem(item)) {
          this.emitFinding(item);
          return;
        }
        if (alreadyKnown || !isDecisionNeedsYouItem(item)) return;
        if (item.kind === 'approval') {
          if (!item.approvalId) return;
          const approval = this.approvals.get(item.approvalId);
          if (!approval) {
            // Daemon appends `needs-you.added` right before `approval.updated` in the same tx.
            this.pendingApprovals.set(item.approvalId, item);
            return;
          }
          if (approval.state !== 'waiting') return;
          this.emitApproval(item, approval);
          return;
        }
        this.emitQuestion(item);
        return;
      }
      case 'needs-you.removed': {
        const removed = this.items.get(data.id);
        if (removed?.approvalId) {
          this.pendingApprovals.delete(removed.approvalId);
        }
        if (this.items.delete(data.id)) {
          this.callbacks.onNeedsYouCount(this.items.size);
        }
        return;
      }
      default:
        // Reports, finished/failed tasks, and chat messages do not trigger desktop push.
        return;
    }
  }

  private emitApproval(item: NeedsYouItem, approval: Approval): void {
    const itemKey = `ny:${item.id}`;
    const approvalKey = `approval:${approval.id}`;
    if (this.notified.has(itemKey) || this.notified.has(approvalKey)) return;
    this.notified.add(itemKey);
    this.notified.add(approvalKey);

    const what = approval.what || item.title;
    const title = approval.confirmFloor
      ? t('notify.confirmTitle', { what })
      : t('notify.decisionTitle', { what });
    this.callbacks.onNotify({
      id: approvalKey,
      kind: 'approval',
      title,
      body: formatDecisionNotificationBody(approval.why || item.why, approval),
      route: isConversationApproval(approval)
        ? '/chat'
        : `/today?approval=${encodeURIComponent(approval.id)}`,
      actions: [{ kind: 'open', label: t('notify.actionOpen') }],
      approvalId: approval.id,
    });
  }

  private emitReminder(item: NeedsYouItem): void {
    const key = reminderKey(item);
    if (this.notified.has(key)) return;
    this.notified.add(key);
    this.callbacks.onNotify({
      id: key,
      kind: 'reminder',
      title: t('notify.reminderTitle', { what: item.title }),
      body: item.why.trim(),
      route: '/today',
      actions: [{ kind: 'open', label: t('notify.actionOpen') }],
    });
  }

  private emitFinding(item: NeedsYouItem): void {
    const key = `ny:${item.id}`;
    if (this.notified.has(key)) return;
    this.notified.add(key);
    this.callbacks.onNotify({
      id: key,
      kind: 'finding',
      title: t('notify.findingTitle', { what: item.title }),
      body: item.why.trim(),
      route: '/today',
      actions: [{ kind: 'open', label: t('notify.actionOpen') }],
    });
  }

  private emitQuestion(item: NeedsYouItem): void {
    const itemKey = `ny:${item.id}`;
    if (this.notified.has(itemKey)) return;
    this.notified.add(itemKey);

    const title = item.title
      ? t('notify.decisionTitle', { what: item.title })
      : t('notify.decisionFallback');
    this.callbacks.onNotify({
      id: itemKey,
      kind: 'question',
      title,
      body: formatDecisionNotificationBody(item.why),
      route: '/today',
      actions: [{ kind: 'open', label: t('notify.actionOpen') }],
    });
  }
}

export interface DaemonEventWatcherOptions {
  baseUrl: string;
  token: string;
  callbacks: EventWatcherCallbacks;
  retryMs?: number;
}

/**
 * Long-lived main-process SSE client using Node 24's built-in `fetch` streaming body.
 * Automatically hydrates on start and reconnects with `Last-Event-ID` if the stream drops.
 */
export class DaemonEventWatcher {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly tracker: NotificationTracker;
  private readonly retryMs: number;
  private stopped = false;
  private controller: AbortController | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSeq = 0;

  constructor(options: DaemonEventWatcherOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.tracker = new NotificationTracker(options.callbacks);
    this.retryMs = options.retryMs ?? 3_000;
  }

  get needsYouCount(): number {
    return this.tracker.needsYouCount;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.controller?.abort();
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), this.retryMs);
    this.retryTimer.unref();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const [nyRes, appRes] = await Promise.all([
        fetch(`${this.baseUrl}/api/needs-you`, {
          headers: this.headers(),
          signal: controller.signal,
        }),
        fetch(`${this.baseUrl}/api/approvals`, {
          headers: this.headers(),
          signal: controller.signal,
        }),
      ]);
      if (!nyRes.ok || !appRes.ok) {
        this.scheduleReconnect();
        return;
      }
      const seqHeader = nyRes.headers.get('event-seq');
      if (seqHeader && /^\d+$/.test(seqHeader)) {
        this.lastSeq = Number(seqHeader);
      }
      const [items, approvals] = (await Promise.all([nyRes.json(), appRes.json()])) as [
        NeedsYouItem[],
        Approval[],
      ];
      this.tracker.hydrate(items, approvals);

      const streamRes = await fetch(`${this.baseUrl}/api/events?after=${this.lastSeq}`, {
        headers: this.headers({
          accept: 'text/event-stream',
          ...(this.lastSeq > 0 ? { 'last-event-id': String(this.lastSeq) } : {}),
        }),
        signal: controller.signal,
      });
      if (!streamRes.ok || !streamRes.body) {
        this.scheduleReconnect();
        return;
      }

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';
      let dataLines: string[] = [];

      const flush = () => {
        const data = dataLines.join('\n');
        const name = eventName;
        eventName = 'message';
        dataLines = [];
        if (!data) return;
        if (name === 'reset') {
          controller.abort();
          return;
        }
        if (name !== 'message') return;
        try {
          const parsed = JSON.parse(data) as Event;
          if (typeof parsed.seq === 'number' && parsed.seq > this.lastSeq) {
            this.lastSeq = parsed.seq;
          }
          this.tracker.applyEvent(parsed);
        } catch {
          // Ignore malformed keep-alives or partial chunks.
        }
      };

      while (!this.stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const rawLine = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (rawLine === '') {
            flush();
          } else if (rawLine.startsWith('event:')) {
            eventName = rawLine.slice(6).trim();
          } else if (rawLine.startsWith('data:')) {
            dataLines.push(rawLine.slice(5).trimStart());
          } else if (rawLine.startsWith('id:')) {
            const idStr = rawLine.slice(3).trim();
            if (/^\d+$/.test(idStr)) this.lastSeq = Number(idStr);
          }
          idx = buffer.indexOf('\n');
        }
      }
    } catch {
      // Connection dropped or aborted; reconnect unless stopped.
    }
    this.scheduleReconnect();
  }
}
