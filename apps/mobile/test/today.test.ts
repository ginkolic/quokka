// Tests for Phase 2 mobile Today, Needs you, Decision page settle guard, and badge exclusivity
// (Today redesign §4.4, §5.2–5.3, §8).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalReplyToView, selectPhoneNeedsPreview } from '@quokka/client-core';
import type { Approval, NeedsYouItem } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { mobileNavBadgeCount, type MobilePlace } from '../src/lib/mobile-events.ts';
import { bottomBarPadding, createSettleGuard, SETTLE_MS } from '../src/lib/ui-primitives.ts';

const mobileRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(join(mobileRoot, rel), 'utf8');

describe('mobile Phase 2: Today, Decision page, and settle guard', () => {
  test('phone Today card never approves directly and routes decisions to /decision/[id]', () => {
    const todayPane = read('src/components/today-pane.tsx');
    assert.doesNotMatch(
      todayPane,
      /\bdecideApproval\b/,
      'TodayPane must never call decideApproval directly (Today redesign §5.2)',
    );
    assert.match(todayPane, /pathname:\s*'\/decision\/\[id\]'/);
    assert.match(todayPane, /t\('today\.viewAndDecide'\)/);
    assert.match(todayPane, /t\('today\.viewAllCount'/);
    assert.match(todayPane, /theme\.color\['surface\.grouped'\]/);

    // Compact no-model row appears below the Needs you hero card (never the full card at top).
    assert.doesNotMatch(todayPane, /t\('today\.noModelTitle'\)/);
    assert.match(todayPane, /t\('today\.noModelCompact'\)/);
    const heroIdx = todayPane.indexOf("t('today.viewAndDecide')");
    const compactIdx = todayPane.lastIndexOf("t('today.noModelCompact')");
    assert.ok(heroIdx > 0 && compactIdx > heroIdx);
  });

  test('phone Decision screen uses 17px (heading) bottom answers, settle guard, and never auto-opens next card', () => {
    const decisionSrc = read('app/decision/[id].tsx');
    assert.match(decisionSrc, /textStyle\(theme,\s*'heading'/);
    assert.match(decisionSrc, /useSettle\(\)/);
    assert.match(decisionSrc, /markMobileDecisionSettled\(\)/);
    assert.match(decisionSrc, /router\.back\(\)/);
    // Must not jump to another approval after deciding.
    assert.doesNotMatch(decisionSrc, /pathname:\s*'\/decision\/\[id\]'/);
  });

  test('phone home composer Send button is protected by settle guard after returning from Decision', () => {
    const indexSrc = read('app/(tabs)/index.tsx');
    const chatSrc = read('src/components/assistant-pane.tsx');
    const composerSrc = read('src/components/assistant-composer.tsx');
    assert.match(indexSrc, /<AssistantPane\b/);
    assert.match(chatSrc, /useSettle\(\)/);
    assert.match(chatSrc, /isSettlingExtra=\{isMobileDecisionSettling\}/);
    assert.match(chatSrc, /<AssistantComposer\b/);
    assert.match(composerSrc, /settle\.settling\(\)\s*\|\|\s*isSettlingExtra\?\.\(\)/);
  });

  test('phone Needs you screen uses seamless grouped header, tap detail sheet, left-swipe undo, and group cleanup without NavOrb', () => {
    const layoutSrc = read('app/(tabs)/_layout.tsx');
    assert.match(layoutSrc, /name="needs-you"[\s\S]*?headerShown:\s*false/);

    const needsYouSrc = read('app/(tabs)/needs-you.tsx');
    assert.match(needsYouSrc, /theme\.color\['surface\.grouped'\]/);
    assert.match(needsYouSrc, /pathname:\s*'\/decision\/\[id\]'/);
    assert.match(needsYouSrc, /NeedsYouRow/);
    assert.doesNotMatch(needsYouSrc, /<NavOrb\b/);
    assert.match(needsYouSrc, /t\('needsYou\.cleanup'\)/);
    assert.match(needsYouSrc, /batchNeedsYou/);
    assert.match(needsYouSrc, /restoreNeedsYouItems/);
    assert.match(needsYouSrc, /theme\.overlayShadow/);

    const rowSrc = read('src/components/needs-you-row.tsx');
    assert.match(rowSrc, /ReanimatedSwipeable/);
    assert.doesNotMatch(rowSrc, /renderLeftActions/);
    assert.match(rowSrc, /renderRightActions/);
    assert.match(rowSrc, /<Chip\b/);
    assert.match(rowSrc, /theme\.color\['surface\.sunken'\]/);
    assert.match(rowSrc, /openGithubActions/);
  });

  test('double-click settle guard: tapping Approve on phone Decision blocks a second tap and composer Send for 500ms', () => {
    let clock = 20_000;
    const settle = createSettleGuard({ now: () => clock });
    let lastDecisionAt = -Infinity;
    const fired: string[] = [];

    const onDecisionApprove = settle.guard(
      () => {
        lastDecisionAt = clock;
        fired.push('approve');
      },
      { moves: true },
    );

    const onComposerSend = () => {
      if (settle.settling() || clock - lastDecisionAt < SETTLE_MS) return;
      fired.push('send');
    };

    // First tap approves and pops back to Today where Composer Send sits under the thumb.
    onDecisionApprove();
    assert.deepEqual(fired, ['approve']);

    // Accidental second tap 80ms later hits neither Approve nor Composer Send.
    clock += 80;
    onDecisionApprove();
    onComposerSend();
    assert.deepEqual(fired, ['approve']);

    // Still protected at 499ms.
    clock += SETTLE_MS - 81;
    onComposerSend();
    assert.deepEqual(fired, ['approve']);

    // At 500ms, composer Send works normally.
    clock += 1;
    onComposerSend();
    assert.deepEqual(fired, ['approve', 'send']);
  });

  test('Needs you count badge appears only on Today place in mobile navigation (DESIGN 2)', () => {
    assert.equal(mobileNavBadgeCount('today', 7), 7);
    assert.equal(mobileNavBadgeCount('today', 0), 0);
    for (const place of ['chat', 'tasks', 'routines', 'settings'] as MobilePlace[]) {
      assert.equal(mobileNavBadgeCount(place, 7), 0);
    }
  });

  test('mobile Decision screen and ApprovalCard show plain-text replyTo bubble only when present (#124)', () => {
    // View-model handles with/without replyTo and author fallback to 对方.
    assert.equal(approvalReplyToView({}), undefined);
    assert.deepEqual(approvalReplyToView({ replyTo: { text: '升级到 v2.3 以后还会出现吗？' } }), {
      author: t('approval.replyToDefaultAuthor'),
      text: '升级到 v2.3 以后还会出现吗？',
    });
    assert.deepEqual(
      approvalReplyToView({
        replyTo: { author: 'alice', text: '**not markdown** <script>x</script>' },
      }),
      {
        author: 'alice',
        text: '**not markdown** <script>x</script>',
      },
    );

    const decisionSrc = read('app/decision/[id].tsx');
    assert.match(decisionSrc, /approvalReplyToView\(approval\)/);
    assert.match(decisionSrc, /\{replyTo && \(/);
    assert.match(decisionSrc, /theme\.color\['surface\.sunken'\]/);
    assert.match(decisionSrc, /theme\.radius\.sheet/);
    assert.match(decisionSrc, /\{replyTo\.author\}/);
    assert.match(decisionSrc, /\{replyTo\.text\}/);
    // Must render replyTo.text strictly as plain <Text>, never through <Markdown>.
    assert.doesNotMatch(decisionSrc, /<Markdown[^>]*>[^<]*replyTo/);

    // Original text bubble appears before 你将发出 (approvalPreviewTarget) in confirm-floor card.
    const replyIdx = decisionSrc.indexOf('{replyTo.text}');
    const targetIdx = decisionSrc.indexOf("t('today.approvalPreviewTarget')");
    assert.ok(replyIdx > 0 && targetIdx > replyIdx);

    const cardSrc = read('src/components/approval-card.tsx');
    assert.match(cardSrc, /approvalReplyToView\(approval\)/);
    assert.match(cardSrc, /\{replyTo && \(/);
    assert.match(cardSrc, /\{replyTo\.text\}/);
    assert.doesNotMatch(cardSrc, /<Markdown[^>]*>[^<]*replyTo/);
  });

  test('phone Today previews up to 3 event items when no approvals are waiting and disables row swipes on Today', () => {
    const makeApproval = (id: string): Approval => ({
      id,
      taskId: 't1',
      what: `Approval ${id}`,
      where: 'acme/web',
      why: 'crosses boundary',
      preview: 'git push origin fix',
      effect: 'external-write',
      reversible: true,
      confirmFloor: false,
      answers: ['once', 'deny'],
      runtime: 'codex',
      state: 'waiting',
      createdAt: '2026-12-01T08:00:00Z',
    });
    const makeEvent = (n: number): NeedsYouItem => ({
      id: `github:issue:${n}`,
      kind: 'event',
      title: `Issue #${n}`,
      why: '提到了你',
      source: 'github',
      url: `https://github.com/acme/web/issues/${n}`,
      createdAt: '2026-12-01T08:00:00Z',
    });

    // 0 approvals + 17 event items -> shows top 3 event items + "查看全部 17 件"
    const manyEvents = Array.from({ length: 17 }, (_, i) => makeEvent(i + 1));
    const eventOnly = selectPhoneNeedsPreview([], manyEvents);
    assert.equal(eventOnly.heroApproval, undefined);
    assert.deepEqual(eventOnly.secondaryApprovals, []);
    assert.deepEqual(
      eventOnly.previewEvents.map((item) => item.id),
      ['github:issue:1', 'github:issue:2', 'github:issue:3'],
    );
    assert.equal(eventOnly.showViewAll, true);

    // 0 approvals + 2 event items -> shows both and still offers "查看全部" so Done/Dismiss/cleanup remain reachable (#190)
    const twoEvents = selectPhoneNeedsPreview([], manyEvents.slice(0, 2));
    assert.equal(twoEvents.previewEvents.length, 2);
    assert.equal(twoEvents.showViewAll, true);

    // 1 approval + 3 event items -> hero + 1 event item + "查看全部"
    const oneApproval = selectPhoneNeedsPreview([makeApproval('a1')], manyEvents.slice(0, 3));
    assert.equal(oneApproval.heroApproval?.id, 'a1');
    assert.equal(oneApproval.secondaryApprovals.length, 0);
    assert.deepEqual(
      oneApproval.previewEvents.map((item) => item.id),
      ['github:issue:1'],
    );
    assert.equal(oneApproval.showViewAll, true);

    // 2 approvals + 5 event items -> hero + 2nd approval + "查看全部" (PhoneMany.jpg)
    const twoApprovals = selectPhoneNeedsPreview(
      [makeApproval('a1'), makeApproval('a2')],
      manyEvents.slice(0, 5),
    );
    assert.equal(twoApprovals.heroApproval?.id, 'a1');
    assert.deepEqual(
      twoApprovals.secondaryApprovals.map((a) => a.id),
      ['a2'],
    );
    assert.deepEqual(twoApprovals.previewEvents, []);
    assert.equal(twoApprovals.showViewAll, true);

    // TodayPane renders NeedsYouRow with swipeable={false} so row swipes stay on /needs-you (DESIGN 2).
    const todayPane = read('src/components/today-pane.tsx');
    assert.match(todayPane, /selectPhoneNeedsPreview\(\s*waitingApprovals,\s*eventItems,?\s*\)/);
    assert.match(todayPane, /<NeedsYouRow[\s\S]*swipeable=\{false\}/);
  });

  test('mobile bottom bars keep clearance above Android/iOS system bars and LivingQuokkaHeader replaces NavOrb', () => {
    assert.equal(bottomBarPadding(0), 16);
    assert.equal(bottomBarPadding(24), 36);
    assert.equal(bottomBarPadding(34), 46);
    assert.equal(bottomBarPadding(48), 60);

    const chatSrc = read('src/components/assistant-pane.tsx');
    assert.match(chatSrc, /bottomBarPadding\(insets\.bottom\)/);
    assert.doesNotMatch(chatSrc, /<NavOrb\b/);

    const thumbNavSrc = read('src/components/thumb-nav.tsx');
    assert.match(thumbNavSrc, /export function LivingQuokkaHeader/);
    assert.match(thumbNavSrc, /export function MobileLeftDesk/);
  });

  test('NeedsYouRow keeps relative timestamp visible and AssistantPane consumes prefill only while focused', () => {
    const rowSrc = read('src/components/needs-you-row.tsx');
    assert.match(rowSrc, /styles\.metaRow/);
    assert.match(rowSrc, /metaWhy:\s*\{\s*flexShrink:\s*1\s*,?\s*\}/);
    assert.match(rowSrc, /metaAge:\s*\{\s*flexShrink:\s*0\s*,?\s*\}/);

    const chatSrc = read('src/components/assistant-pane.tsx');
    assert.match(chatSrc, /useIsFocused/);
    assert.match(chatSrc, /if \(!isFocused \|\| !prefill\) return;/);
    assert.match(chatSrc, /consumeAssistantPrefill\(\)/);
  });

  test('mobile Today automatically clears seen since-left entries and clamps long previews', () => {
    const todayPane = read('src/components/today-pane.tsx');
    assert.match(todayPane, /effectiveSinceLeftCutoff/);
    assert.match(todayPane, /isAfterSinceLeftCutoff/);
    assert.match(todayPane, /concisePreview/);
    assert.match(todayPane, /markMobileTodaySeen/);
    assert.match(todayPane, /numberOfLines=\{entry\.detail \? 1 : 2\}/);

    const chatSrc = read('src/components/assistant-pane.tsx');
    assert.match(chatSrc, /markMobileChatSeen/);

    const routinesSrc = read('app/(tabs)/routines.tsx');
    assert.match(routinesSrc, /markMobileRoutinesSeen/);
  });

  test('mobile Today does not render auto-allowed stats card or fetch today audit summary', () => {
    const todayPane = read('src/components/today-pane.tsx');
    assert.doesNotMatch(todayPane, /fetchTodayAutoAllowedSummary/);
    assert.doesNotMatch(todayPane, /client\.auditPage/);
    assert.doesNotMatch(todayPane, /today\.autoAllowed/);
    assert.doesNotMatch(todayPane, /undoAuditEntry|askNextTimeAuditEntry/);
  });

  test('mobile Home mounts AssistantPane directly with AssistantComposer attachments, @ projects, / skills, offline retention, and double-submit guard', () => {
    const indexSrc = read('app/(tabs)/index.tsx');
    assert.match(indexSrc, /<AssistantPane\b/);

    const chatSrc = read('src/components/assistant-pane.tsx');
    assert.match(chatSrc, /<AssistantComposer\b/);
    assert.match(chatSrc, /allowOfflineQueue/);
    assert.match(chatSrc, /toNewChatMessageRefs/);
    assert.match(chatSrc, /attachmentIds/);

    const composerSrc = read('src/components/assistant-composer.tsx');
    assert.match(composerSrc, /useMobileImageDraft/);
    assert.match(composerSrc, /ComposerAttachmentStrip/);
    assert.match(composerSrc, /ComposerAttachmentModals/);
    assert.match(composerSrc, /sendingRef\.current/);
    assert.match(composerSrc, /mobile\.image\.offlineDraftKept/);
    assert.match(composerSrc, /detectComposerTrigger/);
    assert.match(composerSrc, /chat\.composer\.plusAria/);
    assert.match(composerSrc, /chat\.composer\.menuProject/);
    assert.match(composerSrc, /chat\.composer\.menuSkill/);

    const helperSrc = read('src/components/composer-attachments.tsx');
    assert.match(helperSrc, /expo-image-manipulator/);
    assert.match(helperSrc, /expo-image-picker/);
    assert.match(helperSrc, /SaveFormat\.JPEG/);
    assert.match(helperSrc, /client\.uploadAttachment/);
  });

  test('Issue #176: mobile chat restores bottom on focus, simplifies TaskResultCard, previews files in-app, and uses structured Today results', () => {
    const chatSrc = read('src/components/assistant-pane.tsx');
    const resultCardSrc = read('src/components/task-result-card.tsx');
    assert.match(chatSrc, /followPinnedStreaming:\s*true/);
    assert.match(chatSrc, /onResetToBottom/);
    assert.match(chatSrc, /\bMobileTaskResultCard\b/);
    assert.match(resultCardSrc, /buildTaskCardSummary/);
    assert.doesNotMatch(
      chatSrc,
      /client\.taskFiles\(/,
      'MobileTaskResultCard must not fetch or render inline file lists',
    );
    assert.doesNotMatch(
      resultCardSrc,
      /client\.taskFiles\(/,
      'MobileTaskResultCard must not fetch or render inline file lists',
    );
    assert.match(chatSrc, /`a-\$\{entry\.messageIds\[0\] \?\? entry\.id\}`/);

    const taskDetailSrc = read('app/tasks/[id].tsx');
    assert.match(taskDetailSrc, /classifyTaskFilePreview/);
    assert.match(taskDetailSrc, /FullscreenModal/);
    assert.match(taskDetailSrc, /Linking\.openURL/);
    assert.doesNotMatch(taskDetailSrc, /\bWorkspaceFilesCard\b/);
    assert.doesNotMatch(taskDetailSrc, /\btaskAutoAllowedText\b/);
    assert.doesNotMatch(taskDetailSrc, /\bfetchTaskAutoAllowedCounts\b/);
    assert.doesNotMatch(taskDetailSrc, /\bproposalOutcomeText\b/);

    const todaySrc = read('src/components/today-pane.tsx');
    assert.match(todaySrc, /buildTaskCardSummary/);
    assert.match(todaySrc, /card\.outputText/);
    assert.match(todaySrc, /entry\.prUrl/);
    assert.match(todaySrc, /entry\.prLabel/);
  });

  test('Mobile chat composer unifies send/stop into one in-place button with optimistic stop and accessible labels', () => {
    const chatSrc = read('src/components/assistant-pane.tsx');
    const composerSrc = read('src/components/assistant-composer.tsx');
    assert.match(composerSrc, /\bresolveComposerAction\b/);
    assert.match(chatSrc, /\brequestStopReply\b/);
    assert.match(composerSrc, /\bArrowUp\b/);
    assert.match(composerSrc, /<Stop\b[^>]*weight="fill"/);
    assert.match(chatSrc, /setStopRequested\(true\)/);
    assert.match(composerSrc, /accessibilityLabel=\{[\s\S]*composerAction\.label/);
    assert.match(composerSrc, /accessibilityState=\{\{[\s\S]*disabled:\s*composerAction\.disabled/);
    assert.doesNotMatch(
      chatSrc,
      /t\(stopping \? 'assistant\.stopping' : 'assistant\.stop'\)/,
      'separate Stop bar above composer must be removed on mobile',
    );
  });

  test('Mobile task detail renders single-session live stream with bubble-free prose, inline header details, and bottom-anchored approvals', () => {
    const taskSrc = read('app/tasks/[id].tsx');
    const blocksSrc = read('src/components/task-session-blocks.tsx');
    const stateSrc = read('src/state/quokka.tsx');

    assert.match(stateSrc, /\bcreateTaskDraftStore\b/);
    assert.match(stateSrc, /\bonTaskDraftChange\b/);
    assert.match(stateSrc, /\buseTaskDrafts\b/);

    assert.match(taskSrc, /\bbuildTaskSessionStream\b/);
    assert.match(taskSrc, /\bresolveTaskLivePhase\b/);
    assert.match(taskSrc, /\bConversationLiveIndicator\b/);
    assert.match(taskSrc, /\buseTaskDrafts\b/);
    assert.match(taskSrc, /\bMobileTaskTurnUserBubble\b/);
    assert.match(taskSrc, /\bMobileTaskSessionBlockItem\b/);
    assert.match(taskSrc, /\bMobileTaskStepsInfoRow\b/);
    assert.match(taskSrc, /variant="inline"/);
    assert.match(taskSrc, /t\('task\.p4\.details'\)/);
    assert.match(taskSrc, /scrolledPastTitle/);
    assert.doesNotMatch(taskSrc, /t\('task\.p4\.infoTitle'\)/);
    assert.doesNotMatch(taskSrc, /\bResearchPlanCard\b/);
    assert.doesNotMatch(taskSrc, /\bMobileTaskCockpitPicker\b/);
    assert.match(taskSrc, /\bArrowUp\b/);
    const streamIdx = taskSrc.indexOf('MobileTaskSessionBlockItem');
    const approvalIdx = taskSrc.indexOf('PhoneApprovalSummaryCard');
    assert.ok(
      streamIdx > 0 && approvalIdx > streamIdx,
      'mobile pending approvals must be anchored at the bottom after the live single-session stream',
    );

    assert.match(blocksSrc, /\buseMobileSmoothStream\b/);
    assert.doesNotMatch(blocksSrc, /\bMobileTaskToolGroupBlock\b/);
    assert.match(blocksSrc, /\bMobileTaskStepsInfoRow\b/);
    assert.doesNotMatch(blocksSrc, /\bMobileTaskCockpitPicker\b/);
    assert.doesNotMatch(
      blocksSrc,
      /<Card\b/,
      'MobileTaskStreamTextBlock renders bubble-free reading prose directly on surface.page',
    );
  });

  test('Mobile report modal uses surface.page bubble-free reading prose, top bar run stepper, and unified multiline composer', () => {
    const reportSrc = read('src/components/report-modal.tsx');
    assert.match(reportSrc, /backgroundColor=\{theme\.color\['surface\.page'\]\}/);
    assert.match(reportSrc, /showHandle=\{false\}/);
    assert.match(reportSrc, /<Markdown reading>\{reportBody\}<\/Markdown>/);
    assert.match(reportSrc, /t\('routines\.p5\.olderRun'\)/);
    assert.match(reportSrc, /t\('routines\.p5\.newerRun'\)/);
    assert.match(reportSrc, /scrolledFromTop/);
    assert.match(reportSrc, /<KeyboardContainer\b/);
    assert.match(reportSrc, /\bArrowUp\b/);
    assert.match(reportSrc, /\bmultiline\b/);
  });

  test('there is no task list: /tasks redirects home and the Left Desk lists every active task without slicing', () => {
    assert.match(read('app/(tabs)/tasks.tsx'), /<Redirect href="\/" \/>/);
    const deskSrc = read('src/components/thumb-nav.tsx');
    assert.doesNotMatch(deskSrc, /router\.push\('\/tasks'\)/);
    assert.match(
      deskSrc,
      /active\.filter\(\(task\) => task\.status !== 'waiting' \|\| !shownNeedsTaskIds\.has\(task\.id\)\)(?!\.slice)/,
    );
    // Decoupled Living Quokka header keeps active working visual alongside single NeedsYou badge.
    assert.match(deskSrc, /needsYouWorking/);
    assert.match(deskSrc, /shell\.hub\.ariaNeedsYouWorking/);
  });

  test('Mobile live reply tightens continuation spacing and hides premature MessageActions while streaming', () => {
    const chatSrc = read('src/components/assistant-pane.tsx');
    assert.match(chatSrc, /continuing && \{ marginTop: -theme\.space\['4'\] \}/);
    assert.match(chatSrc, /continuing=\{continuingAssistant\}/);
    assert.match(chatSrc, /\bselectVisibleAssistantSegments\b/);
    assert.match(chatSrc, /!streaming && Boolean\(displayText\.trim\(\)\)/);
    assert.match(
      chatSrc,
      /streaming=\{\s*continuingAssistant && absoluteIdx === visibleEntries\.length - 1\s*\}/,
    );
  });
});
