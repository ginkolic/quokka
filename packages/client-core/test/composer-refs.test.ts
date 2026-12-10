import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  detectComposerTrigger,
  filterProjectCandidates,
  filterSkillCandidates,
  formatProjectFolderSummary,
  stripComposerTrigger,
  suggestProjectNameFromPath,
  toNewChatMessageRefs,
} from '../src/composer-refs.ts';

test('detectComposerTrigger fires at start, after whitespace, and after CJK, while ignoring emails and URLs', () => {
  assert.deepEqual(detectComposerTrigger('@', 1), {
    kind: 'project',
    query: '',
    start: 0,
    end: 1,
  });
  assert.deepEqual(detectComposerTrigger('帮我看看@电商', 7), {
    kind: 'project',
    query: '电商',
    start: 4,
    end: 7,
  });
  assert.deepEqual(detectComposerTrigger('用/code', 6), {
    kind: 'skill',
    query: 'code',
    start: 1,
    end: 6,
  });
  assert.deepEqual(detectComposerTrigger('hello /rev', 10), {
    kind: 'skill',
    query: 'rev',
    start: 6,
    end: 10,
  });
  assert.equal(detectComposerTrigger('alice@example.com', 17), undefined);
  assert.equal(detectComposerTrigger('https://example.com/path', 24), undefined);
  assert.equal(detectComposerTrigger('src/app/chat.tsx', 16), undefined);
});

test('stripComposerTrigger removes only the trigger token and preserves surrounding text', () => {
  const trigger = detectComposerTrigger('帮我看看@电商 的代码', 7)!;
  assert.deepEqual(stripComposerTrigger('帮我看看@电商 的代码', trigger), {
    text: '帮我看看 的代码',
    caret: 4,
  });
});

test('toNewChatMessageRefs normalizes project/repo and caps skills at 3', () => {
  assert.equal(toNewChatMessageRefs(undefined), undefined);
  assert.equal(toNewChatMessageRefs({}), undefined);
  assert.deepEqual(
    toNewChatMessageRefs({
      project: { kind: 'project', id: 'p1', name: '电商' },
      skills: [
        { id: 's1', name: 's1' },
        { id: 's2', name: 's2' },
        { id: 's1', name: 's1' },
        { id: 's3', name: 's3' },
        { id: 's4', name: 's4' },
      ],
    }),
    { projectId: 'p1', skillIds: ['s1', 's2', 's3'] },
  );
  assert.deepEqual(
    toNewChatMessageRefs({
      project: { kind: 'repository', id: 'acme/web', name: 'acme/web' },
    }),
    { repository: 'acme/web' },
  );
});

test('filterProjectCandidates and filterSkillCandidates filter cleanly', () => {
  const projects = [
    {
      id: 'p1',
      name: '电商前后端',
      repositories: [
        {
          source: 'local' as const,
          ref: 'shop-web',
          readonly: false,
          mode: 'git-worktree' as const,
        },
        { source: 'local' as const, ref: 'docs', readonly: false, mode: 'read-write' as const },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  assert.match(formatProjectFolderSummary(projects[0]!), /2 个文件夹/);
  const matched = filterProjectCandidates(projects, ['acme/quokka', 'acme/shop-sdk'], 'shop');
  assert.equal(matched.projects.length, 1);
  assert.equal(matched.repositories.length, 1);
  assert.equal(matched.repositories[0]!.id, 'acme/shop-sdk');

  const skills = [
    {
      id: 'code-review',
      slug: 'code-review',
      name: 'code-review',
      description: 'Review PR changes',
      origin: 'managed' as const,
      enabled: true,
      hasScripts: false,
      scriptFiles: [],
      files: ['SKILL.md'],
    },
    {
      id: 'disabled-skill',
      slug: 'disabled-skill',
      name: 'disabled-skill',
      description: 'Review hidden',
      origin: 'managed' as const,
      enabled: false,
      hasScripts: false,
      scriptFiles: [],
      files: ['SKILL.md'],
    },
  ];
  const filteredSkills = filterSkillCandidates(skills, 'review');
  assert.deepEqual(
    filteredSkills.map((s) => s.id),
    ['code-review'],
  );
});

test('suggestProjectNameFromPath derives unique project names from folder paths', () => {
  assert.equal(suggestProjectNameFromPath('D:\\work\\quokka\\', []), 'quokka');
  assert.equal(suggestProjectNameFromPath('/Users/me/quokka', ['quokka']), 'quokka-2');
  assert.equal(suggestProjectNameFromPath('/Users/me/quokka', ['quokka', 'quokka-2']), 'quokka-3');
});
