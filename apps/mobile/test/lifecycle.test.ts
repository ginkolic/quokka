import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBackgroundLifecycle, createOfflineBannerGate } from '../src/lib/lifecycle.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('createBackgroundLifecycle ignores transient inactive states and keeps short background live', async () => {
  const calls: string[] = [];
  let clock = 1000;
  const lc = createBackgroundLifecycle({
    graceMs: 40,
    now: () => clock,
    isLive: () => true,
    onPause: () => calls.push('pause'),
    onResume: () => calls.push('resume'),
  });

  // iOS Notification Center / permission sheet: active -> inactive -> active
  lc.handleAppState('inactive');
  await wait(55);
  lc.handleAppState('active');
  assert.deepEqual(calls, []);

  // Brief switch away and back within the grace window: zero interruption
  lc.handleAppState('background');
  clock += 15;
  await wait(15);
  lc.handleAppState('active');
  await wait(45);
  assert.deepEqual(calls, []);

  lc.dispose();
});

test('createBackgroundLifecycle pauses after grace period and resumes when returning to active', async () => {
  const calls: string[] = [];
  let clock = 1000;
  const lc = createBackgroundLifecycle({
    graceMs: 25,
    now: () => clock,
    isLive: () => true,
    onPause: () => calls.push('pause'),
    onResume: () => calls.push('resume'),
  });

  lc.handleAppState('background');
  assert.deepEqual(calls, []);
  await wait(45);
  assert.deepEqual(calls, ['pause']);

  // Duplicate background events while already paused are no-ops
  lc.handleAppState('background');
  assert.deepEqual(calls, ['pause']);

  clock += 60_000;
  lc.handleAppState('active');
  assert.deepEqual(calls, ['pause', 'resume']);

  lc.dispose();
});

test('createBackgroundLifecycle recycles stale connection when OS freezes JS past graceMs or socket drops', () => {
  const calls: string[] = [];
  let clock = 1000;
  let live = true;
  const lc = createBackgroundLifecycle({
    graceMs: 5000,
    now: () => clock,
    isLive: () => live,
    onPause: () => calls.push('pause'),
    onResume: () => calls.push('resume'),
  });

  // Simulate OS freezing JS before the 5000ms timer fires; user returns after 60s
  lc.handleAppState('background');
  clock += 60_000;
  lc.handleAppState('active');
  assert.deepEqual(calls, ['pause', 'resume']);

  // Simulate network drop during a short (< graceMs) background trip
  calls.length = 0;
  lc.handleAppState('background');
  clock += 1000;
  live = false;
  lc.handleAppState('active');
  assert.deepEqual(calls, ['pause', 'resume']);

  lc.dispose();
});

test('createBackgroundLifecycle dispose cancels pending grace timer', async () => {
  const calls: string[] = [];
  const lc = createBackgroundLifecycle({
    graceMs: 20,
    onPause: () => calls.push('pause'),
    onResume: () => calls.push('resume'),
  });

  lc.handleAppState('background');
  lc.dispose();
  await wait(35);
  assert.deepEqual(calls, []);
});

test('createOfflineBannerGate suppresses fast reconnect flashes and only counts down in foreground', async () => {
  const changes: boolean[] = [];
  const gate = createOfflineBannerGate({
    delayMs: 30,
    onChange: (v) => changes.push(v),
  });

  // Quick reconnect in foreground (< 30ms) never flashes the banner
  gate.update('reconnecting', true);
  await wait(10);
  gate.update('live', true);
  await wait(35);
  assert.deepEqual(changes, []);

  // Reconnecting while in background never starts the banner timer
  gate.update('reconnecting', false);
  await wait(45);
  assert.deepEqual(changes, []);

  // Returning to foreground starts a fresh quiet window; fast resume still does not flash
  gate.update('reconnecting', true);
  await wait(10);
  gate.update('live', true);
  await wait(35);
  assert.deepEqual(changes, []);

  // Genuine outage in foreground surfaces banner after delayMs and clears immediately on live
  gate.update('reconnecting', true);
  await wait(45);
  assert.deepEqual(changes, [true]);
  gate.update('reconnecting', true);
  assert.deepEqual(changes, [true]);

  // Going to background hides the banner so next foreground resume starts clean
  gate.update('reconnecting', false);
  assert.deepEqual(changes, [true, false]);

  gate.dispose();
});
