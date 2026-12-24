// The daily brief (PRODUCT 3.3): what is waiting on the user, how tasks went, today's reminders and
// routines that failed, since the last brief. Put together from the ledger by the product, in
// Markdown, rather than by a model: it costs nothing, works without a model set up, and no outside
// text can steer it.
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';

const LIST_MAX = 8;
const cut = (text: string, max = 80) => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};
/** Outside text never becomes Markdown that does something: no links, no emphasis, no HTML. */
const plain = (text: string) => cut(text).replace(/[\\`*_[\]()<>#!|~]/g, (c) => `\\${c}`);

const pad = (n: number) => String(n).padStart(2, '0');
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export interface Brief {
  /** The brief in Markdown. */
  text: string;
  /** One line for Needs you. */
  summary: string;
}

export function composeBrief(ledger: Ledger, since: number, now = Date.now()): Brief {
  const sections: string[] = [];

  const waiting = ledger.needsYou.list().filter((item) => !item.id.startsWith('routine:'));
  const fresh = waiting.filter((item) => Date.parse(item.createdAt) > since);
  if (waiting.length > 0) {
    const lines = (fresh.length > 0 ? fresh : waiting)
      .slice(0, LIST_MAX)
      .map((item) => `- ${plain(item.title)} — ${plain(item.why)}`);
    const more = (fresh.length > 0 ? fresh : waiting).length - LIST_MAX;
    sections.push(
      [
        `**${t('routine.brief.needsYou', { count: waiting.length, fresh: fresh.length })}**`,
        ...lines,
        ...(more > 0 ? [`- ${t('routine.brief.more', { count: more })}`] : []),
      ].join('\n'),
    );
  }

  const tasks = ledger.tasks.list();
  const running = tasks.filter((task) => ['queued', 'running', 'waiting'].includes(task.status));
  const ended = tasks.filter(
    (task) =>
      ['done', 'failed', 'stopped'].includes(task.status) && Date.parse(task.updatedAt) > since,
  );
  if (running.length + ended.length > 0) {
    const status = (s: string) => t(`task.status.${s}` as 'task.status.done');
    sections.push(
      [
        `**${t('routine.brief.tasks')}**`,
        ...[...running, ...ended]
          .slice(0, LIST_MAX)
          .map(
            (task) =>
              `- ${status(task.status)}：${plain(task.title)}` +
              (task.status === 'failed' && task.error ? ` — ${plain(task.error)}` : '') +
              (task.status !== 'done' && task.status !== 'failed' && task.currentStep
                ? ` — ${plain(task.currentStep)}`
                : ''),
          ),
      ].join('\n'),
    );
  }

  const endOfDay = new Date(now);
  endOfDay.setHours(23, 59, 59, 999);
  const routines = ledger.routines.list();
  const reminders = routines.filter(
    (r) =>
      r.kind === 'reminder' &&
      r.enabled &&
      r.nextRunAt !== undefined &&
      Date.parse(r.nextRunAt) <= endOfDay.getTime(),
  );
  if (reminders.length > 0)
    sections.push(
      [
        `**${t('routine.brief.reminders')}**`,
        ...reminders.map((r) => `- ${clock(Date.parse(r.nextRunAt!))} ${plain(r.text)}`),
      ].join('\n'),
    );

  const failed = routines.filter(
    (r) =>
      r.lastStatus === 'failed' && r.lastRunAt !== undefined && Date.parse(r.lastRunAt) > since,
  );
  if (failed.length > 0)
    sections.push(
      [
        `**${t('routine.brief.failed')}**`,
        ...failed.map((r) => `- ${plain(r.title)}：${plain(r.lastResult ?? '')}`),
      ].join('\n'),
    );

  // Deterministically fold queued low-priority proactive digests (ARCHITECTURE 10, PRODUCT 3.3).
  // Every title and summary passes through `plain()` so external text can never inject Markdown.
  const digests = ledger.proactivity.outbox.listQueuedDigests(now, LIST_MAX);
  if (digests.length > 0) {
    ledger.proactivity.outbox.markDigested(
      digests.map((d) => d.id),
      now,
    );
    sections.push(
      [
        `**${t('routine.brief.proactiveDigest')}**`,
        ...digests.map((d) => `- ${plain(d.title)} — ${plain(d.summary)}`),
      ].join('\n'),
    );
  }

  const done = ended.filter((task) => task.status === 'done').length;
  const failedTasks = ended.filter((task) => task.status === 'failed').length;
  return {
    text: sections.length > 0 ? sections.join('\n\n') : t('routine.brief.quiet'),
    summary: t('routine.brief.summary', {
      waiting: waiting.length,
      done,
      failed: failedTasks,
    }),
  };
}
