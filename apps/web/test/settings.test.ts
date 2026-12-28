// Tests for Issue #117 (Settings & Audit redesign): Switch and SegmentedControl adoption and
// behavior, back link when opening Audit from Today, always-visible confirm-floor card, and #109
// audit undo / ask-next-time / workspace-collapse rules (DESIGN 2, 10, 14).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AuditEntry, EffectKind, Settings } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadWebModule } from './ssr-loader.ts';
import {
  createSettleGuard,
  handleSegmentedKeyDown,
  nextSegmentedIndex,
  SETTLE_MS,
  type SegmentedOption,
} from '../src/lib/ui-primitives.ts';
import { SETTINGS_GROUPS, SETTINGS_SECTIONS } from '../src/lib/router.ts';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

type UiModule = typeof import('../src/components/ui.tsx');
type SettingsModule = typeof import('../src/pages/settings.tsx');
type AuditModule = typeof import('../src/pages/settings-audit.tsx');

function makeAuditEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  const decision = overrides.decision ?? 'allowed';
  return {
    id: 1,
    at: '2026-12-01T08:30:00Z',
    actor: 'assistant',
    what: '更新配置文件',
    effect: 'local-write',
    decision,
    decidedBy: 'approval-model',
    ...(decision === 'allowed' ? { allowReason: 'approval-model' as const } : {}),
    canUndo: true,
    canAskNextTime: true,
    ...overrides,
  };
}

function makeApprovals(mode: Settings['approvals']['mode']): Settings['approvals'] {
  return {
    mode,
    auto: true,
  };
}

describe('settings control rules (DESIGN 10)', () => {
  test('web settings pages never use CheckboxField; switches use Phase 0 Switch', () => {
    const pagesDir = join(webRoot, 'src', 'pages');
    const files = readdirSync(pagesDir).filter(
      (name) => name.startsWith('settings') && name.endsWith('.tsx'),
    );
    assert.ok(files.length >= 5, 'expected web settings page files');

    for (const file of files) {
      const content = readFileSync(join(pagesDir, file), 'utf8');
      assert.equal(
        content.includes('CheckboxField'),
        false,
        `${file} must not use CheckboxField; use Switch instead`,
      );
    }

    // Immediate preference toggles use Switch on web.
    assert.ok(
      readFileSync(join(pagesDir, 'settings-memory.tsx'), 'utf8').includes('<Switch'),
      'settings-memory.tsx must use Phase 0 Switch',
    );
    assert.ok(
      readFileSync(join(pagesDir, 'settings.tsx'), 'utf8').includes('<Switch'),
      'settings.tsx (cleanup) must use Phase 0 Switch',
    );
    assert.ok(
      readFileSync(join(pagesDir, 'settings-devices.tsx'), 'utf8').includes('<Switch'),
      'settings-devices.tsx (holdAtNight) must use Phase 0 Switch',
    );
    // Appearance uses Phase 0 SegmentedControl.
    assert.ok(
      readFileSync(join(pagesDir, 'settings-appearance.tsx'), 'utf8').includes('<SegmentedControl'),
      'settings-appearance.tsx must use Phase 0 SegmentedControl',
    );
    // Audit uses Phase 0 SegmentedControl.
    assert.ok(
      readFileSync(join(pagesDir, 'settings-audit.tsx'), 'utf8').includes('<SegmentedControl'),
      'settings-audit.tsx must use Phase 0 SegmentedControl',
    );
  });

  test('mobile settings pages use Phase 0 Switch for preferences and plugins, Buttons for skills', () => {
    const mobileSettingsDir = join(repoRoot, 'apps', 'mobile', 'app', 'settings');
    const files = readdirSync(mobileSettingsDir).filter((name) => name.endsWith('.tsx'));
    assert.ok(files.length >= 9, 'expected mobile settings screen files');

    for (const file of files) {
      const content = readFileSync(join(mobileSettingsDir, file), 'utf8');
      // Never import Switch directly from react-native in settings screens.
      assert.doesNotMatch(
        content,
        /import\s*\{[^}]*\bSwitch\b[^}]*\}\s*from\s*['"]react-native['"]/,
        `mobile ${file} must use Phase 0 Switch from ui.tsx, not raw react-native Switch`,
      );
    }

    // Plugins are a Switch; skills keep status words and a secondary Button (DESIGN 10).
    const plugins = readFileSync(join(mobileSettingsDir, 'plugins.tsx'), 'utf8');
    assert.ok(plugins.includes('<Switch'), 'mobile plugins.tsx must use the Phase 0 Switch');
    assert.equal(
      plugins.includes("'settings.plugins.turnOn'"),
      false,
      'mobile plugins.tsx must not keep the 打开 button next to the switch',
    );
    assert.equal(
      readFileSync(join(mobileSettingsDir, 'skills.tsx'), 'utf8').includes('<Switch'),
      false,
      'mobile skills.tsx must use secondary Button, not Switch',
    );
  });

  test('SegmentedControl keyboard navigation and pointer-settle guard work deterministically', () => {
    const options: SegmentedOption<'all' | 'auto' | 'attention'>[] = [
      { value: 'all', label: t('settings.audit.filterAll') },
      { value: 'auto', label: t('settings.audit.filterAuto') },
      { value: 'attention', label: t('settings.audit.filterAttention') },
    ];
    assert.equal(nextSegmentedIndex(options, 0, 'ArrowRight'), 1);
    assert.equal(nextSegmentedIndex(options, 2, 'ArrowRight'), 0);
    assert.equal(nextSegmentedIndex(options, 0, 'ArrowLeft'), 2);

    let selected: string | undefined;
    let focused: number | undefined;
    let prevented = false;
    const handled = handleSegmentedKeyDown({
      options,
      currentIndex: 0,
      value: 'all',
      event: { key: 'ArrowRight', preventDefault: () => (prevented = true) },
      focusOption: (idx) => (focused = idx),
      onChange: (next) => (selected = next),
    });
    assert.equal(handled, true);
    assert.equal(prevented, true);
    assert.equal(focused, 1);
    assert.equal(selected, 'auto');

    let now = 1000;
    const settle = createSettleGuard({ now: () => now });
    assert.equal(settle.settling(), false);
    settle.moved();
    assert.equal(settle.settling(), true);
    let ran = 0;
    const guarded = settle.guard(() => {
      ran += 1;
    });
    guarded();
    assert.equal(ran, 0, 'blocked while settling');
    now += SETTLE_MS;
    assert.equal(settle.settling(), false);
    guarded();
    assert.equal(ran, 1, 'allowed after 500ms settle window');
  });
});

