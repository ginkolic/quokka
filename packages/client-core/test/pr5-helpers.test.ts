import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Approval, AssistantState, ChatMessage, NeedsYouItem, Task } from '@quokka/protocol';
import {
  buildSaveTaskAsRoutinePrompt,
  canFilterNeedsYou,
  classifyRichTextFile,
  createWatcher,
  filterNeedsYouCollections,
  formatJsonPreview,
  parseDelimitedTable,
  type EventSourceLike,
  type NeedsYouState,
} from '../src/index.ts';

class FakeEventSource implements EventSourceLike {
  readyState = 1;
  onopen: ((this: never, ev: unknown) => unknown) | null = null;
  onmessage: ((this: never, ev: { data: string }) => unknown) | null = null;
  onerror: ((this: never, ev: unknown) => unknown) | null = null;
  private listeners = new Map<string, ((ev: { data: string }) => void)[]>();
  constructor(_url: string) {
    queueMicrotask(() => this.onopen?.call(undefined as never, {}));
  }
  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  close(): void {
    this.readyState = 2;
  }
}

function makeMessage(id: number): ChatMessage {
  return {
    id,
    at: new Date(1_700_000_000_000 + id * 1000).toISOString(),
    role: id % 2 === 1 ? 'user' : 'assistant',
    text: `message-${id}`,
  };
}

test('createWatcher.loadOlderMessages pages earlier conversation history and dedupes concurrent calls', async () => {
  const seenUrls: string[] = [];
  const pages: Record<string, AssistantState> = {
    '/api/assistant': {
      runtime: 'pi · test',
      replying: false,
      messages: [makeMessage(11), makeMessage(12)],
      hasMore: true,
    },
    '/api/assistant?before=11&limit=100': {
      runtime: 'pi · test',
      replying: false,
      messages: [makeMessage(9), makeMessage(10)],
      hasMore: true,
    },
    '/api/assistant?before=9&limit=100': {
      runtime: 'pi · test',
      replying: false,
      messages: [makeMessage(8)],
      hasMore: false,
    },
  };

  let latest: NeedsYouState | undefined;
  const watcher = createWatcher({
    base: '/api',
    EventSource: FakeEventSource,
    heartbeatTimeoutMs: 0,
    fetch: async (url) => {
      seenUrls.push(url);
      if (url === '/api/needs-you') {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'event-seq' ? '5' : null) },
          json: async () => [],
        };
      }
      if (url in pages) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => pages[url],
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => (url === '/api/settings' ? {} : []),
      };
    },
    onChange: (state) => {
      latest = state;
    },
  });

  // Wait for initial sync()
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(
    latest?.assistant?.messages.map((m) => m.id),
    [11, 12],
  );
  assert.equal(latest?.assistant?.hasMore, true);

  // Concurrent calls share one network request
  const [r1, r2] = await Promise.all([watcher.loadOlderMessages(), watcher.loadOlderMessages()]);
  assert.deepEqual(r1, { ok: true, loaded: 2, hasMore: true });
  assert.deepEqual(r2, { ok: true, loaded: 2, hasMore: true });
  assert.equal(seenUrls.filter((u) => u === '/api/assistant?before=11&limit=100').length, 1);
  assert.deepEqual(
    latest?.assistant?.messages.map((m) => m.id),
    [9, 10, 11, 12],
  );

  // Final page flips hasMore to false
  const r3 = await watcher.loadOlderMessages();
  assert.deepEqual(r3, { ok: true, loaded: 1, hasMore: false });
  assert.deepEqual(
    latest?.assistant?.messages.map((m) => m.id),
    [8, 9, 10, 11, 12],
  );
  assert.equal(latest?.assistant?.hasMore, false);

  // Subsequent call is a zero-network no-op
  const beforeCount = seenUrls.length;
  const r4 = await watcher.loadOlderMessages();
  assert.deepEqual(r4, { ok: true, loaded: 0, hasMore: false });
  assert.equal(seenUrls.length, beforeCount);

  watcher.stop();
});

