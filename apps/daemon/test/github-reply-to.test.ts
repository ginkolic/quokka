import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginContext } from '@quokka/plugin-sdk';
import { githubPlugin, readReplyTarget, threadTargetFor, type RunGh } from '@quokka/plugin-github';
import { redact } from '../src/shared/redact.ts';

function stubPluginContext(run: RunGh): PluginContext {
  return {
    manifest: githubPlugin().manifest,
    items: {
      reconcile: () => {},
      get: (id) =>
        id === 'github:118'
          ? {
              id: 'github:118',
              kind: 'event',
              title: '#118',
              why: '提到了你',
              createdAt: '2026-12-01T08:00:00Z',
              source: 'github',
              repository: 'acme/web',
              url: 'https://github.com/acme/web/issues/118',
            }
          : undefined,
      act: () => {
        throw new Error('unused');
      },
    },
    config: () => undefined,
    storage: { get: () => undefined, set: () => {} },
    binding: { bound: () => undefined, claim: () => false },
    conversation: {
      send: async () => {
        throw new Error('unused');
      },
      subscribe: () => () => {},
    },
    approvals: {
      get: () => undefined,
      decide: () => {
        throw new Error('unused');
      },
    },
    appLink: () => undefined,
    run: async (_program, args) => run(args),
    startRepoTask: () => {
      throw new Error('unused');
    },
    redact,
    warn: () => {},
  };
}

