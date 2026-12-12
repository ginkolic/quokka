import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Ledger } from '../src/platform/ledger.ts';
import { TaskSchedule } from '../src/tasks/schedule.ts';
import type { TaskAttachmentInput } from '../src/tasks/workspace.ts';
import { tempDir } from './helpers.ts';

function setup(t: TestContext) {
  const ledger = Ledger.open(join(tempDir(t), 'ledger.sqlite'));
  t.after(() => ledger.close());
  const newTask = () =>
    ledger.tasks.create({ title: 'Fix', goal: 'Fix it.', runtime: 'agy', repository: '' }).id;
  return { ledger, schedule: new TaskSchedule(ledger.tasks), newTask };
}

const file = (name: string): TaskAttachmentInput => ({
  filename: name,
  mimeType: 'text/plain',
  bytes: Buffer.from(name),
});

test('interrupts run before the queue, and each runs once in the order it was given', (t) => {
  const { schedule, newTask } = setup(t);
  const id = newTask();
  const inbox = schedule.open(id);
  schedule.queue(id, 'queued 1');
  schedule.queue(id, 'queued 2');
  inbox.interrupt('now 1');
  inbox.interrupt('now 2');

  const order = [];
  for (let item = inbox.next(); item; item = inbox.next())
    order.push([item.text, item.interrupting]);
  // Two instructions queued in the same millisecond have no order between them.
  assert.deepEqual(order.slice(0, 2), [
    ['now 1', true],
    ['now 2', true],
  ]);
  assert.deepEqual(order.slice(2).sort(), [
    ['queued 1', false],
    ['queued 2', false],
  ]);
});

test('a turn that was cut short takes only interrupts and leaves the queue waiting', (t) => {
  const { ledger, schedule, newTask } = setup(t);
  const id = newTask();
  const inbox = schedule.open(id);
  schedule.queue(id, 'later');
  assert.equal(inbox.interrupted, false);
  assert.equal(inbox.nextInterrupt(), undefined);
  assert.equal(ledger.tasks.queued(id).length, 1);
});

test('a queued instruction keeps its files until it runs, is promoted or is cancelled', (t) => {
  const { ledger, schedule, newTask } = setup(t);
  const id = newTask();
  const only = () => ledger.tasks.queued(id)[0]!.id;

  schedule.queue(id, 'run', [file('a.txt')]);
  assert.equal(schedule.open(id).next()?.attachments?.[0]?.filename, 'a.txt');

  schedule.queue(id, 'promote', [file('b.txt')]);
  const queueId = only();
  assert.equal(schedule.take(id, queueId)?.attachments?.[0]?.filename, 'b.txt');
  assert.equal(schedule.take(id, queueId), undefined);

  schedule.queue(id, 'cancel', [file('c.txt')]);
  const cancelled = only();
  assert.equal(schedule.cancel(id, cancelled), true);
  assert.equal(schedule.cancel(id, cancelled), false);
  assert.equal(schedule.open(id).next(), undefined);
});

test('tasks do not see each other’s instructions, and a new run starts without old interrupts', (t) => {
  const { schedule, newTask } = setup(t);
  const [one, two] = [newTask(), newTask()];
  schedule.queue(one, 'for one');
  assert.equal(schedule.open(two).next(), undefined);

  const first = schedule.open(two);
  first.interrupt('handled');
  first.interrupt('left over');
  assert.equal(first.next()?.text, 'handled');
  const second = schedule.open(two);
  assert.equal(second.interrupted, false);
  first.moveInterruptsTo(second);
  assert.equal(first.interrupted, false);
  assert.equal(second.next()?.text, 'left over');
});