test('parseDelimitedTable parses RFC-4180 CSV/TSV with quotes, escaped quotes, embedded newlines, BOM and truncation', () => {
  const csv = [
    '\uFEFFname,note,score',
    '"Alice, Jr.","Said ""hi""\nline2",98',
    'Bob,short',
    'Carol,ok,85',
  ].join('\r\n');
  const parsed = parseDelimitedTable(csv, ',', 2);
  assert.ok(parsed);
  assert.deepEqual(parsed.headers, ['name', 'note', 'score']);
  assert.equal(parsed.columnCount, 3);
  assert.equal(parsed.totalRows, 3);
  assert.equal(parsed.truncated, true);
  assert.deepEqual(parsed.rows, [
    ['Alice, Jr.', 'Said "hi"\nline2', '98'],
    ['Bob', 'short', ''],
  ]);

  const tsv = 'col1\tcol2\n10\t20\n';
  const parsedTsv = parseDelimitedTable(tsv, '\t');
  assert.ok(parsedTsv);
  assert.deepEqual(parsedTsv.headers, ['col1', 'col2']);
  assert.deepEqual(parsedTsv.rows, [['10', '20']]);
  assert.equal(parseDelimitedTable('   \n  '), undefined);
});

test('formatJsonPreview and classifyRichTextFile classify and format files safely', () => {
  assert.equal(classifyRichTextFile('README.md'), 'markdown');
  assert.equal(classifyRichTextFile('metrics/report.CSV'), 'csv');
  assert.equal(classifyRichTextFile('data/export.tsv'), 'tsv');
  assert.equal(classifyRichTextFile('package.json'), 'json');
  assert.equal(classifyRichTextFile('apps/web/src/app.tsx'), 'code');
  assert.equal(classifyRichTextFile('notes.txt'), 'plain');
  assert.equal(classifyRichTextFile('Dockerfile'), 'plain');

  const compact = '{"a":1,"b":[true,null]}';
  const pretty = formatJsonPreview(compact);
  assert.equal(pretty.valid, true);
  assert.equal(pretty.changed, true);
  assert.equal(pretty.formatted, '{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');

  const alreadyPretty = formatJsonPreview(pretty.formatted);
  assert.equal(alreadyPretty.valid, true);
  assert.equal(alreadyPretty.changed, false);

  const broken = '{"a": 1,';
  const failed = formatJsonPreview(broken);
  assert.equal(failed.valid, false);
  assert.equal(failed.changed, false);
  assert.equal(failed.formatted, broken);
});

test('Needs You triage filter helpers and Save Task as Routine prompt builder behave consistently', () => {
  const approval = { id: 'a1' } as Approval;
  const eventItem = { id: 'e1' } as NeedsYouItem;

  assert.equal(canFilterNeedsYou([approval], [eventItem]), true);
  assert.equal(canFilterNeedsYou([approval], []), false);
  assert.equal(canFilterNeedsYou([], [eventItem]), false);

  assert.deepEqual(
    filterNeedsYouCollections({
      filter: 'approvals',
      waitingApprovals: [approval],
      eventItems: [eventItem],
    }),
    { waitingApprovals: [approval], eventItems: [] },
  );
  assert.deepEqual(
    filterNeedsYouCollections({
      filter: 'events',
      waitingApprovals: [approval],
      eventItems: [eventItem],
    }),
    { waitingApprovals: [], eventItems: [eventItem] },
  );
  assert.deepEqual(
    filterNeedsYouCollections({
      filter: 'all',
      waitingApprovals: [approval],
      eventItems: [eventItem],
    }),
    { waitingApprovals: [approval], eventItems: [eventItem] },
  );

  const repoTask: Pick<Task, 'title' | 'goal' | 'repository' | 'project'> = {
    title: '巡检慢查询日志',
    goal: '检查本周慢查询并输出优化建议',
    repository: 'acme/api',
  };
  const withRepo = buildSaveTaskAsRoutinePrompt(repoTask);
  assert.match(withRepo, /acme\/api/);
  assert.match(withRepo, /巡检慢查询日志/);
  assert.match(withRepo, /检查本周慢查询并输出优化建议/);

  const standalone = buildSaveTaskAsRoutinePrompt({
    title: '每周竞品摘要',
    goal: '整理最新竞品动态',
  });
  assert.match(standalone, /每周竞品摘要/);
  assert.match(standalone, /整理最新竞品动态/);
});
