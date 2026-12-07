// Property-based tests for MCP effect classification, custom MCP SSRF blocking,
// routine scheduling/grace windows, task closure negation safety, and cleanup safety.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DynamicNextAction, Routine, RoutineSchedule } from '@quokka/protocol';
import { classifyMcpTool } from '../src/mcp/effects.ts';
import { Ledger } from '../src/platform/ledger.ts';
import { parseCustomMcpInput } from '../src/plugins/custom-mcp.ts';
import { nextRun } from '../src/routines/schedule.ts';
import { isWithinGraceWindow, Scheduler } from '../src/routines/scheduler.ts';
import {
  cleanReadonlyCaches,
  cleanWorkspaces,
  isManagedWorkspacePath,
} from '../src/tasks/cleanup.ts';
import { detectDirectNextIntent } from '../src/tasks/closure.ts';
import { arb, assertAsyncProperty, assertProperty } from './helpers/pbt.ts';

test('Property P13: classifyMcpTool enforces non-official external-write floor and camelCase confirm-floor verbs', () => {
  const toolArb = arb.record({
    verb: arb.constantFrom(
      'get',
      'list',
      'read',
      'create',
      'update',
      'delete',
      'remove',
      'destroy',
      'send',
      'publish',
      'unknownOp',
    ),
    noun: arb.constantFrom('Issue', 'Message', 'Repo', 'Secret', 'Comment', 'File'),
    style: arb.constantFrom<'snake' | 'camel' | 'kebab'>('snake', 'camel', 'kebab'),
    readOnlyHint: arb.constantFrom<boolean | undefined>(true, false, undefined),
    destructiveHint: arb.constantFrom<boolean | undefined>(true, false, undefined),
    official: arb.bool(),
  });

  assertProperty(
    'MCP classification invariants',
    toolArb,
    ({ verb, noun, style, readOnlyHint, destructiveHint, official }) => {
      const name =
        style === 'camel'
          ? `${verb}${noun}`
          : style === 'snake'
            ? `${verb}_${noun.toLowerCase()}`
            : `${verb}-${noun.toLowerCase()}`;
      const res = classifyMcpTool(
        {
          name,
          annotations: {
            ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
            ...(destructiveHint === undefined ? {} : { destructiveHint }),
          },
        },
        { official },
      );

      // 1. Non-official tools NEVER downgrade below external-write.
      if (!official) {
        assert.notEqual(res.effect, 'read-only');
        assert.notEqual(res.effect, 'local-write');
      }

      // 2. destructiveHint === true ALWAYS produces irreversible & non-reversible.
      if (destructiveHint === true) {
        assert.equal(res.effect, 'irreversible');
        assert.equal(res.reversible, false);
      }

      // 3. Delete/send/publish verbs NEVER downgrade to read-only even with readOnlyHint=true (incl. camelCase!).
      if (verb === 'delete' || verb === 'remove' || verb === 'destroy') {
        assert.equal(res.effect, 'irreversible');
      } else if (verb === 'publish' && destructiveHint !== true) {
        assert.equal(res.effect, 'public');
      } else if (verb === 'send' && destructiveHint !== true) {
        assert.equal(res.effect, 'sends-as-user');
      }
    },
    { runs: 250, seed: 1301 },
  );
});

test('Property P14: parseCustomMcpInput blocks all private/loopback/link-local/metadata IPv4, IPv6, and FQDN SSRF targets', () => {
  const ssrfUrlArb = arb.oneOf(
    // IPv4 private / loopback / CGNAT / link-local / 0.x
    arb.map(
      arb.record({
        kind: arb.int(0, 5),
        x: arb.int(0, 255),
        y: arb.int(0, 255),
        b172: arb.int(16, 31),
        b100: arb.int(64, 127),
      }),
      ({ kind, x, y, b172, b100 }) => {
        const ip =
          kind === 0
            ? `127.0.${x}.${y}`
            : kind === 1
              ? `10.${x}.${y}.1`
              : kind === 2
                ? `169.254.${x}.${y}`
                : kind === 3
                  ? `172.${b172}.${x}.${y}`
                  : kind === 4
                    ? `192.168.${x}.${y}`
                    : `100.${b100}.${x}.${y}`;
        return `https://${ip}/mcp`;
      },
    ),
    // IPv6 loopback, ULA, full fe80::/10 link-local, IPv4-mapped (hex & dotted), NAT64, 6to4
    arb.constantFrom(
      'https://[::1]/mcp',
      'https://[::]/mcp',
      'https://[fc00::1]/mcp',
      'https://[fd12:3456::1]/mcp',
      'https://[fe80::1]/mcp',
      'https://[fe81::1]/mcp',
      'https://[febf::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://[::ffff:169.254.169.254]/mcp',
      'https://[::ffff:10.0.0.1]/mcp',
      'https://[::ffff:7f00:1]/mcp',
      'https://[64:ff9b::169.254.169.254]/mcp',
      'https://[2002:7f00:0001::1]/mcp',
    ),
    // Hostname / FQDN trailing-dot / cloud metadata / non-HTTPS / userinfo
    arb.constantFrom(
      'https://localhost/mcp',
      'https://localhost./mcp',
      'https://sub.localhost./mcp',
      'https://foo.local./mcp',
      'https://metadata.google.internal/mcp',
      'https://metadata.google.internal./mcp',
      'https://metadata.goog/mcp',
      'http://example.com/mcp',
      'https://user:pass@example.com/mcp',
    ),
  );

  assertProperty(
    'parseCustomMcpInput rejects SSRF URLs',
    ssrfUrlArb,
    (url) => {
      assert.throws(
        () => parseCustomMcpInput({ name: 'Test MCP', url, auth: 'none' }, [], new Set()),
        `MUST block SSRF URL: ${url}`,
      );
    },
    { runs: 250, seed: 1401 },
  );
});