test('reply_on_github populates replyTo from the latest comment with author and url', async () => {
  const run: RunGh = async (args) => {
    if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') {
      return JSON.stringify([
        {
          body: 'Earlier comment',
          user: { login: 'first' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-1',
        },
        {
          body: '升级到 v2.3 以后还会出现吗？',
          user: { login: 'carol' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-2',
        },
      ]);
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };

  const plugin = githubPlugin({ poll: false, run });
  const tools = plugin.activate(stubPluginContext(run)).tools ?? [];
  const replyTool = tools.find((tool) => tool.name === 'reply_on_github')!;
  const plan = await replyTool.plan({
    itemId: 'github:118',
    body: '谢谢反馈，v2.3 已修复。',
  });

  assert.deepEqual(plan.op.replyTo, {
    author: 'carol',
    text: '升级到 v2.3 以后还会出现吗？',
    url: 'https://github.com/acme/web/issues/118#issuecomment-2',
  });
});

test('readReplyTarget omits author when absent, falls back to issue body, and truncates to 2000 chars with redaction', async () => {
  // Comment without author and over 2000 chars containing a secret token.
  const longComment = `secret ghp_123456789012345678901234567890123456 ${'文'.repeat(2500)}`;
  const longReply = await readReplyTarget(
    async (args) => {
      if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') {
        return JSON.stringify([{ body: longComment }]);
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    },
    threadTargetFor('acme/web', 118),
    redact,
  );
  assert.ok(longReply);
  assert.equal(longReply.author, undefined);
  assert.equal(longReply.text.includes('ghp_123456'), false);
  assert.ok(longReply.text.length <= 2000);
  assert.ok(longReply.text.endsWith('…'));

  // No comments -> falls back to issue opening body.
  const openingReply = await readReplyTarget(
    async (args) => {
      if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') return '[]';
      if (args[1] === 'repos/acme/web/issues/118') {
        return JSON.stringify({
          title: 'Bug in v2.2',
          body: '登录页在窄屏下错位',
          user: { login: 'dana' },
          html_url: 'https://github.com/acme/web/issues/118',
        });
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    },
    threadTargetFor('acme/web', 118),
    redact,
  );
  assert.deepEqual(openingReply, {
    author: 'dana',
    text: '登录页在窄屏下错位',
    url: 'https://github.com/acme/web/issues/118',
  });

  // GitHub fetch failure -> gracefully omits replyTo instead of failing plan().
  const plugin = githubPlugin({
    poll: false,
    run: async () => {
      throw new Error('network down');
    },
  });
  const replyTool = plugin
    .activate(
      stubPluginContext(async () => {
        throw new Error('network down');
      }),
    )
    .tools?.find((tool) => tool.name === 'reply_on_github')!;
  const plan = await replyTool.plan({
    repository: 'acme/web',
    number: 118,
    body: '收到。',
  });
  assert.equal(plan.op.replyTo, undefined);
});

test('readReplyTarget skips self-authored comments and picks the latest comment from someone else', async () => {
  const run: RunGh = async (args) => {
    if (args.join(' ') === 'api user --jq .login') return 'Alice\n';
    if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') {
      return JSON.stringify([
        {
          body: 'Earlier comment from Bob',
          user: { login: 'bob' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-1',
        },
        {
          body: '这个问题在 v2.3 还有复现吗？',
          user: { login: 'carol' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-2',
        },
        {
          body: '我刚修了一版，稍等发出来',
          user: { login: 'alice' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-3',
        },
      ]);
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  const replyTo = await readReplyTarget(run, threadTargetFor('acme/web', 118), redact);
  assert.deepEqual(replyTo, {
    author: 'carol',
    text: '这个问题在 v2.3 还有复现吗？',
    url: 'https://github.com/acme/web/issues/118#issuecomment-2',
  });
});

test('readReplyTarget falls back to opening post when all comments are self-authored', async () => {
  const run: RunGh = async (args) => {
    if (args.join(' ') === 'api user --jq .login') return 'alice\n';
    if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') {
      return JSON.stringify([
        {
          body: '我先排查一下',
          user: { login: 'alice' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-1',
        },
        {
          body: '定位到原因了',
          user: { login: 'Alice' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-2',
        },
      ]);
    }
    if (args[1] === 'repos/acme/web/issues/118') {
      return JSON.stringify({
        title: '登录页错位',
        body: '窄屏下按钮会被截断',
        user: { login: 'dana' },
        html_url: 'https://github.com/acme/web/issues/118',
      });
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  const replyTo = await readReplyTarget(run, threadTargetFor('acme/web', 118), redact);
  assert.deepEqual(replyTo, {
    author: 'dana',
    text: '窄屏下按钮会被截断',
    url: 'https://github.com/acme/web/issues/118',
  });
});

test('readReplyTarget returns undefined when all comments and opening post are self-authored', async () => {
  const selfOnlyWithComments: RunGh = async (args) => {
    if (args.join(' ') === 'api user --jq .login') return 'alice\n';
    if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') {
      return JSON.stringify([
        {
          body: '自己补一条进展',
          user: { login: 'alice' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-1',
        },
      ]);
    }
    if (args[1] === 'repos/acme/web/issues/118') {
      return JSON.stringify({
        title: '自己开的 issue',
        body: '记录一个待办事项',
        user: { login: 'alice' },
        html_url: 'https://github.com/acme/web/issues/118',
      });
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  assert.equal(
    await readReplyTarget(selfOnlyWithComments, threadTargetFor('acme/web', 118), redact),
    undefined,
  );

  // Also verify no-comments case where opening post is by self, through reply_on_github tool.
  const selfOnlyOpening: RunGh = async (args) => {
    if (args.join(' ') === 'api user --jq .login') return 'alice\n';
    if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') return '[]';
    if (args[1] === 'repos/acme/web/issues/118') {
      return JSON.stringify({
        title: '自己开的 issue',
        body: '记录一个待办事项',
        user: { login: 'ALICE' },
        html_url: 'https://github.com/acme/web/issues/118',
      });
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  const plugin = githubPlugin({ poll: false, run: selfOnlyOpening });
  const replyTool = plugin
    .activate(stubPluginContext(selfOnlyOpening))
    .tools?.find((tool) => tool.name === 'reply_on_github')!;
  const plan = await replyTool.plan({
    itemId: 'github:118',
    body: '补充一条跟进。',
  });
  assert.equal(plan.op.replyTo, undefined);
});

test('readReplyTarget does not skip any comments when gh api user fails', async () => {
  const run: RunGh = async (args) => {
    if (args.join(' ') === 'api user --jq .login') throw new Error('gh api user failed');
    if (args[1] === 'repos/acme/web/issues/118/comments?per_page=100') {
      return JSON.stringify([
        {
          body: 'Earlier comment',
          user: { login: 'bob' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-1',
        },
        {
          body: '最新一条评论',
          user: { login: 'alice' },
          html_url: 'https://github.com/acme/web/issues/118#issuecomment-2',
        },
      ]);
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  const replyTo = await readReplyTarget(run, threadTargetFor('acme/web', 118), redact);
  assert.deepEqual(replyTo, {
    author: 'alice',
    text: '最新一条评论',
    url: 'https://github.com/acme/web/issues/118#issuecomment-2',
  });
});