describe('settings SSR, audit routing, confirm floor, and #109 audit rules', () => {
  let ui: UiModule;
  let settingsMod: SettingsModule;
  let auditMod: AuditModule;

  before(async () => {
    ui = await loadWebModule<UiModule>('/src/components/ui.tsx');
    settingsMod = await loadWebModule<SettingsModule>('/src/pages/settings.tsx');
    auditMod = await loadWebModule<AuditModule>('/src/pages/settings-audit.tsx');
  });

  test('Switch and SegmentedControl render accessible ARIA attributes', () => {
    const switchHtml = renderToStaticMarkup(
      createElement(ui.Switch, {
        checked: true,
        onCheckedChange: () => {},
        'aria-label': t('settings.memory.autoDream'),
      }),
    );
    assert.match(switchHtml, /role="switch"/);
    assert.match(switchHtml, /aria-checked="true"/);

    const segHtml = renderToStaticMarkup(
      createElement(ui.SegmentedControl, {
        options: [
          { value: 'all', label: t('settings.audit.filterAll') },
          { value: 'auto', label: t('settings.audit.filterAuto') },
          { value: 'attention', label: t('settings.audit.filterAttention') },
        ],
        value: 'auto',
        onChange: () => {},
        'aria-label': t('settings.audit.filterGroupLabel'),
      }),
    );
    assert.match(segHtml, /role="radiogroup"/);
    assert.match(segHtml, /role="radio"[^>]*aria-checked="true"/);
    assert.ok(segHtml.includes(t('settings.audit.filterAuto')));
  });

  test("resolveSettingsLocation opens the assistant form on the way in Today's card picked", () => {
    const at = (search: string) =>
      settingsMod.resolveSettingsLocation({
        propSection: 'assistant',
        pathname: '/settings/assistant',
        search,
      }).initialAuth;
    assert.equal(at('?auth=subscription'), 'subscription');
    assert.equal(at('?auth=gateway'), 'gateway');
    assert.equal(at('?auth=key'), 'key');
    assert.equal(at('?auth=nonsense'), undefined);
    assert.equal(at(''), undefined);
  });

  test("Today's no-model card links each way in to its own form", () => {
    const today = readFileSync(new URL('../src/pages/today.tsx', import.meta.url), 'utf8');
    for (const auth of ['key', 'gateway', 'subscription']) {
      assert.match(today, new RegExp(`settingsPath\\('assistant'\\)\\}\\?auth=${auth}\``));
    }
  });

  test('resolveSettingsLocation handles legacy audit/usage/general routes and Today origin', () => {
    const fromQuery = settingsMod.resolveSettingsLocation({
      propSection: 'assistant',
      pathname: '/settings',
      search: '?section=audit&from=today',
    });
    assert.equal(fromQuery.section, 'records');
    assert.equal(fromQuery.initialRecordsTab, 'audit');
    assert.equal(fromQuery.explicitSection, true);
    assert.equal(fromQuery.from, 'today');
    assert.equal(fromQuery.initialAuditRange, 'today');
    assert.equal(fromQuery.initialAuditFilter, 'all');

    const fromHistory = settingsMod.resolveSettingsLocation({
      propSection: 'assistant',
      pathname: '/settings',
      search: '?section=audit',
      historyFrom: 'today',
    });
    assert.equal(fromHistory.section, 'records');
    assert.equal(fromHistory.initialRecordsTab, 'audit');
    assert.equal(fromHistory.from, 'today');
    assert.equal(fromHistory.initialAuditRange, 'today');

    const usagePath = settingsMod.resolveSettingsLocation({
      propSection: 'assistant',
      pathname: '/settings/usage',
      search: '',
    });
    assert.equal(usagePath.section, 'records');
    assert.equal(usagePath.initialRecordsTab, 'usage');
    assert.equal(usagePath.explicitSection, true);

    for (const legacy of ['/settings/appearance', '/settings/cleanup', '/settings/desktop']) {
      const res = settingsMod.resolveSettingsLocation({
        propSection: 'assistant',
        pathname: legacy,
        search: '',
      });
      assert.equal(res.section, 'general', `expected ${legacy} -> general`);
      assert.equal(res.explicitSection, true);
    }

    const directSettings = settingsMod.resolveSettingsLocation({
      propSection: 'assistant',
      pathname: '/settings',
      search: '',
    });
    assert.equal(directSettings.section, 'assistant');
    assert.equal(directSettings.explicitSection, false);
    assert.equal(directSettings.from, undefined);
    assert.equal(directSettings.initialAuditRange, 'all');
  });

  test('opening Audit from Today leaves the way back to the top bar, so there is one back link', () => {
    const html = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'records',
        from: 'today',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: undefined,
          connection: 'live',
        },
      }),
    );
    assert.ok(!html.includes(t('nav.backTo', { place: t('nav.today') })));
    assert.ok(!html.includes(t('nav.backTo', { place: t('nav.settings') })));
  });

  test('confirm-floor card is always visible in every approval mode (auto, ask, full)', () => {
    for (const mode of ['auto', 'ask', 'full'] as const) {
      const html = renderToStaticMarkup(
        createElement(settingsMod.ApprovalModes, { approvals: makeApprovals(mode) }),
      );
      assert.ok(
        html.includes(t('settings.approvals.confirmFloorTitle')),
        `mode=${mode} must render confirm-floor card title`,
      );
      assert.ok(
        html.includes(t('settings.approvals.confirmFloorBody')),
        `mode=${mode} must render confirm-floor card body`,
      );
      for (const key of settingsMod.CONFIRM_FLOOR_KEYS) {
        assert.ok(html.includes(t(key)), `mode=${mode} must render confirm-floor item ${key}`);
      }
      if (mode === 'full') {
        assert.ok(
          html.includes(t('settings.approvals.fullWarn')),
          'full mode must display fullWarn notice',
        );
      } else {
        assert.equal(
          html.includes(t('settings.approvals.fullWarn')),
          false,
          `mode=${mode} should not display fullWarn notice`,
        );
      }
    }
  });

  test('audit undo hides action when canUndo=false and exposes undoUnavailableReason', () => {
    const undoable = makeAuditEntry({ canUndo: true, undone: false });
    assert.equal(auditMod.shouldShowUndo(undoable), true);
    assert.equal(auditMod.undoReasonText(undoable), undefined);

    const notUndoable = makeAuditEntry({
      canUndo: false,
      undoUnavailableReason: '已推送到远端分支，无法自动撤回',
    });
    assert.equal(auditMod.shouldShowUndo(notUndoable), false);
    assert.equal(auditMod.undoReasonText(notUndoable), '已推送到远端分支，无法自动撤回');

    const alreadyUndone = makeAuditEntry({
      canUndo: false,
      undone: true,
      undoUnavailableReason: '已撤回',
    });
    assert.equal(auditMod.shouldShowUndo(alreadyUndone), false);
    assert.equal(auditMod.undoReasonText(alreadyUndone), undefined);
  });

  test('confirm-floor audit entries never show "下次先问我" or revoke ask-rule', () => {
    const confirmFloorEffects: EffectKind[] = ['sends-as-user', 'money', 'irreversible', 'public'];
    for (const effect of confirmFloorEffects) {
      const entry = makeAuditEntry({
        effect,
        canAskNextTime: true,
      });
      assert.equal(auditMod.isConfirmFloorEffect(effect), true);
      assert.equal(
        auditMod.shouldShowAskNextTime(entry),
        false,
        `confirm-floor effect ${effect} must never show "下次先问我"`,
      );

      const withRule = makeAuditEntry({ effect, askRuleId: 42 });
      assert.equal(
        auditMod.shouldShowRevokeAskRule(withRule),
        false,
        `confirm-floor effect ${effect} must never show revoke ask-rule`,
      );
    }

    const readOnly = makeAuditEntry({
      effect: 'read-only',
      canAskNextTime: true,
    });
    assert.equal(
      auditMod.shouldShowAskNextTime(readOnly),
      false,
      'read-only audit entries must never show "下次先问我"',
    );

    const normal = makeAuditEntry({
      effect: 'local-write',
      canAskNextTime: true,
    });
    assert.equal(auditMod.shouldShowAskNextTime(normal), true);
    assert.equal(auditMod.shouldShowRevokeAskRule(normal), false);

    const withAskRule = makeAuditEntry({
      effect: 'external-write',
      canAskNextTime: false,
      askRuleId: 7,
    });
    assert.equal(auditMod.shouldShowAskNextTime(withAskRule), false);
    assert.equal(auditMod.shouldShowRevokeAskRule(withAskRule), true);
  });

  test('partitionGroupEntries collapses workspace I/O separately from model/rule steps and buildAuditQueryParams formats #109 params', () => {
    const entries: AuditEntry[] = [
      makeAuditEntry({ id: 1, allowReason: 'workspace', what: '读取 package.json' }),
      makeAuditEntry({ id: 2, allowReason: 'workspace', what: '写入 src/index.ts' }),
      makeAuditEntry({ id: 3, allowReason: 'approval-model', what: '运行测试脚本' }),
      makeAuditEntry({ id: 4, decision: 'denied', decidedBy: 'user' }),
    ];
    const parts = auditMod.partitionGroupEntries(entries);
    assert.equal(parts.workspace.length, 2);
    assert.equal(parts.autoNonWorkspace.length, 1);
    assert.equal(parts.other.length, 1);

    const qs = auditMod.buildAuditQueryParams({
      filter: 'auto',
      range: 'today',
      q: '邮件',
      before: 100,
      limit: 50,
    });
    const parsed = new URLSearchParams(qs);
    assert.equal(parsed.get('groupBy'), 'task');
    assert.equal(parsed.get('filter'), 'auto');
    assert.equal(parsed.get('range'), 'today');
    assert.equal(parsed.get('q'), '邮件');
    assert.equal(parsed.get('before'), '100');
    assert.equal(parsed.get('limit'), '50');
  });

  test('settings groups cover every section in logical order and render grouped desktop + phone navigation', () => {
    const flattened = SETTINGS_GROUPS.flatMap((g) => g.sections);
    assert.deepEqual(flattened, SETTINGS_SECTIONS);
    assert.equal(new Set(flattened).size, SETTINGS_SECTIONS.length);
    assert.equal(SETTINGS_SECTIONS[0], 'assistant');
    assert.deepEqual(
      SETTINGS_GROUPS.map((g) => [g.id, [...g.sections]]),
      [
        ['core', ['assistant', 'workers', 'projects', 'approvals']],
        ['extensions', ['routines', 'plugins', 'skills', 'memory']],
        ['system', ['general', 'devices', 'records']],
      ],
    );

    const html = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'assistant',
        pathname: '/settings',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: undefined,
          connection: 'live',
        },
      }),
    );

    for (const group of SETTINGS_GROUPS) {
      const label = t(group.labelKey);
      assert.ok(html.includes(`aria-label="${label}"`), `desktop nav should group ${label}`);
      assert.ok(html.includes(`>${label}</h2>`), `phone directory should render group ${label}`);
    }
    // Unified titles across nav and phone directory.
    assert.ok(html.includes(`>${t('settings.nav.projects')}</span>`));
    assert.ok(html.includes(`>${t('settings.nav.approvals')}</span>`));
    assert.ok(html.includes(`>${t('settings.nav.general')}</span>`));
    assert.ok(html.includes(`>${t('settings.nav.records')}</span>`));
  });

  test('workers and projects render in separate sections with collapsed add forms, and plugins group active vs inactive', () => {
    const baseSettings: Settings = {
      assistant: {
        providers: ['openrouter'],
        subscriptions: [],
        gateways: [],
        gatewayUrls: {},
        gatewayKeys: [],
        hasKey: false,
        keys: [],
        signedIn: [],
        saved: [],
      },
      workers: {
        runtime: 'codex',
        runtimes: [{ name: 'codex', configurable: true }],
      },
      mounts: [],
      approvals: makeApprovals('auto'),
      grants: [],
      askRules: [],
      plugins: [
        {
          id: 'web',
          name: '联网搜索',
          summary: '搜索网页',
          on: true,
          programs: [],
          services: ['exa.ai'],
          effects: ['read-only'],
        },
        {
          id: 'github',
          name: 'GitHub',
          summary: '同步通知',
          on: false,
          programs: ['gh'],
          services: ['github.com'],
          effects: ['external-write'],
        },
      ],
      cleanup: {},
      devices: { connections: [], devices: [] },
    };

    const workersHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'workers',
        pathname: '/settings/workers',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: baseSettings,
          connection: 'live',
        },
      }),
    );
    assert.ok(workersHtml.includes(t('settings.workers.externalSection')));
    // Projects live in their own Settings -> Projects section now.
    assert.equal(workersHtml.includes(t('settings.projects.add')), false);

    const projectsHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'projects',
        pathname: '/settings/projects',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: baseSettings,
          connection: 'live',
        },
      }),
    );
    assert.ok(projectsHtml.includes(t('settings.nav.projects')));
    assert.ok(
      projectsHtml.includes(t('settings.projects.add')),
      'expected one-step new-project button',
    );
    assert.ok(projectsHtml.includes(t('settings.projects.empty')), 'expected empty state copy');
    // No upfront path form or mode picker at rest (DESIGN 1.1, 1.5).
    assert.equal(projectsHtml.includes(t('settings.mounts.pathPlaceholder')), false);
    assert.equal(projectsHtml.includes(t('settings.mounts.modeLabel')), false);

    // Populated projects show multi-folder type tags and quiet Edit / Delete actions.
    const populatedProjectsHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'projects',
        pathname: '/settings/projects',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: {
            ...baseSettings,
            projects: [
              {
                id: 'p1',
                name: '电商前后端',
                repositories: [
                  {
                    source: 'local',
                    ref: 'quokka',
                    path: '/home/me/quokka',
                    mode: 'git-worktree',
                    readonly: false,
                    available: true,
                  },
                  {
                    source: 'local',
                    ref: 'notes',
                    path: '/home/me/notes',
                    mode: 'read-write',
                    readonly: false,
                    available: true,
                  },
                ],
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-01T00:00:00Z',
              },
            ],
          },
          connection: 'live',
        },
      }),
    );
    assert.ok(populatedProjectsHtml.includes('电商前后端'));
    assert.ok(populatedProjectsHtml.includes(t('settings.projects.folderCount', { count: 2 })));
    assert.ok(populatedProjectsHtml.includes(t('settings.projects.typeGitWriteTag')));
    assert.ok(populatedProjectsHtml.includes(t('settings.projects.typeFolderWriteTag')));
    assert.ok(populatedProjectsHtml.includes(t('settings.dirs.edit')));
    assert.ok(populatedProjectsHtml.includes(t('settings.projects.deleteShort')));

    // Unified General section renders Appearance and Workspace Cleanup together.
    const generalHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'general',
        pathname: '/settings/general',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: baseSettings,
          connection: 'live',
        },
      }),
    );
    assert.ok(generalHtml.includes(t('settings.appearance.title')));
    assert.ok(generalHtml.includes(t('settings.cleanup.title')));

    // Unified Records section renders SegmentedControl switching between Audit and Usage.
    const recordsHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'records',
        pathname: '/settings/records',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: baseSettings,
          connection: 'live',
        },
      }),
    );
    assert.ok(recordsHtml.includes(t('settings.audit.title')));
    assert.ok(recordsHtml.includes(t('settings.usage.title')));

    const pluginsHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'plugins',
        pathname: '/settings/plugins',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: baseSettings,
          connection: 'live',
        },
      }),
    );
    assert.ok(pluginsHtml.includes(`>${t('settings.plugins.on')}</h3>`));
    assert.ok(pluginsHtml.includes(`>${t('settings.plugins.off')}</h3>`));
  });

  test('assistant settings renders background fast model hint for one model and selector for multiple saved models', () => {
    const baseAssistant: Settings['assistant'] = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      thinking: 'high',
      hasKey: true,
      keys: ['anthropic'],
      signedIn: [],
      saved: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', thinking: 'high' }],
      providers: ['anthropic', 'deepseek'],
      subscriptions: [],
      gateways: [],
      gatewayUrls: {},
      gatewayKeys: [],
    };
    const makeState = (assistant: Settings['assistant']) => ({
      items: [],
      approvals: {},
      settled: {},
      tasks: [],
      assistant: undefined,
      routines: undefined,
      settings: {
        assistant,
        workers: { runtime: 'codex', runtimes: [] },
        mounts: [],
        triage: { enabled: false },
        approvals: makeApprovals('auto'),
        grants: [],
        askRules: [],
        plugins: [],
        cleanup: {},
        devices: { connections: [], devices: [] },
      },
      connection: 'live' as const,
    });

    const oneModelHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'assistant',
        pathname: '/settings/assistant',
        search: '',
        state: makeState(baseAssistant),
      }),
    );
    assert.ok(oneModelHtml.includes(t('settings.assistant.fastModelTitle')));
    assert.ok(oneModelHtml.includes(t('settings.assistant.fastModelFollow')));
    assert.ok(oneModelHtml.includes(t('settings.assistant.fastModelHint')));

    const multiModelHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'assistant',
        pathname: '/settings/assistant',
        search: '',
        state: makeState({
          ...baseAssistant,
          keys: ['anthropic', 'deepseek'],
          saved: [
            { provider: 'anthropic', model: 'claude-sonnet-4-6', thinking: 'high' },
            { provider: 'deepseek', model: 'deepseek-chat', thinking: 'off' },
          ],
          fastModel: { provider: 'deepseek', model: 'deepseek-chat' },
        }),
      }),
    );
    assert.ok(multiModelHtml.includes(t('settings.assistant.fastModelTitle')));
    assert.ok(multiModelHtml.includes('deepseek-chat'));
    assert.equal(multiModelHtml.includes(t('settings.assistant.fastModelHint')), false);
  });

  test('Settings → Plugins renders custom stdio MCP plugins and collapsed Add Custom MCP button', () => {
    const html = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'plugins',
        pathname: '/settings/plugins',
        search: '',
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: {
            assistant: {
              thinking: 'low',
              hasKey: false,
              keys: [],
              signedIn: [],
              saved: [],
              providers: [],
              subscriptions: [],
              gateways: [],
              gatewayUrls: {},
              gatewayKeys: [],
            },
            workers: { runtime: 'codex', runtimes: [] },
            mounts: [],
            approvals: makeApprovals('auto'),
            grants: [],
            askRules: [],
            plugins: [
              {
                id: 'custom-playwright-1a2b',
                name: 'Playwright 浏览器',
                summary: t('plugin.custom.stdioSummary', {
                  command: 'npx -y @playwright/mcp@latest',
                }),
                on: true,
                programs: ['npx'],
                services: [],
                effects: ['external-write'],
                removable: true,
              },
            ],
            cleanup: {},
            devices: { connections: [], devices: [] },
          },
          connection: 'live' as const,
        },
      }),
    );
    assert.ok(html.includes(t('settings.plugins.addCustom')));
    assert.ok(html.includes('Playwright 浏览器'));
    assert.ok(html.includes('npx -y @playwright/mcp@latest'));
  });

  test('memoryDisplayLabel hides internal URIs, formats projects & local repos, and buildManualMemoryUri validates inputs', async () => {
    const { buildManualMemoryUri, memoryDisplayLabel } = await import('@quokka/client-core');
    assert.equal(memoryDisplayLabel({ uri: 'user/profile' }), undefined);
    assert.equal(memoryDisplayLabel({ uri: 'topics/发版' }), undefined);
    assert.equal(memoryDisplayLabel({ uri: 'repos/acme/app' }), 'acme/app');
    assert.equal(
      memoryDisplayLabel({ uri: 'repos/local/quokka' }),
      t('settings.memory.localRepoLabel', { name: 'quokka' }),
    );
    assert.equal(
      memoryDisplayLabel({ uri: 'projects/桌面端重构' }),
      t('settings.memory.projectLabel', { name: '桌面端重构' }),
    );

    assert.deepEqual(buildManualMemoryUri('user', ''), { ok: true, uri: 'user/profile' });
    assert.deepEqual(buildManualMemoryUri('repo', 'acme/app'), { ok: true, uri: 'repos/acme/app' });
    assert.deepEqual(buildManualMemoryUri('repo', 'quokka'), {
      ok: true,
      uri: 'repos/local/quokka',
    });
    assert.deepEqual(buildManualMemoryUri('project', '桌面端 重构'), {
      ok: true,
      uri: 'projects/桌面端-重构',
    });
    assert.deepEqual(buildManualMemoryUri('topic', '发版检查'), {
      ok: true,
      uri: 'topics/发版检查',
    });
    assert.deepEqual(buildManualMemoryUri('repo', ''), {
      ok: false,
      errorKey: 'settings.memory.addTargetRequired',
    });
    assert.deepEqual(buildManualMemoryUri('repo', 'a/b/c'), {
      ok: false,
      errorKey: 'settings.memory.addTargetRepoInvalid',
    });
    assert.deepEqual(buildManualMemoryUri('project', '../bad'), {
      ok: false,
      errorKey: 'settings.memory.addTargetInvalid',
    });
  });

  test('global search includes active and candidate long-term memory without exposing internal URIs', async () => {
    const { buildSearchGroups } = await import('../src/lib/search.ts');
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const iso = new Date(now - 60_000).toISOString();
    const memories = [
      {
        id: 'm1',
        uri: 'user/profile',
        scope: 'user' as const,
        abstract: '回复尽量简洁并用中文',
        overview: '不要加感叹号，优先给结论。',
        status: 'active' as const,
        origin: 'explicit' as const,
        evidenceCount: 1,
        firstSeenAt: iso,
        lastSeenAt: iso,
        validFrom: iso,
        sourceRefs: [],
        createdAt: iso,
        updatedAt: iso,
      },
      {
        id: 'm2',
        uri: 'projects/桌面端重构',
        scope: 'repo' as const,
        abstract: '桌面端统一使用 pnpm check',
        overview: '提交前必须跑完格式化与测试。',
        status: 'active' as const,
        origin: 'explicit' as const,
        evidenceCount: 1,
        firstSeenAt: iso,
        lastSeenAt: iso,
        validFrom: iso,
        sourceRefs: [],
        createdAt: iso,
        updatedAt: iso,
      },
      {
        id: 'm3',
        uri: 'topics/old',
        scope: 'topic' as const,
        abstract: '已归档的 pnpm 旧规则',
        overview: '过期内容',
        status: 'archived' as const,
        origin: 'dream' as const,
        evidenceCount: 1,
        firstSeenAt: iso,
        lastSeenAt: iso,
        validFrom: iso,
        sourceRefs: [],
        createdAt: iso,
        updatedAt: iso,
      },
    ];

    // Empty query keeps activity-only recents (memory is query-only).
    const empty = buildSearchGroups({
      tasks: [],
      routines: [],
      messages: [],
      memories,
      query: '',
      now,
    });
    assert.equal(
      empty.some((g) => g.kind === 'memory'),
      false,
    );

    // Matching query surfaces active memory, excludes archived, and never exposes raw URIs.
    const hits = buildSearchGroups({
      tasks: [],
      routines: [],
      messages: [],
      memories,
      query: 'pnpm',
      now,
    });
    const memGroup = hits.find((g) => g.kind === 'memory');
    assert.ok(memGroup);
    assert.equal(memGroup.items.length, 1);
    assert.equal(memGroup.items[0]!.targetPath, '/settings/memory');
    assert.ok(
      memGroup.items[0]!.detail.includes(t('settings.memory.projectLabel', { name: '桌面端重构' })),
    );
    assert.equal(memGroup.items[0]!.detail.includes('projects/'), false);

    const profileHits = buildSearchGroups({
      tasks: [],
      routines: [],
      messages: [],
      memories,
      query: '感叹号',
      now,
    });
    const profileGroup = profileHits.find((g) => g.kind === 'memory');
    assert.ok(profileGroup);
    assert.equal(profileGroup.items[0]!.detail, t('settings.memory.group.user'));
    assert.equal(profileGroup.items[0]!.detail.includes('user/profile'), false);
  });

  test('SettingsOverlay and SettingsPage render Claude-style modal chrome, dual-surface split, and phone sheet navigation', async () => {
    const overlayMod = await loadWebModule<typeof import('../src/components/settings-overlay.tsx')>(
      '/src/components/settings-overlay.tsx',
    );

    // Closed overlay renders nothing so Settings remains unmounted until opened.
    const closedHtml = renderToStaticMarkup(
      createElement(overlayMod.SettingsOverlay, {
        open: false,
        onClose: () => {},
        children: createElement('span', null, 'hidden-child'),
      }),
    );
    assert.equal(closedHtml, '');

    // Open overlay renders modal dialog over overlay.scrim with frameless titlebar clearance.
    const openHtml = renderToStaticMarkup(
      createElement(overlayMod.SettingsOverlay, {
        open: true,
        titleBar: 'mac-inset',
        onClose: () => {},
        children: createElement(settingsMod.SettingsPage, {
          section: 'workers',
          pathname: '/settings/workers',
          search: '',
          onClose: () => {},
          state: {
            items: [],
            approvals: {},
            settled: {},
            tasks: [],
            assistant: undefined,
            routines: undefined,
            settings: undefined,
            connection: 'live',
          },
        }),
      }),
    );

    assert.match(openHtml, /role="dialog"/);
    assert.match(openHtml, /aria-modal="true"/);
    assert.match(openHtml, /aria-labelledby="qk-settings-dialog-title"/);
    assert.match(openHtml, /bg-overlay-scrim/);
    assert.match(openHtml, /shadow-overlay/);
    assert.match(openHtml, /rounded-t-sheet/);
    assert.match(openHtml, /tablet:rounded-sheet/);
    assert.match(openHtml, /tablet:pt-10/);
    assert.match(openHtml, /id="qk-settings-dialog-title"/);
    // Dual-surface split: left rail on surface.page, right pane on surface.card, phone on surface.grouped.
    assert.match(openHtml, /border-r border-line bg-surface-page desktop:flex/);
    assert.match(openHtml, /bg-surface-grouped tablet:bg-surface-card/);
    // Quiet close action uses localized copy from string catalog.
    assert.ok(openHtml.includes(`aria-label="${t('settings.close')}"`));
    // Phone Level 2 subpage shows back link to Settings directory.
    assert.ok(openHtml.includes(`aria-label="${t('nav.backTo', { place: t('nav.settings') })}"`));

    // Phone Level 1 directory root omits the back-to-directory link while keeping close button.
    const rootHtml = renderToStaticMarkup(
      createElement(settingsMod.SettingsPage, {
        section: 'assistant',
        pathname: '/settings',
        search: '',
        onClose: () => {},
        state: {
          items: [],
          approvals: {},
          settled: {},
          tasks: [],
          assistant: undefined,
          routines: undefined,
          settings: undefined,
          connection: 'live',
        },
      }),
    );
    assert.equal(
      rootHtml.includes(`aria-label="${t('nav.backTo', { place: t('nav.settings') })}"`),
      false,
    );
    assert.ok(rootHtml.includes(`aria-label="${t('settings.close')}"`));
  });
});