test('Property P15: nextRun is strictly monotonic and respects weekday constraints; grace windows are fail-closed', () => {
  // 15a. Daily / weekday / interval monotonicity across random timestamps over 4 years
  const scheduleArb = arb.record({
    now: arb.int(1_700_000_000_000, 1_820_000_000_000),
    kind: arb.constantFrom<'daily' | 'every'>('daily', 'every'),
    hour: arb.int(0, 23),
    minute: arb.int(0, 59),
    weekdays: arb.bool(),
    minutes: arb.int(15, 720),
  });

  assertProperty(
    'nextRun monotonicity & weekday invariant',
    scheduleArb,
    ({ now, kind, hour, minute, weekdays, minutes }) => {
      const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      const schedule: RoutineSchedule =
        kind === 'daily' ? { type: 'daily', time, weekdays } : { type: 'every', minutes };
      const next = nextRun(schedule, now);
      assert.ok(next !== undefined, 'recurring schedule must produce nextRun');
      assert.ok(next! > now, `nextRun ${next} must be strictly > ${now}`);
      if (kind === 'daily' && weekdays) {
        const day = new Date(next!).getDay();
        assert.notEqual(day, 0, 'weekday schedule must not land on Sunday');
        assert.notEqual(day, 6, 'weekday schedule must not land on Saturday');
      }
      if (kind === 'every') {
        assert.equal(next! - now, minutes * 60_000);
      }
    },
    { runs: 300, seed: 1501 },
  );

  // 15b. Fail-closed grace window boundaries
  const graceArb = arb.record({
    kind: arb.constantFrom<'check' | 'brief' | 'reminder'>('check', 'brief', 'reminder'),
    once: arb.bool(),
    delayMin: arb.int(0, 600),
  });

  assertProperty(
    'isWithinGraceWindow exact bounds',
    graceArb,
    ({ kind, once, delayMin }) => {
      // Base at 08:00 local time so +6h stays on the same local day.
      const base = new Date(2026, 5, 10, 8, 0, 0, 0).getTime();
      const now = base + delayMin * 60_000;
      const routine = {
        kind,
        schedule: once
          ? ({ type: 'once', at: new Date(base).toISOString() } as const)
          : ({ type: 'daily', time: '08:00', weekdays: false } as const),
      } as Routine;
      const ok = isWithinGraceWindow(routine, base, now);
      if (kind === 'check') assert.equal(ok, delayMin <= 10);
      else if (kind === 'reminder' && once) assert.equal(ok, true);
      else if (kind === 'reminder') assert.equal(ok, delayMin <= 60);
      else if (kind === 'brief') assert.equal(ok, delayMin <= 360);
    },
    { runs: 200, seed: 1502 },
  );
});

test('Property P16: RoutineScheduler busy-postpone never defeats grace window and runNow keeps future one-off slot', async () => {
  const ledger = Ledger.open(':memory:');
  try {
    const t0 = new Date(2026, 5, 10, 9, 0, 0, 0).getTime();
    const check = ledger.routines.create(
      {
        kind: 'check',
        title: 'CI check',
        text: 'Check CI',
        schedule: { type: 'daily', time: '09:00', weekdays: false },
      },
      t0 - 60_000,
    );

    let ranCount = 0;
    let busy = true;
    const scheduler = new Scheduler({
      ledger,
      runCheck: async () => {
        if (busy) return 'busy';
        ranCount++;
        return { status: 'done', result: 'ok' };
      },
    });

    // Repeated busy retries at +2m, +4m, +6m, +8m, +10m...
    for (let m = 2; m <= 10; m += 2) {
      await scheduler.tick(t0 + m * 60_000);
    }
    // Now at +12m (> 10m grace window from original 09:00), assistant becomes idle: MUST record missed, NOT run!
    busy = false;
    await scheduler.tick(t0 + 12 * 60_000);
    assert.equal(ranCount, 0, 'busy-postpone must NOT extend check past original 10m grace window');
    assert.equal(ledger.routines.get(check.id)?.lastStatus, 'missed');

    // Manual runNow on a future one-off reminder must preserve its future scheduled slot.
    const futureAt = Date.now() + 24 * 60 * 60_000;
    const rem = ledger.routines.create({
      kind: 'reminder',
      title: 'Tomorrow reminder',
      text: 'Ping me tomorrow',
      schedule: { type: 'once', at: new Date(futureAt).toISOString() },
    });
    await scheduler.runNow(rem.id);
    const afterManual = ledger.routines.get(rem.id)!;
    assert.equal(
      afterManual.enabled,
      true,
      'manual runNow must not disable future one-off reminder',
    );
    assert.ok(afterManual.nextRunAt, 'manual runNow must preserve future one-off nextRunAt');
  } finally {
    ledger.close();
  }
});

test('Property P17: detectDirectNextIntent always respects negations and avoids short substring false positives', () => {
  const pushAction: DynamicNextAction = {
    id: 'push',
    label: '推送分支',
    summary: 'Push task branch',
    executor: 'tool',
    instruction: 'Push the task branch to origin',
    toolRef: 'task.push',
  };

  const negatedPushArb = arb.record({
    prefix: arb.constantFrom('Fix the bug, ', 'Implement feature and ', '修好这个 bug，', ''),
    neg: arb.constantFrom(
      'do not push',
      'do not git push',
      "don't push",
      "don't git push",
      'never push',
      'never git push',
      'without push',
      '不要推送',
      '别 push',
      '不要 git push',
      '先不推送',
      '暂不推上去',
    ),
    suffix: arb.constantFrom('', ' the branch', ' to origin', '，我自己来'),
  });

  assertProperty(
    'negated push intent always returns false',
    negatedPushArb,
    ({ prefix, neg, suffix }) => {
      assert.equal(detectDirectNextIntent(`${prefix}${neg}${suffix}`, pushAction), false);
    },
    { runs: 150, seed: 1701 },
  );

  // Short ASCII hints like "in" or "to" must never falsely match arbitrary chained prompts.
  const shortHintAction: DynamicNextAction = {
    id: 'custom',
    label: 'Run custom',
    summary: 'Custom step',
    executor: 'assistant',
    instruction: 'Run custom step',
    capabilityHint: 'in',
  };
  assert.equal(
    detectDirectNextIntent('Fix bug in app and then update docs', shortHintAction),
    false,
  );
});

test('Property P18: cleanup NEVER deletes user-owned dirs or watching/pending-next readonly tasks; mandate is immutable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'quokka-pbt-clean-'));
  const ledger = Ledger.open(':memory:');
  try {
    const managedRoot = join(root, 'state', 'workspaces');
    const userOwnedWorkspaces = join(root, 'user', 'workspaces', 'my-app');
    mkdirSync(managedRoot, { recursive: true });
    mkdirSync(userOwnedWorkspaces, { recursive: true });
    writeFileSync(join(userOwnedWorkspaces, 'important.txt'), 'DO NOT DELETE');

    assert.equal(isManagedWorkspacePath(userOwnedWorkspaces, managedRoot), false);

    // 1. User-owned ~/workspaces/my-app must survive cleanWorkspaces when workspacesRoot is passed.
    const oldMs = Date.now() - 30 * 24 * 60 * 60_000;
    const tUser = ledger.tasks.create(
      {
        title: 'User dir task',
        goal: 'Edit user folder',
        runtime: 'builtin',
        mandate: 'workspace-write',
        repository: '',
      },
      oldMs,
    );
    ledger.tasks.update(tUser.id, { status: 'done', workspace: userOwnedWorkspaces }, oldMs);
    await cleanWorkspaces(ledger, { keepMs: 1000, workspacesRoot: managedRoot });
    assert.equal(existsSync(join(userOwnedWorkspaces, 'important.txt')), true);

    // 2. Readonly task in `watching` closure must survive cleanReadonlyCaches.
    const watchWs = join(managedRoot, 'watch-ro');
    mkdirSync(watchWs, { recursive: true });
    const tWatch = ledger.tasks.create(
      {
        title: 'Watching readonly',
        goal: 'Watch external status',
        runtime: 'builtin',
        mandate: 'readonly-compute',
        repository: '',
      },
      oldMs,
    );
    ledger.tasks.update(
      tWatch.id,
      {
        status: 'done',
        workspace: watchWs,
        closure: {
          stage: 'watching',
          headline: 'Waiting on CI',
          nextActions: [],
          updatedAt: new Date(oldMs).toISOString(),
        },
      },
      oldMs,
    );
    await cleanReadonlyCaches(ledger, { keepMs: 1000, workspacesRoot: managedRoot });
    assert.equal(
      existsSync(watchWs),
      true,
      'watching readonly task workspace must NOT be reclaimed',
    );
    assert.equal(ledger.tasks.get(tWatch.id)?.mandate, 'readonly-compute');
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
