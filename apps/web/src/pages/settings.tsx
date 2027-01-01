// Settings (DESIGN 2, Today redesign §5.8): the main assistant's model, approval mode, confirm
// floor, standing permissions, ask rules, plugins, devices and task-grouped audit record. Each is
// changed only here (DESIGN 2: a setting has one home); `quokka assistant` stays for setting up
// without a browser. The API key is write-only: the page never sees the kept one.
import {
  forgetModel,
  startSignIn,
  replySignIn,
  cancelSignIn,
  modelChoices,
  revokeAskRule,
  revokeGrant,
  setApprovalMode,
  setAssistant,
  setFastModel,
  setCleanup,
  cancelPluginSetup,
  addCustomMcpPlugin,
  formatArgsText,
  formatEnvText,
  parseArgsText,
  parseEnvText,
  parseMcpServersJson,
  removePlugin,
  STDIO_MCP_TEMPLATES,
  openPluginBinding,
  removePluginBinding,
  startPluginSetup,
  setPlugin,
  setPluginConfig,
  setWorker,
  setWorkerConfig,
  updateWorker,
  workerModels,
  workerPostureSummary,
  type NeedsYouState,
} from '@quokka/client-core';
import type {
  ApprovalMode,
  AskRule,
  AuditFilter,
  EffectKind,
  Grant,
  GrantMemoryNote,
  ModelChoice,
  PluginBinding,
  PluginField,
  PluginSetup,
  PluginState,
  SavedModel,
  Settings,
  ThinkingLevel,
  WorkerChoice,
  WorkerModelCatalog,
} from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';
import {
  ArrowsClockwise,
  BookOpenText,
  Brain,
  CaretDown,
  CaretLeft,
  CaretRight,
  Check,
  CheckCircle,
  ClockCounterClockwise,
  Devices,
  Folders,
  Lock,
  Plug,
  Plus,
  Repeat,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  TerminalWindow,
  Warning,
  X,
  XCircle,
  type Icon as PhosphorIcon,
} from '@phosphor-icons/react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { SignedOut, SkeletonRows } from '../components/parts.tsx';
import {
  Alert,
  Button,
  buttonClass,
  cardClass,
  Chip,
  ConfirmDialog,
  fieldClass,
  IndeterminateProgressBar,
  LiveElapsed,
  MetaLine,
  ModelCombobox,
  noteClass,
  OfflineBanner,
  RadioMark,
  RowLink,
  SegmentedControl,
  SelectField,
  Switch,
  WorkingRing,
  useSettle,
} from '../components/ui.tsx';
import { useAppearance } from '../lib/appearance.ts';
import { handleSegmentedKeyDown, resolveSegmentedTabIndex } from '../lib/ui-primitives.ts';
import {
  navigateBack,
  normalizePlace,
  normalizeSettingsSection,
  onBackLinkClick,
  onLinkClick,
  onReplaceLinkClick,
  openedFrom,
  pathMatchesPlace,
  PATHS,
  replaceTo,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  settingsPath,
  type Place,
  type SettingsRecordsTab,
  type SettingsSection,
} from '../lib/router.ts';
import { dayAndTime } from '../lib/time.ts';
import {
  desktopBridge,
  type DesktopInfo,
  type DesktopUpdateCheckResult,
  type DesktopUpdateProgress,
} from '../lib/desktop.ts';
import { useNow } from '../lib/use-now.ts';
import { QrCode } from '../components/qr-code.tsx';
import { AppearanceSection } from './settings-appearance.tsx';
import { AuditTrail } from './settings-audit.tsx';
import { DevicesSection } from './settings-devices.tsx';
import { MemorySection } from './settings-memory.tsx';
import { ProjectsSection } from './settings-repos.tsx';
import { SkillsSection } from './settings-skills.tsx';
import { UsageSection } from './settings-usage.tsx';
import { RoutinesPage } from '../lib/page-loaders.ts';

type Result = { ok: true } | { ok: false; status: number; message?: string };
const problem = (result: Result, fallback: string = t('settings.failed')) =>
  result.ok
    ? undefined
    : result.status === 0
      ? t('needsYou.actOffline')
      : (result.message ?? fallback);

function Section({
  id,
  headingId,
  subtitle,
  children,
}: {
  id: string;
  headingId: string;
  subtitle?: string | undefined;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={headingId} className="flex flex-col gap-6">
      {subtitle && <p className="text-secondary text-text-secondary">{subtitle}</p>}
      {children}
    </section>
  );
}

/** How a subscription is named to the user: its plan, not pi's provider id. */
const SUBSCRIPTION_NAMES: Record<string, `settings.assistant.sub.${string}` & StringKey> = {
  anthropic: 'settings.assistant.sub.anthropic',
  openai: 'settings.assistant.sub.openai',
  'github-copilot': 'settings.assistant.sub.githubCopilot',
  'kimi-coding': 'settings.assistant.sub.kimiCoding',
  xai: 'settings.assistant.sub.xai',
};

const GATEWAY_NAMES: Record<string, `settings.assistant.gateway.${string}` & StringKey> = {
  magpie: 'settings.assistant.gateway.magpie',
  ollama: 'settings.assistant.gateway.ollama',
  lmstudio: 'settings.assistant.gateway.lmstudio',
  custom: 'settings.assistant.gateway.custom',
};

function subscriptionName(provider: string): string {
  const key = SUBSCRIPTION_NAMES[provider];
  return key ? t(key) : provider;
}

function gatewayName(provider: string): string {
  const key = GATEWAY_NAMES[provider];
  return key ? t(key) : provider;
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  deepseek: 'DeepSeek',
  moonshotai: 'Moonshot AI',
  'kimi-coding': 'Kimi Coding',
  zai: 'Z.ai',
  xai: 'xAI',
  groq: 'Groq',
  mistral: 'Mistral',
  minimax: 'MiniMax',
  qwen: 'Qwen',
  volcengine: 'Volcengine',
  cerebras: 'Cerebras',
  together: 'Together AI',
  fireworks: 'Fireworks AI',
  perplexity: 'Perplexity',
  bedrock: 'Amazon Bedrock',
  'amazon-bedrock': 'Amazon Bedrock',
  vertex: 'Google Vertex',
  'google-vertex': 'Google Vertex',
  'github-copilot': 'GitHub Copilot',
  siliconflow: 'SiliconFlow',
  dashscope: 'DashScope',
};

function providerDisplayName(provider: string): string {
  return PROVIDER_DISPLAY_NAMES[provider] ?? provider;
}

function gatewayUrlFor(setup: Settings['assistant'], provider: string): string {
  return (
    setup.gatewayUrls[provider] ??
    setup.gateways.find((g) => g.id === provider)?.defaultBaseUrl ??
    ''
  );
}

type Auth = 'key' | 'subscription' | 'gateway';
/** Gateways that run on this computer: Today's 用本地模型 opens on the first of these. */
const LOCAL_GATEWAYS = new Set(['ollama', 'lmstudio']);
const authOf = (entry: { auth?: string | undefined }): Auth =>
  entry.auth === 'subscription' || entry.auth === 'gateway' ? entry.auth : 'key';
const sameModel = (a: SavedModel, b: SavedModel) =>
  a.provider === b.provider && a.model === b.model && authOf(a) === authOf(b);

const DEFAULT_GATEWAY_THINKING: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high'];

/**
 * The main assistant's model. Once set it rests as one line with the current choice, followed by
 * saved models; subscription sign-in lives inside the unified model form rather than duplicating a
 * second entry point at the bottom (DESIGN 1.1, 2).
 */
function AssistantSetup({
  setup,
  initialAuth,
}: {
  setup: Settings['assistant'];
  /** The way in the person picked before arriving (Today's 填 API 密钥 / 用本地模型 / 用订阅登录). */
  initialAuth?: Auth | undefined;
}) {
  const configured = Boolean(setup.provider && setup.model);
  const activeSignIn = Boolean(setup.signIn && setup.signIn.step !== 'failed');
  const [editing, setEditing] = useState(!configured || activeSignIn);
  const [saved, setSaved] = useState(false);
  if (editing || !configured || activeSignIn)
    return (
      <div className="flex flex-col gap-4">
        <AssistantForm
          setup={setup}
          preferAuth={configured ? undefined : initialAuth}
          onSaved={() => {
            setEditing(false);
            setSaved(true);
          }}
          onCancel={configured && !activeSignIn ? () => setEditing(false) : undefined}
        />
        <p className="text-secondary text-text-secondary">
          {t('settings.assistant.autoApprovalNote')}
        </p>
      </div>
    );
  const current: SavedModel = {
    provider: setup.provider ?? '',
    model: setup.model ?? '',
    ...(setup.thinking ? { thinking: setup.thinking } : {}),
    ...(setup.auth ? { auth: setup.auth } : {}),
  };
  const others = setup.saved.filter((entry) => !sameModel(entry, current));
  return (
    <div className="flex flex-col gap-4">
      <div className={`${cardClass} overflow-hidden px-4 py-1 tablet:px-6`}>
        <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 py-3">
          <ModelSummary entry={current} current />
          {saved && (
            <p role="status" className="text-secondary text-text-secondary">
              {t('settings.assistant.saved')}
            </p>
          )}
          <Button
            variant="secondary"
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
          >
            {t('settings.assistant.change')}
          </Button>
        </div>
      </div>

      {others.length > 0 && (
        <div className="flex flex-col gap-3">
          <h3 className="text-secondary font-semibold text-text-secondary">
            {t('settings.assistant.savedTitle')}
          </h3>
          <ul className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}>
            {others.map((entry) => (
              <SavedModelRow
                key={`${authOf(entry)}:${entry.provider}/${entry.model}`}
                entry={entry}
                last={
                  !setup.saved.some(
                    (other) =>
                      other.provider === entry.provider &&
                      authOf(other) === authOf(entry) &&
                      other.model !== entry.model,
                  )
                }
                hasStoredCredential={
                  authOf(entry) === 'subscription'
                    ? setup.signedIn.includes(entry.provider)
                    : authOf(entry) === 'gateway'
                      ? setup.gatewayKeys.includes(entry.provider)
                      : setup.keys.includes(entry.provider)
                }
                onSwitched={() => setSaved(false)}
              />
            ))}
          </ul>
        </div>
      )}

      <FastModelCard setup={setup} />

      <p className="text-secondary text-text-secondary">
        {t('settings.assistant.autoApprovalNote')}
      </p>
    </div>
  );
}

const FAST_MODEL_FOLLOW = '__follow__';
const savedModelKey = (entry: SavedModel) => `${authOf(entry)}:${entry.provider}/${entry.model}`;

function paidByLabel(entry: SavedModel): string {
  const auth = authOf(entry);
  return auth === 'subscription'
    ? t('settings.assistant.subscriptionOf', { name: subscriptionName(entry.provider) })
    : auth === 'gateway'
      ? gatewayName(entry.provider)
      : entry.provider;
}

/** Optional fast background model selector (approval judge, triage, closure, history summaries). */
function FastModelCard({ setup }: { setup: Settings['assistant'] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const selectId = useId();
  const canPick = setup.saved.length > 1 || Boolean(setup.fastModel);
  const selectedValue = setup.fastModel ? savedModelKey(setup.fastModel) : FAST_MODEL_FOLLOW;
  const options = [
    { value: FAST_MODEL_FOLLOW, label: t('settings.assistant.fastModelFollow') },
    ...setup.saved.map((entry) => ({
      value: savedModelKey(entry),
      label: `${entry.model} (${paidByLabel(entry)})`,
    })),
  ];

  const onSelect = (next: string) => {
    if (busy || next === selectedValue) return;
    setBusy(true);
    setError(undefined);
    const req =
      next === FAST_MODEL_FOLLOW
        ? setFastModel({})
        : (() => {
            const matched = setup.saved.find((entry) => savedModelKey(entry) === next);
            if (!matched) return undefined;
            return setFastModel({
              provider: matched.provider,
              model: matched.model,
              auth: authOf(matched),
            });
          })();
    if (!req) {
      setBusy(false);
      return;
    }
    void req.then((result) => {
      setBusy(false);
      setError(problem(result));
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-secondary font-semibold text-text-secondary">
        {t('settings.assistant.fastModelTitle')}
      </h3>
      <div className={`${cardClass} flex flex-col gap-3 px-4 py-4 tablet:px-6`}>
        <p className="text-secondary text-text-secondary">
          {t('settings.assistant.fastModelBody')}
        </p>
        {canPick ? (
          <SelectField
            id={selectId}
            value={selectedValue}
            onValueChange={onSelect}
            options={options}
            disabled={busy}
            ariaLabel={t('settings.assistant.fastModelTitle')}
            mono={selectedValue !== FAST_MODEL_FOLLOW}
          />
        ) : (
          <div className="flex flex-col gap-1">
            <span className="text-body font-medium text-text-primary">
              {t('settings.assistant.fastModelFollow')}
            </span>
            <span className={noteClass}>{t('settings.assistant.fastModelHint')}</span>
          </div>
        )}
        <Alert message={error} />
      </div>
    </div>
  );
}

/** A model's name in the code face, and what pays for it and its thinking level beneath. */
function ModelSummary({ entry, current = false }: { entry: SavedModel; current?: boolean }) {
  const paidBy = paidByLabel(entry);
  return (
    <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
      <span className={`font-mono break-words ${current ? 'font-medium' : ''}`}>{entry.model}</span>
      <span className={noteClass}>
        {entry.thinking
          ? t('settings.assistant.summary', {
              provider: paidBy,
              thinking: t(`thinking.${entry.thinking}`),
            })
          : paidBy}
      </span>
    </div>
  );
}

/**
 * A model saved before: Use switches to it with its own key or sign-in and thinking level, no
 * form. Delete asks first, and says when the provider's key or sign-in goes with it.
 */
function SavedModelRow({
  entry,
  last,
  hasStoredCredential,
  onSwitched,
}: {
  entry: SavedModel;
  /** No other saved model uses this key or sign-in. */
  last: boolean;
  /** Whether a stored key or sign-in exists for this entry's provider. */
  hasStoredCredential: boolean;
  onSwitched: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const auth = authOf(entry);
  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1">
        <ModelSummary entry={entry} current />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            loading={busy && !confirmOpen}
            loadingLabel={t('settings.assistant.switching')}
            disabled={busy}
            aria-label={t('settings.assistant.useLabel', { model: entry.model })}
            onClick={() => {
              setBusy(true);
              void setAssistant({ provider: entry.provider, model: entry.model, auth }).then(
                (result) => {
                  setBusy(false);
                  setError(problem(result));
                  if (result.ok) onSwitched();
                },
              );
            }}
          >
            {t('settings.assistant.use')}
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            aria-label={t('settings.assistant.forgetLabel', { model: entry.model })}
            onClick={() => setConfirmOpen(true)}
          >
            {t('settings.assistant.forget')}
          </Button>
        </div>
      </div>
      <Alert message={error} />
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('settings.assistant.forgetConfirmTitle')}
        body={
          !last || !hasStoredCredential
            ? t('settings.assistant.forgetConfirmBody', { model: entry.model })
            : auth === 'subscription'
              ? t('settings.assistant.forgetConfirmBodySignIn', {
                  model: entry.model,
                  name: subscriptionName(entry.provider),
                })
              : t('settings.assistant.forgetConfirmBodyKey', {
                  model: entry.model,
                  provider: auth === 'gateway' ? gatewayName(entry.provider) : entry.provider,
                })
        }
        confirmLabel={t('settings.assistant.forget')}
        busyLabel={t('common.deleting')}
        destructive
        busy={busy}
        onConfirm={() => {
          setBusy(true);
          void forgetModel(entry.provider, entry.model, auth).then((result) => {
            setBusy(false);
            setConfirmOpen(false);
            setError(problem(result));
          });
        }}
      />
    </li>
  );
}

/**
 * Signing in to a subscription, in place of the key field. Before the first press it says what the
 * sign-in borrows and what the vendor may think of it (DESIGN 1.3); then it shows the vendor's link
 * or code, and takes back what the sign-in asks for.
 */
function SubscriptionSignIn({
  provider,
  setup,
}: {
  provider: string;
  setup: Settings['assistant'];
}) {
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const answerId = useId();
  const name = subscriptionName(provider);
  const run = (work: Promise<Result>) => {
    setBusy(true);
    void work.then((result) => {
      setBusy(false);
      setError(problem(result));
    });
  };
  if (setup.signedIn.includes(provider))
    return (
      <p className="flex items-center gap-2 text-secondary text-text-secondary">
        <CheckCircle aria-hidden size={16} className="shrink-0 text-status-done" />
        {t('settings.signIn.signedIn', { name })}
      </p>
    );
  const signIn = setup.signIn?.provider === provider ? setup.signIn : undefined;
  if (!signIn || signIn.step === 'failed')
    return (
      <div className="flex flex-col gap-3 rounded-card border border-status-needs-you px-4 py-4">
        <p className="flex items-start gap-2 text-secondary text-text-primary">
          <Warning aria-hidden size={16} className="mt-1 shrink-0 text-status-needs-you" />
          {t('settings.signIn.warning', { name })}
        </p>
        {signIn?.step === 'failed' && (
          <div className="flex flex-col gap-1">
            <Alert message={signIn.reason} />
            {signIn.detail && (
              <p
                className={`${noteClass} max-h-48 overflow-y-auto font-mono [overflow-wrap:anywhere]`}
              >
                {signIn.detail}
              </p>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" disabled={busy} onClick={() => run(startSignIn(provider))}>
            {signIn ? t('settings.signIn.retry') : t('settings.signIn.start', { name })}
          </Button>
        </div>
        <Alert message={error} />
      </div>
    );
  const question = signIn.question;
  const options = question?.options ?? [];
  const picked = answer || options[0]?.id || '';
  // Not a form: this sits inside the Settings form, and browsers drop a nested one.
  const submit = () => {
    if (!question) return;
    const value = question.kind === 'select' ? picked : answer;
    setAnswer('');
    run(replySignIn(value));
  };
  return (
    <div className="flex flex-col gap-3 rounded-card border border-line px-4 py-4">
      {signIn.step === 'link' && signIn.url && (
        <div className="flex flex-col gap-2">
          <a
            href={signIn.url}
            target="_blank"
            rel="noreferrer noopener"
            className={buttonClass('primary', 'self-start')}
          >
            {t('settings.signIn.openLink')}
          </a>
          <p className={noteClass}>{t('settings.signIn.linkHelp')}</p>
        </div>
      )}
      {signIn.step === 'code' && signIn.url && (
        <div className="flex flex-col gap-2">
          <p className="text-secondary text-text-secondary">{t('settings.signIn.codeHelp')}</p>
          <a
            href={signIn.url}
            target="_blank"
            rel="noreferrer noopener"
            className="font-mono break-all text-accent underline"
          >
            {signIn.url}
          </a>
          {signIn.code && (
            <span className="self-start rounded-mark bg-surface-sunken px-3 py-2 font-mono text-title font-semibold">
              {signIn.code}
            </span>
          )}
        </div>
      )}
      {(signIn.step === 'starting' || signIn.step === 'waiting') && !question && (
        <p
          role="status"
          className="inline-flex items-center gap-2 text-secondary text-text-secondary"
        >
          <WorkingRing size="sm" tone="accent" />
          <span>{t('settings.signIn.starting')}</span>
        </p>
      )}
      {question && (
        <div className="flex flex-col gap-2">
          <label htmlFor={answerId} className="text-secondary font-medium">
            {question.kind === 'code'
              ? t('settings.signIn.answerCode')
              : question.kind === 'select'
                ? t('settings.signIn.answerSelect')
                : t('settings.signIn.answerText')}
          </label>
          {question.kind === 'select' ? (
            <SelectField
              id={answerId}
              value={picked}
              options={options.map((o) => ({ value: o.id, label: o.label }))}
              onValueChange={setAnswer}
            />
          ) : (
            <input
              id={answerId}
              type={question.kind === 'secret' ? 'password' : 'text'}
              value={answer}
              placeholder={question.placeholder}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              onChange={(event) => setAnswer(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                submit();
              }}
              className={`${fieldClass} font-mono`}
            />
          )}
          <p className={noteClass}>
            {t('settings.signIn.vendorSays', { message: question.message })}
          </p>
          <Button variant="secondary" disabled={busy} className="self-start" onClick={submit}>
            {t('settings.signIn.submit')}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" disabled={busy} onClick={() => run(cancelSignIn())}>
          {t('settings.signIn.cancel')}
        </Button>
      </div>
      <Alert message={error} />
    </div>
  );
}

/**
 * How the model is paid for, then provider, model, thinking level, and the key or the sign-in. The
 * key field is empty and only replaces the kept key when filled. The level offers only what the
 * picked model supports.
 */
function AssistantForm({
  setup,
  preferAuth,
  onSaved,
  onCancel,
}: {
  setup: Settings['assistant'];
  /** Opens on this way of connecting instead of the saved one; only used before a model is set. */
  preferAuth?: Auth | undefined;
  onSaved: () => void;
  /** Absent until a model is set: there is nothing to go back to. */
  onCancel: (() => void) | undefined;
}) {
  const initialAuth = preferAuth ?? authOf(setup);
  const initialProvider =
    (preferAuth ? undefined : setup.provider) ??
    (initialAuth === 'gateway'
      ? preferAuth === 'gateway'
        ? (setup.gateways.find((g) => LOCAL_GATEWAYS.has(g.id))?.id ??
          setup.gateways[0]?.id ??
          'ollama')
        : (setup.gateways[0]?.id ?? 'magpie')
      : initialAuth === 'subscription'
        ? (setup.subscriptions[0] ?? '')
        : (setup.providers[0] ?? ''));
  const [auth, setAuth] = useState<Auth>(initialAuth);
  const [provider, setProvider] = useState(initialProvider);
  const [baseUrl, setBaseUrl] = useState(
    initialAuth === 'gateway' ? (setup.baseUrl ?? gatewayUrlFor(setup, initialProvider)) : '',
  );
  const [model, setModel] = useState(setup.model ?? '');
  const [thinking, setThinking] = useState<ThinkingLevel | undefined>(setup.thinking);
  const [visionOverride, setVisionOverride] = useState<boolean | undefined>(() => {
    const match = setup.saved.find(
      (entry) =>
        authOf(entry) === initialAuth &&
        entry.provider === initialProvider &&
        entry.model === (setup.model ?? ''),
    );
    return match?.vision;
  });
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | undefined>();
  const [probeSeq, setProbeSeq] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const ids = {
    provider: useId(),
    baseUrl: useId(),
    model: useId(),
    thinking: useId(),
    key: useId(),
  };
  const providers =
    auth === 'subscription'
      ? setup.subscriptions
      : auth === 'gateway'
        ? setup.gateways.map((g) => g.id)
        : setup.providers;
  // Each provider keeps its own key; one already kept need not be typed again.
  const hasStoredKey =
    auth === 'gateway' ? setup.gatewayKeys.includes(provider) : setup.keys.includes(provider);
  const needsKey = auth === 'key' && !hasStoredKey;
  const signedIn = setup.signedIn.includes(provider);
  // Unknown until the model is one the provider lists; keep the saved level visible while loading
  // to avoid layout flicker on initial render.
  const selectedChoice = choices.find((choice) => choice.id === model.trim());
  const listedLevels = selectedChoice?.thinking ?? [];
  const levels =
    listedLevels.length > 0
      ? listedLevels
      : auth === 'gateway'
        ? DEFAULT_GATEWAY_THINKING
        : choices.length === 0 && setup.thinking && model.trim() === setup.model
          ? [setup.thinking]
          : [];
  // A level the model lacks falls to its lowest, as the daemon would.
  const level = thinking && levels.includes(thinking) ? thinking : levels[0];
  const savedMatch = setup.saved.find(
    (entry) =>
      authOf(entry) === auth && entry.provider === provider && entry.model === model.trim(),
  );
  const effectiveVision =
    visionOverride ??
    savedMatch?.vision ??
    selectedChoice?.vision ??
    (provider === setup.provider && model.trim() === setup.model ? setup.vision : undefined) ??
    false;

  const authOptions = useMemo(
    () => [
      { value: 'key' as const, label: t('settings.assistant.authKey') },
      { value: 'subscription' as const, label: t('settings.assistant.authSubscription') },
      { value: 'gateway' as const, label: t('settings.assistant.authGateway') },
    ],
    [],
  );
  const providerOptions = useMemo(
    () =>
      providers.map((p) => ({
        value: p,
        label:
          auth === 'subscription'
            ? subscriptionName(p)
            : auth === 'gateway'
              ? gatewayName(p)
              : providerDisplayName(p),
      })),
    [auth, providers],
  );
  const thinkingOptions = useMemo(
    () => levels.map((l) => ({ value: l, label: t(`thinking.${l}`) })),
    [levels],
  );

  // Saved elsewhere, such as with `quokka assistant`: start from what is saved.
  // Nothing saved yet: keep the way in the person picked on Today.
  useEffect(() => {
    const nextAuth = setup.provider ? authOf(setup) : (preferAuth ?? authOf(setup));
    setAuth(nextAuth);
    if (setup.provider) {
      setProvider(setup.provider);
      if (nextAuth === 'gateway') {
        setBaseUrl(setup.baseUrl ?? gatewayUrlFor(setup, setup.provider));
      }
    }
    if (setup.model) setModel(setup.model);
    if (setup.thinking) setThinking(setup.thinking);
    const savedCurrent = setup.saved.find(
      (entry) =>
        authOf(entry) === nextAuth &&
        entry.provider === setup.provider &&
        entry.model === setup.model,
    );
    setVisionOverride(savedCurrent?.vision);
  }, [setup.provider, setup.model, setup.thinking, setup.auth, setup.baseUrl, setup.saved]);

  // Refetch built-in models whenever provider/auth changes; for gateways, probe when switching
  // gateway or when the user presses Refresh (avoiding a request on every keystroke in baseUrl).
  const probeUrlRef = useRef(baseUrl);
  probeUrlRef.current = baseUrl;
  const probeKeyRef = useRef(key);
  probeKeyRef.current = key;

  useEffect(() => {
    let current = true;
    setChoices([]);
    setModelsError(undefined);
    if (!provider) return;
    if (auth === 'gateway') {
      const targetUrl = probeUrlRef.current.trim() || gatewayUrlFor(setup, provider);
      if (!targetUrl) {
        setLoadingModels(false);
        return;
      }
      setLoadingModels(true);
      void modelChoices(provider, 'gateway', {
        baseUrl: targetUrl,
        ...(probeKeyRef.current.trim() ? { key: probeKeyRef.current.trim() } : {}),
      }).then((result) => {
        if (!current) return;
        setLoadingModels(false);
        if (result.ok) {
          setChoices(result.value);
          setModelsError(undefined);
        } else {
          setModelsError(problem(result, t('settings.assistant.gatewayRefreshFailed')));
        }
      });
      return () => {
        current = false;
      };
    }
    setLoadingModels(false);
    void modelChoices(provider, auth).then((result) => {
      if (current && result.ok) setChoices(result.value);
    });
    return () => {
      current = false;
    };
  }, [provider, auth, probeSeq]);

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (auth === 'subscription' && !signedIn) {
          setError(t('settings.signIn.needed'));
          return;
        }
        if (auth === 'gateway' && !baseUrl.trim()) {
          setError(t('settings.assistant.gatewayUrlRequired'));
          return;
        }
        if (!model.trim()) {
          setError(t('settings.assistant.modelRequired'));
          return;
        }
        if (auth === 'key' && needsKey && !key.trim()) {
          setError(t('settings.assistant.keyRequired'));
          return;
        }
        setError(undefined);
        setSaving(true);
        void setAssistant({
          provider,
          model: model.trim(),
          auth,
          ...(auth === 'gateway' && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...((auth === 'key' || auth === 'gateway') && key && !clearKey ? { key } : {}),
          ...(auth === 'gateway' && clearKey ? { clearKey: true } : {}),
          ...(level ? { thinking: level } : {}),
          ...(visionOverride !== undefined ? { vision: visionOverride } : {}),
        }).then((result) => {
          setSaving(false);
          setError(problem(result));
          if (result.ok) {
            setKey('');
            setClearKey(false);
            onSaved();
          }
        });
      }}
      className="flex flex-col gap-6"
    >
      {/* The header already names the model once it is set up. */}
      {!(setup.provider && setup.model) && (
        <p className={noteClass}>{t('settings.assistant.notSet')}</p>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <SegmentedControl<Auth>
          aria-label={t('settings.assistant.auth')}
          value={auth}
          options={authOptions}
          className="w-full [&>button]:flex-1"
          onChange={(nextAuth) => {
            setAuth(nextAuth);
            const list =
              nextAuth === 'subscription'
                ? setup.subscriptions
                : nextAuth === 'gateway'
                  ? setup.gateways.map((g) => g.id)
                  : setup.providers;
            const nextProvider = list.includes(provider) ? provider : (list[0] ?? '');
            if (nextProvider !== provider) {
              setProvider(nextProvider);
              setModel('');
              setVisionOverride(undefined);
            }
            if (nextAuth === 'gateway') {
              const nextUrl = gatewayUrlFor(setup, nextProvider);
              probeUrlRef.current = nextUrl;
              setBaseUrl(nextUrl);
            }
            setKey('');
            setClearKey(false);
            setError(undefined);
            setModelsError(undefined);
          }}
        />
      </div>
      <div className="grid gap-4 tablet:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="flex min-w-0 flex-col gap-1">
          <label
            id={`${ids.provider}-label`}
            htmlFor={ids.provider}
            className="text-secondary font-medium"
          >
            {auth === 'subscription'
              ? t('settings.assistant.subscription')
              : auth === 'gateway'
                ? t('settings.assistant.gateway')
                : t('settings.assistant.provider')}
          </label>
          <SelectField
            id={ids.provider}
            ariaLabelledBy={`${ids.provider}-label`}
            value={provider}
            options={providerOptions}
            onValueChange={(next) => {
              setProvider(next);
              setModel('');
              setVisionOverride(undefined);
              if (auth === 'gateway') {
                const nextUrl = gatewayUrlFor(setup, next);
                probeUrlRef.current = nextUrl;
                setBaseUrl(nextUrl);
              }
              setKey('');
              setClearKey(false);
              setError(undefined);
              setModelsError(undefined);
            }}
          />
        </div>
        {auth === 'gateway' ? (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={ids.baseUrl} className="text-secondary font-medium">
              {t('settings.assistant.gatewayUrl')}
            </label>
            <div className="flex min-w-0 items-center gap-2">
              <input
                id={ids.baseUrl}
                type="url"
                required
                value={baseUrl}
                placeholder={
                  provider === 'custom'
                    ? t('settings.assistant.gatewayUrlCustomPlaceholder')
                    : t('settings.assistant.gatewayUrlPlaceholder')
                }
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                }}
                className={`${fieldClass} min-w-0 flex-1 font-mono`}
              />
              <Button
                variant="secondary"
                disabled={loadingModels || !baseUrl.trim()}
                onClick={() => {
                  probeUrlRef.current = baseUrl;
                  probeKeyRef.current = key;
                  setProbeSeq((n) => n + 1);
                }}
                className="shrink-0"
              >
                <ArrowsClockwise
                  aria-hidden
                  size={16}
                  className={loadingModels ? 'animate-spin motion-reduce:animate-none' : undefined}
                />
                {t('settings.assistant.refreshModels')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={ids.model} className="text-secondary font-medium">
              {t('settings.assistant.model')}
            </label>
            <ModelCombobox
              id={ids.model}
              value={model}
              choices={choices}
              required
              placeholder={t('settings.assistant.modelPlaceholder')}
              onChange={(next) => {
                setModel(next);
              }}
            />
          </div>
        )}
      </div>
      {auth === 'gateway' && (
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={ids.model} className="text-secondary font-medium">
            {t('settings.assistant.model')}
          </label>
          <ModelCombobox
            id={ids.model}
            value={model}
            choices={choices}
            required
            placeholder={t('settings.assistant.modelPlaceholder')}
            onChange={(next) => {
              setModel(next);
              setVisionOverride(undefined);
            }}
          />
          {loadingModels ? (
            <p role="status" className={noteClass}>
              {t('settings.assistant.refreshingModels')}
            </p>
          ) : modelsError ? (
            <p role="status" className="text-caption text-status-needs-you">
              {modelsError}
            </p>
          ) : choices.length > 0 ? (
            <p className={noteClass}>
              {t('settings.assistant.gatewayModelsHint', { count: choices.length })}
            </p>
          ) : (
            <p className={noteClass}>{t('settings.assistant.gatewayModelsManual')}</p>
          )}
        </div>
      )}
      {/* Show while loading the saved level or whenever the model offers more than one level. */}
      {(levels.length > 1 || (choices.length === 0 && levels.length === 1)) && level && (
        <div className="flex min-w-0 flex-col gap-1">
          <label
            id={`${ids.thinking}-label`}
            htmlFor={ids.thinking}
            className="text-secondary font-medium"
          >
            {t('settings.assistant.thinking')}
          </label>
          <SelectField
            id={ids.thinking}
            ariaLabelledBy={`${ids.thinking}-label`}
            value={level}
            disabled={auth !== 'gateway' && choices.length === 0}
            options={thinkingOptions}
            className="w-full tablet:max-w-xs"
            onValueChange={(next) => {
              setThinking(next as ThinkingLevel);
            }}
          />
        </div>
      )}
      {(auth === 'gateway' || model.trim().length > 0) && (
        <div className="flex min-h-11 items-center justify-between gap-4 rounded-card border border-line bg-surface-sunken px-4 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-secondary font-medium text-text-primary">
              {t('settings.assistant.visionOverride')}
            </span>
            <span className={noteClass}>{t('settings.assistant.visionOverrideHint')}</span>
          </div>
          <Switch
            checked={effectiveVision}
            onCheckedChange={(checked) => setVisionOverride(checked)}
            aria-label={t('settings.assistant.visionOverride')}
          />
        </div>
      )}
      {auth === 'subscription' ? (
        <SubscriptionSignIn provider={provider} setup={setup} />
      ) : (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={ids.key} className="text-secondary font-medium">
              {auth === 'gateway'
                ? t('settings.assistant.gatewayKey')
                : t('settings.assistant.key')}
            </label>
            {auth === 'gateway' && hasStoredKey && !key && (
              <button
                type="button"
                onClick={() => setClearKey((prev) => !prev)}
                className="min-h-11 px-1 text-caption text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
              >
                {clearKey
                  ? t('settings.assistant.clearKeyPending')
                  : t('settings.assistant.clearKey')}
              </button>
            )}
          </div>
          <input
            id={ids.key}
            type="password"
            required={needsKey}
            value={key}
            placeholder={
              auth === 'gateway'
                ? hasStoredKey && !clearKey
                  ? t('settings.assistant.keyKept')
                  : t('settings.assistant.gatewayKeyOptional')
                : needsKey
                  ? t('settings.assistant.keyNeeded')
                  : t('settings.assistant.keyKept')
            }
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            onChange={(event) => {
              setKey(event.target.value);
              if (event.target.value) setClearKey(false);
            }}
            className={`${fieldClass} font-mono`}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="primary"
          loading={saving}
          loadingLabel={t('settings.assistant.saving')}
          disabled={auth === 'subscription' && !signedIn}
        >
          {t('settings.assistant.save')}
        </Button>
        {onCancel && (
          <Button variant="secondary" disabled={saving} onClick={onCancel}>
            {t('settings.assistant.cancel')}
          </Button>
        )}
      </div>
      <Alert message={error} />
    </form>
  );
}

export const CONFIRM_FLOOR_KEYS = [
  'settings.approvals.confirmFloor.send',
  'settings.approvals.confirmFloor.public',
  'settings.approvals.confirmFloor.money',
  'settings.approvals.confirmFloor.deleteCloud',
  'settings.approvals.confirmFloor.credentials',
] as const;

/**
 * Compact single-row worker posture strip on Settings → Approvals (DESIGN 1, 2, 5): surfaces the
 * default external CLI's sandbox & native approval posture alongside a direct link to Workers,
 * without repeating Quokka's own mode or Confirm Floor controls directly below it.
 */
export function SafetyPostureSummary({ workers }: { workers: Settings['workers'] }) {
  const defaultWorker = workers.runtimes.find(
    (rt) => rt.name === workers.runtime && rt.unavailable === undefined,
  );
  const posture = defaultWorker ? workerPostureSummary(defaultWorker) : undefined;

  return (
    <div
      aria-label={t('settings.approvals.postureTitle')}
      className={`${cardClass} flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 tablet:px-6`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-secondary font-medium text-text-primary">
          {defaultWorker
            ? t('settings.approvals.postureWorker', { runtime: defaultWorker.name })
            : t('settings.approvals.postureWorkerNone')}
        </span>
        {posture && (
          <span
            className={
              'inline-flex w-fit items-center gap-1 rounded-mark px-2 py-0.5 text-caption font-medium ' +
              (posture.tone === 'caution'
                ? 'bg-status-needs-you-soft text-status-needs-you'
                : 'bg-surface-sunken text-text-secondary')
            }
          >
            {posture.tone === 'caution' ? (
              <Warning aria-hidden size={13} className="shrink-0" />
            ) : (
              <ShieldCheck aria-hidden size={13} className="shrink-0" />
            )}
            <span>{posture.label}</span>
          </span>
        )}
      </div>
      <a
        href={settingsPath('workers')}
        onClick={onReplaceLinkClick(settingsPath('workers'))}
        className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-button px-2 text-secondary font-medium text-accent transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <span>{t('settings.approvals.postureManageWorker')}</span>
        <CaretRight aria-hidden size={14} className="shrink-0" />
      </a>
    </div>
  );
}

/** Always-visible explanation of confirm-floor operations (Settings board, PRODUCT 5, #117). */
export function ConfirmFloorCard() {
  return (
    <div className={`${cardClass} flex flex-col gap-3 px-4 py-5 tablet:px-6`}>
      <span className="font-semibold text-text-primary">
        {t('settings.approvals.confirmFloorTitle')}
      </span>
      <span className="text-secondary text-text-secondary">
        {t('settings.approvals.confirmFloorBody')}
      </span>
      <ul className="flex list-disc flex-col gap-1 pl-5 text-secondary text-text-primary">
        {CONFIRM_FLOOR_KEYS.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
    </div>
  );
}

export function ApprovalModes({ approvals }: { approvals: Settings['approvals'] }) {
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const options: {
    mode: ApprovalMode;
    title: `settings.mode.${ApprovalMode}`;
    body: 'settings.mode.askBody' | 'settings.mode.autoBody' | 'settings.mode.fullBody';
    subBody?: 'settings.approvals.autoSubBody';
    unavailable: string | undefined;
  }[] = [
    {
      mode: 'auto',
      title: 'settings.mode.auto',
      body: 'settings.mode.autoBody',
      subBody: 'settings.approvals.autoSubBody',
      unavailable: approvals.auto ? undefined : t('settings.mode.autoNeedsModel'),
    },
    {
      mode: 'ask',
      title: 'settings.mode.ask',
      body: 'settings.mode.askBody',
      unavailable: undefined,
    },
    {
      mode: 'full',
      title: 'settings.mode.full',
      body: 'settings.mode.fullBody',
      unavailable: undefined,
    },
  ];
  const radioRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const modeHeadingId = useId();
  const pickMode = (mode: ApprovalMode, disabled: boolean) => {
    if (disabled || saving || approvals.mode === mode) return;
    setSaving(true);
    setError(undefined);
    void setApprovalMode(mode).then((result) => {
      setSaving(false);
      setError(problem(result));
    });
  };
  const radioOptions = options.map((opt) => ({
    value: opt.mode,
    label: t(opt.title),
    disabled: saving || opt.unavailable !== undefined,
  }));
  const tabIndexTarget = resolveSegmentedTabIndex(radioOptions, approvals.mode, saving);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <h3 id={modeHeadingId} className="text-secondary font-semibold text-text-secondary">
          {t('settings.approvals.title')}
        </h3>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p className={noteClass}>{t('settings.approvals.scopeNote')}</p>
          <a
            href={settingsPath('workers')}
            onClick={onLinkClick(settingsPath('workers'))}
            className={buttonClass('link', 'min-h-11 px-0')}
          >
            <span>{t('settings.approvals.workersLink')}</span>
            <CaretRight aria-hidden size={16} className="shrink-0" />
          </a>
        </div>
        <div role="radiogroup" aria-labelledby={modeHeadingId} className="flex flex-col gap-2">
          {options.map(({ mode, title, body, subBody, unavailable: reason }, index) => {
            const unavailable = reason !== undefined;
            const checked = approvals.mode === mode;
            return (
              <div key={mode} className="flex flex-col gap-2">
                <button
                  ref={(el) => {
                    radioRefs.current[index] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  disabled={saving || unavailable}
                  tabIndex={index === tabIndexTarget ? 0 : -1}
                  onClick={() => pickMode(mode, unavailable)}
                  onKeyDown={(event) => {
                    handleSegmentedKeyDown({
                      options: radioOptions,
                      currentIndex: index,
                      value: approvals.mode,
                      disabled: saving,
                      event,
                      focusOption: (nextIndex) => radioRefs.current[nextIndex]?.focus(),
                      onChange: (nextMode) => pickMode(nextMode, false),
                    });
                  }}
                  className={
                    'flex min-h-16 w-full items-start gap-3 rounded-card px-4 py-3 text-left transition-colors ' +
                    (checked
                      ? 'border-2 border-accent bg-accent-soft text-text-primary'
                      : 'border border-line bg-surface-card text-text-primary') +
                    (unavailable
                      ? ' cursor-not-allowed opacity-60'
                      : checked
                        ? ' cursor-pointer'
                        : ' cursor-pointer hover:bg-surface-sunken')
                  }
                >
                  <span className="mt-1">
                    <RadioMark checked={checked} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-semibold">{t(title)}</span>
                    <span className="text-secondary text-text-secondary">{t(body)}</span>
                    {subBody && !reason && (
                      <span className="mt-1 text-secondary text-text-secondary">{t(subBody)}</span>
                    )}
                    {reason && (
                      <span className="mt-1 text-caption break-words text-text-muted">
                        {reason}
                      </span>
                    )}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {approvals.mode === 'full' && (
        <div
          role="note"
          className="flex items-start gap-2 rounded-card bg-status-needs-you-soft px-4 py-3 text-secondary text-text-primary"
        >
          <Warning aria-hidden size={16} className="mt-1 shrink-0 text-status-needs-you" />
          <span>{t('settings.approvals.fullWarn')}</span>
        </div>
      )}

      <ConfirmFloorCard />

      <a
        href="/settings/records?range=today"
        onClick={onLinkClick('/settings/records?range=today')}
        className={buttonClass('link', 'min-h-11 self-start')}
      >
        <span>{t('settings.approvals.seeTodayAudit')}</span>
        <CaretRight aria-hidden size={16} className="shrink-0" />
      </a>

      <Alert message={error} />
    </div>
  );
}

const WORKER_BODY: Record<
  string,
  | 'settings.workers.agy'
  | 'settings.workers.pi'
  | 'settings.workers.codex'
  | 'settings.workers.claude'
> = {
  agy: 'settings.workers.agy',
  pi: 'settings.workers.pi',
  codex: 'settings.workers.codex',
  claude: 'settings.workers.claude',
};

const THINKING_LABELS = {
  none: 'thinking.none',
  off: 'thinking.off',
  minimal: 'thinking.minimal',
  low: 'thinking.low',
  medium: 'thinking.medium',
  high: 'thinking.high',
  xhigh: 'thinking.xhigh',
  max: 'thinking.max',
  ultra: 'thinking.ultra',
} as const;

function workerThinkingLabel(level: string): string {
  const key = THINKING_LABELS[level as keyof typeof THINKING_LABELS];
  return key ? t(key) : level;
}

function workerConfigSummary(runtime: WorkerChoice): string {
  const parts: string[] = [];
  if (runtime.model && runtime.thinking) {
    parts.push(
      t('settings.workers.summary', {
        model: runtime.model,
        thinking: workerThinkingLabel(runtime.thinking),
      }),
    );
  } else if (runtime.model) {
    parts.push(runtime.model);
  } else if (runtime.thinking) {
    parts.push(
      t('settings.workers.summaryThinkingOnly', {
        thinking: workerThinkingLabel(runtime.thinking),
      }),
    );
  } else {
    parts.push(t('settings.workers.followDefault'));
  }
  if (runtime.approvalModes !== undefined) {
    if (runtime.approvalModes.length === 0) {
      parts.push(t('settings.workers.approvalNoneShort'));
    } else {
      const activeId = runtime.approvalMode ?? runtime.defaultApprovalMode;
      const matched = runtime.approvalModes.find((m) => m.id === activeId);
      if (matched) {
        parts.push(t('settings.workers.approvalSummary', { mode: matched.label }));
      }
    }
  }
  return parts.join(' · ');
}

const DETECTED_BODY: Record<
  string,
  | 'settings.workers.detected.claude'
  | 'settings.workers.detected.codex'
  | 'settings.workers.detected.opencode'
  | 'settings.workers.detected.gemini'
> = {
  claude: 'settings.workers.detected.claude',
  codex: 'settings.workers.detected.codex',
  opencode: 'settings.workers.detected.opencode',
  gemini: 'settings.workers.detected.gemini',
};

/** Per-runtime optional model and thinking level override (DESIGN 1.1, 1.4, 13). */
function WorkerConfigPanel({ runtime }: { runtime: WorkerChoice }) {
  const [catalog, setCatalog] = useState<WorkerModelCatalog | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [model, setModel] = useState(runtime.model ?? '');
  const [thinking, setThinking] = useState(runtime.thinking ?? '');
  const [approvalMode, setApprovalMode] = useState(
    runtime.approvalMode ?? runtime.defaultApprovalMode ?? '',
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();
  const ids = { model: useId(), thinking: useId(), approvalMode: useId() };

  useEffect(() => {
    setModel(runtime.model ?? '');
    setThinking(runtime.thinking ?? '');
    setApprovalMode(runtime.approvalMode ?? runtime.defaultApprovalMode ?? '');
  }, [runtime.model, runtime.thinking, runtime.approvalMode, runtime.defaultApprovalMode]);

  const loadCatalog = (refresh: boolean) => {
    setLoading(true);
    setLoadError(undefined);
    return workerModels(runtime.name, refresh).then((result) => {
      setLoading(false);
      if (result.ok) {
        setCatalog(result.value);
        setLoadError(
          result.value.error
            ? t('settings.workers.modelLoadFailed', { detail: result.value.error })
            : undefined,
        );
      } else {
        setLoadError(problem(result, t('settings.loadFailed')));
      }
    });
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(undefined);
    void workerModels(runtime.name, false).then((result) => {
      if (!active) return;
      setLoading(false);
      if (result.ok) {
        setCatalog(result.value);
        setLoadError(
          result.value.error
            ? t('settings.workers.modelLoadFailed', { detail: result.value.error })
            : undefined,
        );
      } else {
        setLoadError(problem(result));
      }
    });
    return () => {
      active = false;
    };
  }, [runtime.name]);

  const choices = catalog?.models ?? [];
  const trimmedModel = model.trim();
  const activeChoice = useMemo(() => {
    if (trimmedModel) return choices.find((c) => c.id === trimmedModel);
    return (
      (catalog?.currentModel ? choices.find((c) => c.id === catalog.currentModel) : undefined) ??
      choices.find((c) => c.isDefault) ??
      choices.find((c) => c.thinking.length > 0)
    );
  }, [choices, trimmedModel, catalog?.currentModel]);

  const supportedThinking = useMemo(() => {
    if (activeChoice) return activeChoice.thinking;
    if (thinking) return [thinking];
    return [];
  }, [activeChoice, thinking]);

  const effectiveThinking =
    thinking && (supportedThinking.length === 0 || supportedThinking.includes(thinking))
      ? thinking
      : '';

  const defaultThinkingLabel = activeChoice?.defaultThinking
    ? t('settings.workers.followDefaultCurrent', {
        current: workerThinkingLabel(activeChoice.defaultThinking),
      })
    : catalog?.currentThinking && !trimmedModel
      ? t('settings.workers.followDefaultCurrent', {
          current: workerThinkingLabel(catalog.currentThinking),
        })
      : t('settings.workers.followDefault');

  const thinkingOptions = useMemo(
    () => [
      { value: '', label: defaultThinkingLabel },
      ...supportedThinking.map((lvl) => ({ value: lvl, label: workerThinkingLabel(lvl) })),
    ],
    [defaultThinkingLabel, supportedThinking],
  );

  const modelPlaceholder = catalog?.currentModel
    ? t('settings.workers.followDefaultCurrent', { current: catalog.currentModel })
    : t('settings.workers.followDefault');

  const approvalModes = runtime.approvalModes;
  const activeApprovalMode =
    approvalModes?.find((m) => m.id === approvalMode) ?? approvalModes?.[0];
  const initialApprovalMode = runtime.approvalMode ?? runtime.defaultApprovalMode ?? '';

  const dirty =
    trimmedModel !== (runtime.model ?? '') ||
    effectiveThinking !== (runtime.thinking ?? '') ||
    (approvalModes !== undefined &&
      approvalModes.length > 0 &&
      approvalMode !== initialApprovalMode);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setSaving(true);
        setSaved(false);
        setSaveError(undefined);
        void setWorkerConfig(runtime.name, {
          model: trimmedModel || null,
          thinking: effectiveThinking || null,
          ...(approvalModes && approvalModes.length > 0
            ? { approvalMode: approvalMode || null }
            : {}),
        }).then((result) => {
          setSaving(false);
          setSaveError(problem(result));
          if (result.ok) setSaved(true);
        });
      }}
      className="flex flex-col gap-3 border-t border-line bg-surface-sunken/40 px-4 py-4"
    >
      {approvalModes !== undefined && (
        <div className="flex flex-col gap-1">
          <label
            htmlFor={ids.approvalMode}
            className="text-secondary font-medium text-text-secondary"
          >
            {t('settings.workers.approvalMode')}
          </label>
          {approvalModes.length > 0 ? (
            <>
              <SelectField
                id={ids.approvalMode}
                value={approvalMode}
                onValueChange={(next) => {
                  setApprovalMode(next);
                  setSaving(true);
                  setSaved(false);
                  setSaveError(undefined);
                  void setWorkerConfig(runtime.name, {
                    model: trimmedModel || null,
                    thinking: effectiveThinking || null,
                    approvalMode: next || null,
                  }).then((result) => {
                    setSaving(false);
                    setSaveError(problem(result));
                    if (result.ok) setSaved(true);
                  });
                }}
                options={approvalModes.map((m) => ({ value: m.id, label: m.label }))}
              />
              {activeApprovalMode && (
                <span className={noteClass}>{activeApprovalMode.description}</span>
              )}
              <span className="text-caption text-text-muted">
                {t('settings.workers.approvalNativeNote', { runtime: runtime.name })}
              </span>
            </>
          ) : (
            <span className={noteClass}>{t('settings.workers.approvalNone')}</span>
          )}
        </div>
      )}
      {loading && !catalog ? (
        <div className="flex flex-col gap-2">
          <span className={noteClass}>{t('settings.workers.loadingModels')}</span>
          <SkeletonRows count={2} />
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.model} className="text-secondary font-medium text-text-secondary">
              {t('settings.workers.model')}
            </label>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <ModelCombobox
                  id={ids.model}
                  value={model}
                  onChange={(next) => {
                    setModel(next);
                    setSaved(false);
                    const nextChoice = choices.find((c) => c.id === next.trim());
                    if (nextChoice && thinking && !nextChoice.thinking.includes(thinking)) {
                      setThinking('');
                    }
                  }}
                  choices={choices}
                  placeholder={modelPlaceholder}
                />
              </div>
              {trimmedModel && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setModel('');
                    setSaved(false);
                  }}
                >
                  {t('settings.workers.followDefault')}
                </Button>
              )}
              <button
                type="button"
                disabled={loading}
                aria-label={t('settings.workers.refresh')}
                title={t('settings.workers.refresh')}
                onClick={() => void loadCatalog(true)}
                className="flex size-11 shrink-0 items-center justify-center rounded-button border border-line bg-surface-card text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-50"
              >
                <ArrowsClockwise
                  aria-hidden
                  size={16}
                  className={loading ? 'animate-spin motion-reduce:animate-none' : ''}
                />
              </button>
            </div>
            {!loading && choices.length === 0 && !loadError && (
              <span className={noteClass}>{t('settings.workers.noModels')}</span>
            )}
          </div>

          {supportedThinking.length > 0 && (
            <div className="flex flex-col gap-1">
              <label
                htmlFor={ids.thinking}
                className="text-secondary font-medium text-text-secondary"
              >
                {t('settings.workers.thinking')}
              </label>
              <SelectField
                id={ids.thinking}
                value={effectiveThinking}
                onValueChange={(next) => {
                  setThinking(next);
                  setSaving(true);
                  setSaved(false);
                  setSaveError(undefined);
                  void setWorkerConfig(runtime.name, {
                    model: trimmedModel || null,
                    thinking: next || null,
                  }).then((result) => {
                    setSaving(false);
                    setSaveError(problem(result));
                    if (result.ok) setSaved(true);
                  });
                }}
                options={thinkingOptions}
              />
            </div>
          )}

          <Alert message={loadError} />
          <Alert message={saveError} />

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              loading={saving}
              loadingLabel={t('common.saving')}
              disabled={!dirty}
            >
              {t('settings.workers.save')}
            </Button>
            {saved && (
              <span role="status" className="text-secondary text-text-secondary">
                {t('settings.workers.saved')}
              </span>
            )}
          </div>
        </>
      )}
    </form>
  );
}

/** Which agent new tasks go to; one the assistant names for a task still wins. */
function WorkerChoices({ workers }: { workers: Settings['workers'] }) {
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState<string | undefined>();
  const [updating, setUpdating] = useState<Record<string, boolean>>({});
  const [updateNote, setUpdateNote] = useState<Record<string, { ok: boolean; text: string }>>({});
  const name = useId();
  const detectedInstalled = (workers.detected ?? []).filter((agent) => agent.installed);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <h3 className="text-secondary font-semibold text-text-secondary">
          {t('settings.workers.externalSection')}
        </h3>
        <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
          {workers.runtimes.map((runtime) => {
            const body = WORKER_BODY[runtime.name];
            const checked = workers.runtime === runtime.name && runtime.unavailable === undefined;
            const disabled = saving || runtime.unavailable !== undefined;
            const canConfigure = runtime.unavailable === undefined && runtime.configurable === true;
            const canUpdate = runtime.unavailable === undefined && runtime.updatable === true;
            const isOpen = expanded === runtime.name && canConfigure;
            const isUpdating = updating[runtime.name] === true || runtime.updating === true;
            const note = updateNote[runtime.name];
            const versionLabel = runtime.version
              ? `v${runtime.version.replace(/^v/i, '')}`
              : undefined;
            const posture =
              runtime.unavailable === undefined ? workerPostureSummary(runtime) : undefined;
            return (
              <div key={runtime.name} className="flex flex-col">
                <div
                  className={
                    'flex flex-wrap items-start justify-between gap-3 px-4 py-4 transition-colors tablet:flex-nowrap ' +
                    (runtime.unavailable ? 'text-text-muted' : 'hover:bg-surface-sunken/50')
                  }
                >
                  <label
                    className={
                      'flex min-w-0 flex-1 gap-3 rounded-row has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent ' +
                      (runtime.unavailable ? '' : 'cursor-pointer')
                    }
                  >
                    <input
                      type="radio"
                      name={name}
                      value={runtime.name}
                      checked={checked}
                      disabled={disabled}
                      onChange={() => {
                        setSaving(true);
                        void setWorker(runtime.name).then((result) => {
                          setSaving(false);
                          setError(problem(result));
                        });
                      }}
                      className="sr-only"
                    />
                    <RadioMark checked={checked} />
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-medium">{runtime.name}</span>
                        {runtime.unavailable === undefined && versionLabel && (
                          <span className="rounded-mark bg-surface-sunken px-2 py-1 font-mono text-caption text-text-secondary">
                            {versionLabel}
                          </span>
                        )}
                        {runtime.unavailable === undefined && (
                          <span className="inline-flex items-center gap-1 text-secondary text-status-done">
                            <Check aria-hidden size={16} className="shrink-0" />
                            {t('settings.workers.ready')}
                          </span>
                        )}
                        {posture && (
                          <span
                            className={
                              'inline-flex items-center gap-1 rounded-mark px-2 py-0.5 text-caption font-medium ' +
                              (posture.tone === 'caution'
                                ? 'bg-status-needs-you-soft text-status-needs-you'
                                : 'bg-surface-sunken text-text-secondary')
                            }
                          >
                            {posture.tone === 'caution' ? (
                              <Warning aria-hidden size={14} className="shrink-0" />
                            ) : (
                              <ShieldCheck aria-hidden size={14} className="shrink-0" />
                            )}
                            <span>{posture.label}</span>
                          </span>
                        )}
                      </span>
                      <span className={noteClass}>{t(body ?? 'settings.workers.other')}</span>
                      {canConfigure && (
                        <span className="font-mono text-caption break-words text-text-muted">
                          {workerConfigSummary(runtime)}
                        </span>
                      )}
                      {runtime.unavailable && (
                        <span className="text-caption break-words text-text-muted">
                          {runtime.unavailable}
                        </span>
                      )}
                      {note && (
                        <span
                          role={note.ok ? 'status' : 'alert'}
                          className={
                            'text-caption break-words ' +
                            (note.ok ? 'text-text-secondary' : 'text-status-failed')
                          }
                        >
                          {note.text}
                        </span>
                      )}
                    </span>
                  </label>
                  {(canUpdate || canConfigure) && (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {canUpdate && (
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={isUpdating}
                          onClick={() => {
                            setUpdating((prev) => ({ ...prev, [runtime.name]: true }));
                            setUpdateNote((prev) => {
                              const next = { ...prev };
                              delete next[runtime.name];
                              return next;
                            });
                            void updateWorker(runtime.name).then((result) => {
                              setUpdating((prev) => ({ ...prev, [runtime.name]: false }));
                              setUpdateNote((prev) => ({
                                ...prev,
                                [runtime.name]: result.ok
                                  ? { ok: true, text: result.value.message }
                                  : { ok: false, text: problem(result) ?? t('settings.failed') },
                              }));
                            });
                          }}
                          className="inline-flex items-center gap-2"
                        >
                          {isUpdating && (
                            <ArrowsClockwise
                              aria-hidden
                              size={16}
                              className="animate-spin motion-reduce:animate-none"
                            />
                          )}
                          <span>
                            {t(
                              isUpdating ? 'settings.workers.updating' : 'settings.workers.update',
                            )}
                          </span>
                          {isUpdating && (
                            <LiveElapsed
                              since={runtime.updatingSince}
                              thresholdSec={2}
                              prefix="· "
                            />
                          )}
                        </Button>
                      )}
                      {canConfigure && (
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setExpanded(isOpen ? undefined : runtime.name)}
                        >
                          {t(isOpen ? 'settings.workers.collapse' : 'settings.workers.configure')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                {isOpen && <WorkerConfigPanel runtime={runtime} />}
              </div>
            );
          })}
          {error && (
            <div className="px-4 py-3">
              <Alert message={error} />
            </div>
          )}
        </div>
        {detectedInstalled.length > 0 && (
          <div className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden`}>
            <h3 className="px-4 py-3 text-secondary font-medium text-text-secondary">
              {t('settings.workers.detectedTitle')}
            </h3>
            {detectedInstalled.map((agent) => {
              const descKey = DETECTED_BODY[agent.name];
              return (
                <div
                  key={agent.name}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="font-mono font-medium text-text-primary">{agent.name}</span>
                    {descKey && <span className={noteClass}>{t(descKey)}</span>}
                  </div>
                  <span className="rounded-mark bg-surface-sunken px-2 py-1 text-caption text-text-secondary">
                    {t('settings.workers.comingSoon')}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        <div className="flex items-start gap-2 text-secondary text-text-secondary">
          <Lock aria-hidden size={16} className="mt-1 shrink-0" />
          <span>{t('settings.workers.cliNote')}</span>
        </div>
      </div>
    </div>
  );
}

const CLEANUP_DAYS = [1, 3, 7, 14, 30];
const DEFAULT_CLEANUP_DAYS = 7;

/** Workspace cleanup: immediate-effect Switch + retention days with secondary 更改 button (#117). */
function Cleanup({
  cleanup,
  keptWorkspaces = 0,
}: {
  cleanup: Settings['cleanup'];
  keptWorkspaces?: number;
}) {
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [editingDays, setEditingDays] = useState(false);
  const ids = { title: useId(), days: useId() };
  const days = cleanup.workspaceDays;
  const save = (next: number | undefined, closeEditor = false) => {
    setSaving(true);
    setError(undefined);
    void setCleanup(next).then((result) => {
      setSaving(false);
      setError(problem(result));
      if (result.ok && closeEditor) setEditingDays(false);
    });
  };
  const choices =
    days === undefined || CLEANUP_DAYS.includes(days)
      ? CLEANUP_DAYS
      : [...CLEANUP_DAYS, days].sort((a, b) => a - b);
  const dayOptions = useMemo(
    () =>
      choices.map((n) => ({ value: String(n), label: t('settings.cleanup.days', { days: n }) })),
    [choices],
  );
  return (
    <div
      className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}
    >
      <div className="flex min-h-14 items-center gap-3 py-3">
        <span id={ids.title} className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium text-text-primary">{t('settings.cleanup.workspaces')}</span>
          <span className="text-secondary text-text-secondary">{t('settings.cleanup.body')}</span>
        </span>
        <Switch
          checked={days !== undefined}
          disabled={saving}
          aria-labelledby={ids.title}
          onCheckedChange={(checked) => {
            if (!checked) setEditingDays(false);
            save(checked ? DEFAULT_CLEANUP_DAYS : undefined);
          }}
        />
      </div>
      {days !== undefined && (
        <div className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 py-3">
          <span className="flex min-w-0 flex-1 basis-52 flex-col">
            <label htmlFor={ids.days} className="font-medium text-text-primary">
              {t('settings.cleanup.after')}
            </label>
            <span className="text-secondary text-text-secondary">
              {t('settings.cleanup.days', { days })}
            </span>
          </span>
          {editingDays ? (
            <div className="flex flex-wrap items-center gap-2">
              <SelectField
                id={ids.days}
                value={String(days)}
                disabled={saving}
                options={dayOptions}
                className="w-28"
                onValueChange={(next) => save(Number(next), true)}
              />
              <Button variant="ghost" disabled={saving} onClick={() => setEditingDays(false)}>
                {t('common.cancel')}
              </Button>
            </div>
          ) : (
            <Button variant="secondary" disabled={saving} onClick={() => setEditingDays(true)}>
              {t('settings.cleanup.change')}
            </Button>
          )}
        </div>
      )}
      {keptWorkspaces > 0 && (
        <p className="py-3 text-secondary text-text-secondary">
          {t('settings.cleanup.keptWorkspaces', { count: keptWorkspaces })}
        </p>
      )}
      {error && (
        <div className="py-3">
          <Alert message={error} />
        </div>
      )}
    </div>
  );
}

/**
 * The user's own profile memory names the program this grant runs (#204): show the sentence beside
 * the grant so a preference and a grant that disagree can be seen together. The gate does not read
 * memory; the user decides whether to keep the grant (DESIGN 1.3, 12).
 */
export function GrantMemoryNoteLine({ note }: { note: GrantMemoryNote }) {
  const href = settingsPath('memory');
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-secondary text-text-secondary">
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
        {t('settings.grants.memoryNote', { program: note.program, text: note.text })}
      </span>
      <a
        href={href}
        onClick={onLinkClick(href)}
        className="inline-flex min-h-11 items-center text-accent hover:underline"
      >
        {t('settings.grants.memoryNoteLink')}
      </a>
    </div>
  );
}

function GrantRow({ grant }: { grant: Grant }) {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const scope =
    grant.taskId === undefined
      ? t('settings.grants.always')
      : grant.taskTitle
        ? t('settings.grants.task', { title: grant.taskTitle })
        : t('settings.grants.taskGone');
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 py-3">
      <div className="flex min-w-0 flex-1 basis-52 flex-col">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium break-words text-text-primary">{grant.what}</span>
          <span className="rounded-mark bg-surface-sunken px-2 py-0.5 text-caption text-text-secondary">
            {t(
              grant.taskId === undefined
                ? 'settings.approvals.grantAlwaysScope'
                : 'settings.approvals.grantTaskScope',
            )}
          </span>
        </div>
        <MetaLine
          // An "always" grant covers every task, so it is not labelled with the workspace it came
          // from (PRODUCT 5).
          items={grant.taskId === undefined ? [scope] : [grant.where, scope]}
          className="text-secondary break-words text-text-secondary"
        />
        {grant.memoryNote && <GrantMemoryNoteLine note={grant.memoryNote} />}
        <Alert message={error} />
      </div>
      <Button
        variant="ghost"
        disabled={busy}
        aria-label={t('settings.grants.revokeLabel', { what: grant.what })}
        onClick={() => setConfirmOpen(true)}
      >
        {t('settings.grants.revoke')}
      </Button>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('settings.grants.revokeConfirmTitle')}
        body={t('settings.grants.revokeConfirmBody', { what: grant.what })}
        confirmLabel={t('settings.grants.revoke')}
        destructive
        busy={busy}
        onConfirm={() => {
          setBusy(true);
          void revokeGrant(grant.id).then((result) => {
            setBusy(false);
            setConfirmOpen(false);
            setError(problem(result));
          });
        }}
      />
    </li>
  );
}

function AskRuleRow({ rule }: { rule: AskRule }) {
  const settle = useSettle();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 py-3">
      <div className="flex min-w-0 flex-1 basis-52 flex-col">
        <span className="font-medium break-words text-text-primary">{rule.what}</span>
        <MetaLine
          items={[rule.target, rule.tool]}
          className="font-mono text-caption break-words text-text-muted"
        />
        <Alert message={error} />
      </div>
      <Button
        variant="ghost"
        disabled={busy}
        aria-label={t('settings.askRules.revokeLabel', { what: rule.what })}
        onClick={settle.guard(
          () => {
            if (busy) return;
            setBusy(true);
            setError(undefined);
            void revokeAskRule(rule.id).then((result) => {
              setBusy(false);
              setError(problem(result));
            });
          },
          { moves: true },
        )}
      >
        {t('audit.action.revokeRule')}
      </Button>
    </li>
  );
}

const EFFECT: Record<EffectKind, Extract<StringKey, `effect.${string}`>> = {
  'read-only': 'effect.readOnly',
  'local-write': 'effect.localWrite',
  'external-write': 'effect.externalWrite',
  'sends-as-user': 'effect.sendsAsUser',
  irreversible: 'effect.irreversible',
  money: 'effect.money',
  public: 'effect.public',
};

/** The health of an open plugin's event source. Its group already says whether it is on. */
function PluginStatus({ plugin }: { plugin: PluginState }) {
  const health = plugin.health;
  if (!plugin.on || !health) return null;
  if (health.status === 'error')
    return (
      <span className="flex min-w-0 items-start gap-1.5 text-status-failed">
        <XCircle aria-hidden size={16} className="mt-0.5 shrink-0" />
        <span className="min-w-0 line-clamp-3 [overflow-wrap:anywhere]">
          {health.detail ?? t('settings.plugins.on')}
        </span>
      </span>
    );
  return (
    <span className="flex items-center gap-1.5 text-text-secondary">
      <CheckCircle aria-hidden size={16} className="shrink-0 text-status-done" />
      {t(health.status === 'ok' ? 'settings.sources.ok' : 'settings.sources.idle')}
    </span>
  );
}

/**
 * What the user fills in for a plugin, drawn from the fields it declares (PRODUCT 7: plugins bring
 * no interface of their own). Secrets are write-only: the field starts empty and only replaces the
 * kept value when filled, like the assistant's key.
 */
function PluginFields({ id, fields }: { id: string; fields: PluginField[] }) {
  const base = useId();
  const initial = () =>
    Object.fromEntries(
      fields.map((f) => [
        f.key,
        f.kind === 'secret'
          ? ''
          : (f.value ?? (f.kind === 'choice' ? f.options?.[0]?.value : '') ?? ''),
      ]),
    );
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const change = (key: string, value: string) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setSaved(false);
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setSaving(true);
        setSaved(false);
        void setPluginConfig(id, values).then((result) => {
          setSaving(false);
          setError(problem(result));
          if (result.ok) {
            setValues((prev) =>
              Object.fromEntries(
                Object.entries(prev).map(([key, value]) => [
                  key,
                  fields.find((f) => f.key === key)?.kind === 'secret' ? '' : value,
                ]),
              ),
            );
            setSaved(true);
          }
        });
      }}
      className="flex flex-col gap-3 border-t border-line pt-3"
    >
      <div className="grid gap-3 tablet:grid-cols-2">
        {fields.map((field) => {
          const fieldId = `${base}-${field.key}`;
          const hintId = `${fieldId}-hint`;
          return (
            <div key={field.key} className="flex min-w-0 flex-col gap-1">
              <label htmlFor={fieldId} className="text-secondary font-medium">
                {field.label}
              </label>
              {field.kind === 'choice' ? (
                <SelectField
                  id={fieldId}
                  value={values[field.key] ?? ''}
                  options={field.options ?? []}
                  onValueChange={(next) => change(field.key, next)}
                />
              ) : (
                <input
                  id={fieldId}
                  type={field.kind === 'secret' ? 'password' : 'text'}
                  value={values[field.key] ?? ''}
                  placeholder={
                    field.kind === 'secret' && field.set ? t('settings.plugins.secretKept') : ''
                  }
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  aria-describedby={field.hint ? hintId : undefined}
                  onChange={(event) => change(field.key, event.target.value)}
                  className={`${fieldClass} font-mono`}
                />
              )}
              {field.hint && (
                <p id={hintId} className="text-caption break-words text-text-muted">
                  {field.hint}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          variant="secondary"
          loading={saving}
          loadingLabel={t('common.saving')}
        >
          {t('settings.plugins.save')}
        </Button>
        <p role="status" className="text-secondary text-text-secondary">
          {saved ? t('settings.plugins.saved') : ''}
        </p>
      </div>
      <Alert message={error} />
    </form>
  );
}

/**
 * Who the plugin answers on its service, such as the user's Feishu account (PRODUCT 6). The user
 * opens a one-time code here and sends it from there; unbinding asks first.
 */
function PluginBindingBlock({ plugin, binding }: { plugin: PluginState; binding: PluginBinding }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const now = useNow(15_000);
  const run = (work: () => Promise<Result>) => {
    setBusy(true);
    void work().then((result) => {
      setBusy(false);
      setConfirmOpen(false);
      setError(problem(result));
    });
  };
  const code =
    binding.code && binding.expiresAt && Date.parse(binding.expiresAt) > now
      ? { code: binding.code, expiresAt: binding.expiresAt }
      : undefined;
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-1 text-secondary font-medium break-words">
          {binding.bound
            ? t('settings.plugins.boundTo', { who: binding.bound })
            : t('settings.plugins.notBound')}
        </span>
        {plugin.on ? (
          <>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => run(() => openPluginBinding(plugin.id))}
            >
              {t(code || binding.bound ? 'settings.plugins.newCode' : 'settings.plugins.openCode')}
            </Button>
            {binding.bound && (
              <Button variant="secondary" disabled={busy} onClick={() => setConfirmOpen(true)}>
                {t('settings.plugins.unbind')}
              </Button>
            )}
          </>
        ) : (
          <span className="text-caption text-text-muted">{t('settings.plugins.turnOnFirst')}</span>
        )}
      </div>
      {code && plugin.on && (
        <div className="flex flex-col gap-1 rounded-row bg-surface-sunken px-3 py-3">
          <span className="font-mono text-title font-semibold">{code.code}</span>
          <span className="text-secondary text-text-secondary">{binding.hint}</span>
          <span className="inline-flex items-center gap-2 text-caption text-text-muted">
            <WorkingRing size="xs" tone="accent" />
            <span>{t('settings.plugins.waitingBind')}</span>
            <span aria-hidden>·</span>
            <span>
              {t('settings.plugins.codeExpires', { time: dayAndTime(code.expiresAt, now) })}
            </span>
          </span>
        </div>
      )}
      <Alert message={error} />
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('settings.op.pluginUnbound', { name: plugin.name })}
        body={t('settings.plugins.unbindConfirmBody')}
        confirmLabel={t('settings.plugins.unbind')}
        destructive
        busy={busy}
        onConfirm={() => run(() => removePluginBinding(plugin.id))}
      />
    </div>
  );
}

/**
 * A plugin's one-step setup, such as creating a Feishu app by scanning (PRODUCT 6). The code shows
 * once the service hands over the link; on a phone the link opens the service's app directly. It
 * is the main action until the plugin is set up.
 */
function PluginSetupBlock({ plugin, setup }: { plugin: PluginState; setup: PluginSetup }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const now = useNow(15_000);
  const set = plugin.binding?.bound !== undefined || (plugin.fields ?? []).some((f) => f.set);
  const run = (work: () => Promise<Result>) => {
    setBusy(true);
    void work().then((result) => {
      setBusy(false);
      setError(problem(result));
    });
  };
  const browser = setup.mode === 'browser';
  const link =
    setup.url && setup.expiresAt && Date.parse(setup.expiresAt) > now
      ? { url: setup.url, expiresAt: setup.expiresAt }
      : undefined;
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3">
      {link ? (
        <div className="flex flex-col gap-4 tablet:flex-row tablet:items-start">
          {!browser && <QrCode value={link.url} label={t('settings.plugins.setupQr')} />}
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <p className="font-medium">
              {t(browser ? 'settings.plugins.setupBrowserPrompt' : 'settings.plugins.setupScan')}
            </p>
            <p className="text-secondary break-words text-text-secondary">{setup.hint}</p>
            <p className="inline-flex items-center gap-2 text-caption text-text-muted">
              <WorkingRing size="xs" tone="accent" />
              <span>{t('settings.plugins.waitingScan')}</span>
              <span aria-hidden>·</span>
              <span>
                {t('settings.plugins.setupExpires', { time: dayAndTime(link.expiresAt, now) })}
              </span>
            </p>
            <div className="flex flex-wrap gap-3">
              <a
                href={link.url}
                target="_blank"
                rel="noreferrer noopener"
                className={buttonClass(browser ? 'primary' : 'secondary')}
              >
                {t(browser ? 'settings.plugins.setupOpenBrowser' : 'settings.plugins.setupOpen')}
              </a>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => run(() => cancelPluginSetup(plugin.id))}
              >
                {t('settings.plugins.setupCancel')}
              </Button>
            </div>
          </div>
        </div>
      ) : setup.running ? (
        <div className="flex flex-wrap items-center gap-3">
          <p
            role="status"
            className="inline-flex items-center gap-2 text-secondary text-text-secondary"
          >
            <WorkingRing size="sm" tone="accent" />
            <span>
              {t(
                browser ? 'settings.plugins.setupBrowserWaiting' : 'settings.plugins.setupWaiting',
              )}
            </span>
          </p>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => run(() => cancelPluginSetup(plugin.id))}
          >
            {t('settings.plugins.setupCancel')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant={set ? 'secondary' : 'primary'}
            loading={busy}
            loadingLabel={t('common.starting')}
            onClick={() => run(() => startPluginSetup(plugin.id))}
          >
            {setup.failed
              ? t(browser ? 'settings.plugins.setupBrowserAgain' : 'settings.plugins.setupAgain')
              : setup.label}
          </Button>
          {!set && (
            <span className="min-w-0 flex-1 text-secondary break-words text-text-secondary">
              {setup.hint}
            </span>
          )}
        </div>
      )}
      <Alert message={setup.failed ?? error} />
    </div>
  );
}

/**
 * One plugin (PRODUCT 7), folded to its name, what it is for and its health. Turning it on sits inside the fold, under
 * what it runs, reaches and can do, so those are seen first (DESIGN 1.3). Turning it off asks
 * first, since its Needs you items and grants go with it.
 */
function PluginRow({ plugin }: { plugin: PluginState }) {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  // Folded at rest; open while a setup is under way or the plugin needs fixing, so neither hides.
  const [open, setOpen] = useState(
    () =>
      Boolean(plugin.setup?.running || plugin.setup?.url || plugin.setup?.failed) ||
      plugin.health?.status === 'error',
  );
  const panelId = useId();
  const turn = (on: boolean) => {
    setBusy(true);
    void setPlugin(plugin.id, on).then((result) => {
      setBusy(false);
      setConfirmOpen(false);
      setError(result.ok ? undefined : (problem(result) ?? t('settings.plugins.failed')));
    });
  };
  const reach: [
    'settings.plugins.runs' | 'settings.plugins.reaches' | 'settings.plugins.can',
    ReactNode,
  ][] = [
    [
      'settings.plugins.runs',
      plugin.programs.map((program) => (
        <code key={program} className="font-mono [overflow-wrap:anywhere]">
          {program}
        </code>
      )),
    ],
    ['settings.plugins.reaches', plugin.services.join('、')],
    ['settings.plugins.can', plugin.effects.map((effect) => t(EFFECT[effect])).join('、')],
  ];
  return (
    <li className="flex flex-col">
      <div className="flex min-h-14 items-center gap-3 py-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((was) => !was)}
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-row text-left text-text-primary transition-colors hover:opacity-80"
        >
          <span className="flex min-w-0 flex-1 flex-col justify-center gap-1">
            <span className="font-semibold break-words">{plugin.name}</span>
            <span className="text-secondary break-words text-text-secondary">{plugin.summary}</span>
            <span className="text-secondary empty:hidden">
              {busy ? (
                <span role="status" className="inline-flex items-center gap-2 text-accent">
                  <WorkingRing size="xs" tone="accent" />
                  <span>
                    {t(plugin.on ? 'settings.plugins.stopping' : 'settings.plugins.starting')}
                  </span>
                </span>
              ) : (
                <PluginStatus plugin={plugin} />
              )}
            </span>
          </span>
          <CaretDown
            aria-hidden
            size={16}
            className={
              'shrink-0 text-text-muted transition-transform motion-reduce:transition-none ' +
              (open ? 'rotate-180' : '')
            }
          />
        </button>
        {/* A plugin's on/off is a switch (DESIGN 10); turning one off still asks first. */}
        <Switch
          checked={plugin.on}
          disabled={busy}
          aria-label={plugin.name}
          onCheckedChange={(next) => (next ? turn(true) : setConfirmOpen(true))}
        />
      </div>
      {open && (
        <div id={panelId} className="flex flex-col gap-3 border-t border-line py-4">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-caption">
            {reach
              .filter(([, value]) => !(Array.isArray(value) && value.length === 0) && value !== '')
              .map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-text-muted">{t(label)}</dt>
                  <dd className="flex min-w-0 flex-wrap gap-x-2 [overflow-wrap:anywhere] text-text-secondary">
                    {value}
                  </dd>
                </div>
              ))}
          </dl>
          {plugin.removable && (
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="danger" disabled={busy} onClick={() => setRemoveOpen(true)}>
                {t('settings.plugins.remove')}
              </Button>
            </div>
          )}
          {plugin.setup && <PluginSetupBlock plugin={plugin} setup={plugin.setup} />}
          {plugin.setup && plugin.binding?.bound && (
            <PluginBindingBlock plugin={plugin} binding={plugin.binding} />
          )}
          {plugin.setup ? (
            // One scan is the way in; an existing app is filled in by hand, folded away (DESIGN 1.1).
            <details className="group border-t border-line pt-3">
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-secondary text-text-secondary">
                <CaretDown
                  aria-hidden
                  size={16}
                  className="transition-transform group-open:rotate-180 motion-reduce:transition-none"
                />
                {t(
                  plugin.setup.mode === 'browser'
                    ? 'settings.plugins.manualToken'
                    : 'settings.plugins.manual',
                )}
              </summary>
              <div className="flex flex-col gap-3 pt-2">
                {plugin.fields && plugin.fields.length > 0 && (
                  <PluginFields id={plugin.id} fields={plugin.fields} />
                )}
                {plugin.binding && !plugin.binding.bound && (
                  <PluginBindingBlock plugin={plugin} binding={plugin.binding} />
                )}
              </div>
            </details>
          ) : (
            <>
              {plugin.fields && plugin.fields.length > 0 && (
                <PluginFields id={plugin.id} fields={plugin.fields} />
              )}
              {plugin.binding && <PluginBindingBlock plugin={plugin} binding={plugin.binding} />}
            </>
          )}
        </div>
      )}
      {error && (
        <div className="pb-3">
          <Alert message={error} />
        </div>
      )}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('settings.op.pluginOff', { name: plugin.name })}
        body={t('settings.plugins.offNote')}
        confirmLabel={t('settings.plugins.turnOff')}
        destructive
        busy={busy}
        onConfirm={() => turn(false)}
      />
      {plugin.removable && (
        <ConfirmDialog
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          title={t('settings.plugins.removeConfirmTitle', { name: plugin.name })}
          body={t('settings.plugins.removeConfirmBody')}
          confirmLabel={t('settings.plugins.remove')}
          destructive
          busy={busy}
          onConfirm={() => {
            setBusy(true);
            void removePlugin(plugin.id).then((result) => {
              setBusy(false);
              setRemoveOpen(false);
              setError(result.ok ? undefined : (problem(result) ?? t('settings.plugins.failed')));
            });
          }}
        />
      )}
    </li>
  );
}

/**
 * Add a user-supplied remote HTTP or local stdio MCP server (PRODUCT 7). Collapsed to one quiet
 * button at rest (DESIGN 1.1: calm by default) and shows the non-official approval boundary up
 * front (DESIGN 1.3).
 */
function AddCustomMcpBlock() {
  const [open, setOpen] = useState(false);
  const [transport, setTransport] = useState<'http' | 'stdio'>('http');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [auth, setAuth] = useState<'oauth' | 'bearer' | 'none'>('oauth');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [envText, setEnvText] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteNotice, setPasteNotice] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const ids = {
    name: useId(),
    url: useId(),
    auth: useId(),
    command: useId(),
    args: useId(),
    argsHint: useId(),
    cwd: useId(),
    env: useId(),
    envHint: useId(),
    pastePanel: useId(),
    pasteInput: useId(),
  };
  const transportOptions = useMemo(
    () => [
      { value: 'http' as const, label: t('settings.plugins.customTransportHttp') },
      { value: 'stdio' as const, label: t('settings.plugins.customTransportStdio') },
    ],
    [],
  );
  const authOptions = useMemo(
    () => [
      { value: 'oauth', label: t('settings.plugins.customAuthOAuth') },
      { value: 'bearer', label: t('settings.plugins.customAuthBearer') },
      { value: 'none', label: t('settings.plugins.customAuthNone') },
    ],
    [],
  );

  const resetForm = () => {
    setTransport('http');
    setName('');
    setUrl('');
    setAuth('oauth');
    setCommand('');
    setArgsText('');
    setCwd('');
    setEnvText('');
    setPasteOpen(false);
    setPasteText('');
    setPasteNotice(undefined);
    setError(undefined);
  };

  const applyPastedJson = () => {
    const parsed = parseMcpServersJson(pasteText);
    if (!parsed.ok) {
      setError(t('settings.plugins.customPasteBad'));
      setPasteNotice(undefined);
      return;
    }
    const first = parsed.entries[0]!;
    setError(undefined);
    if (first.name) setName(first.name);
    if (first.transport === 'stdio') {
      setTransport('stdio');
      setCommand(first.command);
      setArgsText(formatArgsText(first.args));
      setCwd(first.cwd ?? '');
      setEnvText(formatEnvText(first.env));
    } else {
      setTransport('http');
      setUrl(first.url);
      setAuth(first.auth);
    }
    setPasteOpen(false);
    setPasteText('');
    setPasteNotice(
      parsed.entries.length > 1
        ? t('settings.plugins.customPasteMulti', {
            count: parsed.entries.length,
            name: first.name || (first.transport === 'stdio' ? first.command : first.url),
          })
        : undefined,
    );
  };

  if (!open) {
    return (
      <div className="flex">
        <Button variant="secondary" onClick={() => setOpen(true)}>
          <Plus aria-hidden size={16} />
          <span>{t('settings.plugins.addCustom')}</span>
        </Button>
      </div>
    );
  }

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim()) {
          setError(t('settings.form.requiredField', { field: t('settings.plugins.customName') }));
          return;
        }
        if (transport === 'http' && !url.trim()) {
          setError(t('settings.form.requiredField', { field: t('settings.plugins.customUrl') }));
          return;
        }
        if (transport === 'stdio' && !command.trim()) {
          setError(
            t('settings.form.requiredField', { field: t('settings.plugins.customCommand') }),
          );
          return;
        }
        setSaving(true);
        setError(undefined);
        const env = parseEnvText(envText);
        const args = parseArgsText(argsText);
        const payload =
          transport === 'stdio'
            ? {
                name,
                transport: 'stdio' as const,
                command,
                ...(args.length > 0 ? { args } : {}),
                ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
                ...(Object.keys(env).length > 0 ? { env } : {}),
              }
            : { name, transport: 'http' as const, url, auth };
        void addCustomMcpPlugin(payload).then((result) => {
          setSaving(false);
          if (result.ok) {
            resetForm();
            setOpen(false);
          } else {
            setError(problem(result));
          }
        });
      }}
      className={`${cardClass} flex flex-col gap-4 px-4 py-4`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          value={transport}
          options={transportOptions}
          aria-label={t('settings.plugins.customTransport')}
          onChange={(next) => {
            setTransport(next);
            setError(undefined);
          }}
        />
        <Button
          type="button"
          variant="ghost"
          aria-expanded={pasteOpen}
          aria-controls={ids.pastePanel}
          onClick={() => {
            setPasteOpen((was) => !was);
            setError(undefined);
          }}
        >
          {t('settings.plugins.customPasteToggle')}
        </Button>
      </div>

      {pasteOpen && (
        <div
          id={ids.pastePanel}
          className="flex flex-col gap-2 rounded-row border border-line bg-surface-sunken p-3"
        >
          <label htmlFor={ids.pasteInput} className="text-secondary font-medium">
            {t('settings.plugins.customPasteToggle')}
          </label>
          <textarea
            id={ids.pasteInput}
            rows={4}
            value={pasteText}
            placeholder={t('settings.plugins.customPastePlaceholder')}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            onChange={(event) => setPasteText(event.target.value)}
            className="min-h-24 w-full resize-y rounded-button border border-line bg-surface-card px-3 py-2 font-mono text-secondary text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" onClick={applyPastedJson}>
              {t('settings.plugins.customPasteApply')}
            </Button>
          </div>
        </div>
      )}

      <p className={noteClass}>
        {t(
          transport === 'stdio'
            ? 'settings.plugins.customStdioNote'
            : 'settings.plugins.customNote',
        )}
      </p>

      {pasteNotice && (
        <p role="status" className="text-caption text-text-secondary">
          {pasteNotice}
        </p>
      )}

      {transport === 'stdio' && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption text-text-muted">
            {t('settings.plugins.customTemplates')}
          </span>
          {STDIO_MCP_TEMPLATES.map((tpl) => (
            <Chip
              key={tpl.id}
              onClick={() => {
                setName(t(tpl.labelKey));
                setCommand(tpl.command);
                setArgsText(formatArgsText(tpl.args));
                setError(undefined);
                setPasteNotice(undefined);
              }}
            >
              {t(tpl.labelKey)}
            </Chip>
          ))}
        </div>
      )}

      {transport === 'http' ? (
        <>
          <div className="grid gap-3 tablet:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.name} className="text-secondary font-medium">
                {t('settings.plugins.customName')}
              </label>
              <input
                id={ids.name}
                name="name"
                type="text"
                required
                maxLength={60}
                value={name}
                placeholder={t('settings.plugins.customNamePlaceholder')}
                onChange={(event) => setName(event.target.value)}
                className={fieldClass}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.url} className="text-secondary font-medium">
                {t('settings.plugins.customUrl')}
              </label>
              <input
                id={ids.url}
                name="url"
                type="url"
                required
                value={url}
                placeholder={t('settings.plugins.customUrlPlaceholder')}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                onChange={(event) => setUrl(event.target.value)}
                className={`${fieldClass} font-mono`}
              />
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label
              id={`${ids.auth}-label`}
              htmlFor={ids.auth}
              className="text-secondary font-medium"
            >
              {t('settings.plugins.customAuth')}
            </label>
            <SelectField
              id={ids.auth}
              ariaLabelledBy={`${ids.auth}-label`}
              value={auth}
              options={authOptions}
              className="w-full tablet:max-w-md"
              onValueChange={(next) =>
                setAuth(next === 'bearer' || next === 'none' ? next : 'oauth')
              }
            />
          </div>
        </>
      ) : (
        <>
          <div className="grid gap-3 tablet:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.name} className="text-secondary font-medium">
                {t('settings.plugins.customName')}
              </label>
              <input
                id={ids.name}
                name="name"
                type="text"
                required
                maxLength={60}
                value={name}
                placeholder={t('settings.plugins.customNameStdioPlaceholder')}
                onChange={(event) => setName(event.target.value)}
                className={fieldClass}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.command} className="text-secondary font-medium">
                {t('settings.plugins.customCommand')}
              </label>
              <input
                id={ids.command}
                name="command"
                type="text"
                required
                maxLength={512}
                value={command}
                placeholder={t('settings.plugins.customCommandPlaceholder')}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                onChange={(event) => setCommand(event.target.value)}
                className={`${fieldClass} font-mono`}
              />
            </div>
          </div>
          <div className="grid gap-3 tablet:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.args} className="text-secondary font-medium">
                {t('settings.plugins.customArgs')}
              </label>
              <input
                id={ids.args}
                name="args"
                type="text"
                value={argsText}
                placeholder={t('settings.plugins.customArgsPlaceholder')}
                aria-describedby={ids.argsHint}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                onChange={(event) => setArgsText(event.target.value)}
                className={`${fieldClass} font-mono`}
              />
              <p id={ids.argsHint} className="text-caption text-text-muted">
                {t('settings.plugins.customArgsHint')}
              </p>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={ids.cwd} className="text-secondary font-medium">
                {t('settings.plugins.customCwd')}
              </label>
              <input
                id={ids.cwd}
                name="cwd"
                type="text"
                maxLength={1024}
                value={cwd}
                placeholder={t('settings.plugins.customCwdPlaceholder')}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="off"
                onChange={(event) => setCwd(event.target.value)}
                className={`${fieldClass} font-mono`}
              />
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={ids.env} className="text-secondary font-medium">
              {t('settings.plugins.customEnv')}
            </label>
            <textarea
              id={ids.env}
              name="env"
              rows={3}
              value={envText}
              placeholder={t('settings.plugins.customEnvPlaceholder')}
              aria-describedby={ids.envHint}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              onChange={(event) => setEnvText(event.target.value)}
              className="min-h-20 w-full resize-y rounded-button border border-line bg-surface-card px-3 py-2 font-mono text-secondary text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            />
            <p id={ids.envHint} className="text-caption text-text-muted">
              {t('settings.plugins.customEnvHint')}
            </p>
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" loading={saving} loadingLabel={t('common.adding')}>
          {t('settings.plugins.customSubmit')}
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={saving}
          onClick={() => {
            resetForm();
            setOpen(false);
          }}
        >
          {t('common.cancel')}
        </Button>
      </div>
      <Alert message={error} />
    </form>
  );
}

/**
 * Plugins list grouped into active ("已打开") and available ("未打开") when both exist, so active
 * integrations and their sync health sit right at the top (matching mobile plugins screen).
 */
function PluginsList({ plugins }: { plugins: PluginState[] }) {
  const enabled = plugins.filter((plugin) => plugin.on);
  const disabled = plugins.filter((plugin) => !plugin.on);
  const showGroups = enabled.length > 0 && disabled.length > 0;

  return (
    <div className="flex flex-col gap-6">
      {plugins.length === 0 ? (
        <p className={`px-1 ${noteClass}`}>{t('settings.plugins.empty')}</p>
      ) : showGroups ? (
        <>
          <div className="flex flex-col gap-1">
            <h3 className="text-secondary font-semibold text-text-secondary">
              {t('settings.plugins.on')}
            </h3>
            <ul className="divide-y divide-line">
              {enabled.map((plugin) => (
                <PluginRow key={plugin.id} plugin={plugin} />
              ))}
            </ul>
          </div>
          <div className="flex flex-col gap-1">
            <h3 className="text-secondary font-semibold text-text-secondary">
              {t('settings.plugins.off')}
            </h3>
            <ul className="divide-y divide-line">
              {disabled.map((plugin) => (
                <PluginRow key={plugin.id} plugin={plugin} />
              ))}
            </ul>
          </div>
        </>
      ) : (
        <ul className="divide-y divide-line">
          {plugins.map((plugin) => (
            <PluginRow key={plugin.id} plugin={plugin} />
          ))}
        </ul>
      )}
      <AddCustomMcpBlock />
    </div>
  );
}

function formatVersionWithCommit(version: string, commit?: string): string {
  return commit ? `${version} · ${commit.slice(0, 7)}` : version;
}

/** Desktop-only preferences: launch at login and GitHub Releases version check / one-click update. */
function DesktopAppSection() {
  const desktop = desktopBridge();
  const [info, setInfo] = useState<DesktopInfo | undefined>();
  const [autoStart, setAutoStart] = useState(false);
  const [savingAutoStart, setSavingAutoStart] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<DesktopUpdateProgress | undefined>();
  const [installError, setInstallError] = useState<string | undefined>();
  const [updateResult, setUpdateResult] = useState<DesktopUpdateCheckResult | undefined>();
  const [error, setError] = useState<string | undefined>();
  const autoStartTitleId = useId();

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void desktop.getInfo().then((next) => {
      if (!active) return;
      setInfo(next);
      setAutoStart(next.autoStart);
    });
    const unsubProgress = desktop.onUpdateProgress?.((progress) => {
      if (!active) return;
      setUpdateProgress(progress);
    });
    return () => {
      active = false;
      unsubProgress?.();
    };
  }, [desktop]);

  if (!desktop || !info) return null;

  const canOneClickInstall = Boolean(
    updateResult?.status === 'available' && updateResult.canInstall && desktop.installUpdate,
  );
  const currentVersionLabel = formatVersionWithCommit(info.version, info.commit);
  const latestVersionLabel =
    updateResult?.status === 'available'
      ? formatVersionWithCommit(updateResult.latestVersion, updateResult.latestCommit)
      : undefined;

  const progressLabel =
    updateProgress?.phase === 'downloading'
      ? updateProgress.percent !== undefined
        ? t('desktop.settings.downloadingUpdate', { percent: updateProgress.percent })
        : t('desktop.settings.downloadingUpdateIndeterminate')
      : updateProgress?.phase === 'verifying'
        ? t('desktop.settings.verifyingUpdate')
        : updateProgress?.phase === 'launching'
          ? t('desktop.settings.launchingUpdate')
          : undefined;

  const progressPercent =
    updateProgress?.phase === 'downloading'
      ? updateProgress.percent
      : updateProgress?.phase === 'verifying' || updateProgress?.phase === 'launching'
        ? 100
        : undefined;

  const alertMessage =
    error ?? installError ?? (updateResult?.status === 'error' ? updateResult.message : undefined);

  return (
    <div
      className={`${cardClass} flex flex-col divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}
    >
      <div className="flex min-h-14 items-center gap-3 py-3">
        <span id={autoStartTitleId} className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium text-text-primary">{t('desktop.settings.autostart')}</span>
          <span className="text-secondary text-text-secondary">
            {t('desktop.settings.autostartBody')}
          </span>
        </span>
        <Switch
          checked={autoStart}
          disabled={savingAutoStart}
          aria-labelledby={autoStartTitleId}
          onCheckedChange={(checked) => {
            setSavingAutoStart(true);
            setError(undefined);
            void desktop
              .setAutoStart(checked)
              .then((actual) => {
                setAutoStart(actual);
                setSavingAutoStart(false);
              })
              .catch(() => {
                setSavingAutoStart(false);
                setError(t('settings.failed'));
              });
          }}
        />
      </div>
      <div className="flex flex-col gap-3 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1" aria-live="polite">
            <span className="font-medium">
              {t('desktop.settings.version', { version: currentVersionLabel })}
            </span>
            {progressLabel ? (
              <span className="inline-flex items-center gap-2 text-caption text-accent">
                <WorkingRing size="xs" tone="accent" />
                <span>{progressLabel}</span>
              </span>
            ) : updateResult?.status === 'up-to-date' ? (
              <span className={noteClass}>{t('desktop.settings.upToDate')}</span>
            ) : updateResult?.status === 'available' && latestVersionLabel ? (
              <span className="text-caption text-accent">
                {t('desktop.settings.updateAvailable', { version: latestVersionLabel })}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {updateResult?.status === 'available' && canOneClickInstall && (
              <Button
                type="button"
                variant="primary"
                loading={installingUpdate}
                loadingLabel={t('common.processing')}
                disabled={checkingUpdate}
                onClick={() => {
                  if (!desktop.installUpdate) return;
                  setInstallingUpdate(true);
                  setInstallError(undefined);
                  setUpdateProgress({ phase: 'downloading', receivedBytes: 0 });
                  void desktop
                    .installUpdate()
                    .then((res) => {
                      if (!res.ok) {
                        setInstallingUpdate(false);
                        setUpdateProgress(undefined);
                        setInstallError(res.message);
                      }
                    })
                    .catch(() => {
                      setInstallingUpdate(false);
                      setUpdateProgress(undefined);
                      setInstallError(t('desktop.settings.updateDownloadFailed'));
                    });
                }}
              >
                {t('desktop.settings.installUpdate')}
              </Button>
            )}
            {updateResult?.status === 'available' && (!canOneClickInstall || installError) && (
              <Button
                type="button"
                variant={canOneClickInstall ? 'secondary' : 'primary'}
                disabled={installingUpdate}
                onClick={() => void desktop.openExternal(updateResult.releaseUrl)}
              >
                {t('desktop.settings.downloadUpdate')}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              loading={checkingUpdate}
              loadingLabel={t('desktop.settings.checkingUpdate')}
              disabled={installingUpdate}
              onClick={() => {
                setCheckingUpdate(true);
                setInstallError(undefined);
                setUpdateProgress(undefined);
                void desktop.checkForUpdates().then((result) => {
                  setCheckingUpdate(false);
                  setUpdateResult(result);
                });
              }}
            >
              {t('desktop.settings.checkUpdate')}
            </Button>
          </div>
        </div>
        {installingUpdate &&
          (progressPercent !== undefined && updateProgress?.phase === 'downloading' ? (
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
              className="h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken"
            >
              <div
                className="h-full w-full origin-left rounded-full bg-accent transition-transform duration-[var(--qk-motion-small)] ease-standard motion-reduce:transition-none"
                style={{ transform: `scaleX(${progressPercent / 100})` }}
              />
            </div>
          ) : (
            <IndeterminateProgressBar label={progressLabel} />
          ))}
      </div>
      {alertMessage && (
        <div className="px-4 py-3">
          <Alert message={alertMessage} />
        </div>
      )}
    </div>
  );
}

const SECTION_META: Record<SettingsSection, { label: () => string; icon: PhosphorIcon }> = {
  assistant: { label: () => t('settings.assistant.title'), icon: Sparkle },
  workers: { label: () => t('settings.nav.workers'), icon: TerminalWindow },
  projects: { label: () => t('settings.nav.projects'), icon: Folders },
  approvals: { label: () => t('settings.nav.approvals'), icon: ShieldCheck },
  routines: { label: () => t('settings.nav.routines'), icon: Repeat },
  plugins: { label: () => t('settings.plugins.title'), icon: Plug },
  skills: { label: () => t('settings.skills.title'), icon: BookOpenText },
  memory: { label: () => t('settings.memory.title'), icon: Brain },
  general: { label: () => t('settings.nav.general'), icon: SlidersHorizontal },
  devices: { label: () => t('settings.devices.title'), icon: Devices },
  records: { label: () => t('settings.nav.records'), icon: ClockCounterClockwise },
};

function projectsSummary(settings: Settings): string {
  const count = (settings.projects ?? []).length;
  if (count > 0) {
    return t('settings.projects.summaryCount', { count });
  }
  return t('settings.projects.summaryEmpty');
}

export interface ResolvedSettingsLocation {
  section: SettingsSection;
  explicitSection: boolean;
  from: Place | undefined;
  initialAuditRange: 'all' | 'today';
  initialAuditFilter: AuditFilter;
  initialRecordsTab: SettingsRecordsTab;
  /** How to connect the model when the form first opens, from `?auth=` (Today's no-model card). */
  initialAuth: Auth | undefined;
}

const VALID_AUDIT_FILTERS = new Set<AuditFilter>([
  'all',
  'auto',
  'outside',
  'attention',
  'failed',
  'denied',
]);

/**
 * Resolve the active Settings section and origin from route props, URL query parameters
 * (including legacy `/settings?section=audit` from Today's allowed-steps link), and browser history state.
 */
export function resolveSettingsLocation(params: {
  propSection: SettingsSection;
  pathname: string;
  search: string;
  historyFrom?: Place | undefined;
  propFrom?: Place | undefined;
}): ResolvedSettingsLocation {
  const qs = new URLSearchParams(params.search);
  const rawPathSection = params.pathname.startsWith('/settings/')
    ? params.pathname.slice('/settings/'.length).replace(/^\/+|\/+$/g, '')
    : '';
  const pathNormalized = normalizeSettingsSection(rawPathSection);
  const rawQuerySection = qs.get('section') ?? '';
  const queryNormalized = normalizeSettingsSection(rawQuerySection);

  const section: SettingsSection = pathNormalized
    ? pathNormalized.section
    : queryNormalized
      ? queryNormalized.section
      : params.propSection;

  const rawTab = qs.get('tab');
  const initialRecordsTab: SettingsRecordsTab =
    rawTab === 'usage' || rawTab === 'audit'
      ? rawTab
      : (pathNormalized?.recordsTab ?? queryNormalized?.recordsTab ?? 'audit');

  const explicitSection = Boolean(pathNormalized || queryNormalized);
  const queryFrom = normalizePlace(qs.get('from'));
  const from = params.propFrom ?? queryFrom ?? params.historyFrom;
  const rawRange = qs.get('range');
  const initialAuditRange: 'all' | 'today' =
    rawRange === 'today' || (from === 'today' && rawRange !== 'all') ? 'today' : 'all';
  const rawFilter = qs.get('filter') ?? '';
  const initialAuditFilter: AuditFilter = VALID_AUDIT_FILTERS.has(rawFilter as AuditFilter)
    ? (rawFilter as AuditFilter)
    : 'all';

  const rawAuth = qs.get('auth');
  const initialAuth: Auth | undefined =
    rawAuth === 'key' || rawAuth === 'subscription' || rawAuth === 'gateway' ? rawAuth : undefined;

  return {
    section,
    explicitSection,
    from,
    initialAuditRange,
    initialAuditFilter,
    initialRecordsTab,
    initialAuth,
  };
}

/** Unified Records & Usage view: read-only audit trail and token consumption behind one SegmentedControl. */
function RecordsSection({
  settings,
  approvals,
  initialTab,
  initialAuditRange,
  initialAuditFilter,
}: {
  settings: Settings | undefined;
  approvals: NeedsYouState['approvals'];
  initialTab: SettingsRecordsTab;
  initialAuditRange: 'all' | 'today';
  initialAuditFilter: AuditFilter;
}) {
  const [tab, setTab] = useState<SettingsRecordsTab>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  const options = useMemo(
    () => [
      { value: 'audit' as const, label: t('settings.audit.title') },
      { value: 'usage' as const, label: t('settings.usage.title') },
    ],
    [],
  );
  return (
    <div className="flex flex-col gap-6">
      <div className="flex">
        <SegmentedControl
          aria-label={t('settings.records.tabLabel')}
          value={tab}
          options={options}
          onChange={(next) => {
            setTab(next);
            if (typeof window !== 'undefined') {
              const params = new URLSearchParams(window.location.search);
              if (next === 'usage') params.set('tab', 'usage');
              else params.delete('tab');
              const qs = params.toString();
              replaceTo(`/settings/records${qs ? `?${qs}` : ''}`);
            }
          }}
        />
      </div>
      {tab === 'audit' ? (
        <AuditTrail
          settings={settings}
          approvals={approvals}
          initialRange={initialAuditRange}
          initialFilter={initialAuditFilter}
        />
      ) : (
        <UsageSection />
      )}
    </div>
  );
}

function OverlayCloseButton({
  onClose,
  className = '',
}: {
  onClose: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClose}
      aria-label={t('settings.close')}
      title={t('settings.close')}
      className={`flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-button text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary ${className}`.trim()}
    >
      <X aria-hidden size={18} />
    </button>
  );
}

/**
 * Settings navigation inside the floating overlay (DESIGN 2, 7, 9, 14):
 * - Desktop (`>=1024px`): 212px dual-surface left rail on `surface.page` with 44px rows,
 *   duotone active Phosphor icons, and Up/Down/Home/End keyboard navigation.
 * - Tablet (`640–1023px`): compact top header (`设置` + `×`) above a horizontal scrollable strip
 *   with group hairlines.
 */
function SectionNav({
  active,
  variant,
  onSelect,
  onClose,
}: {
  active: SettingsSection;
  variant: 'desktop' | 'tablet';
  onSelect: () => void;
  onClose: () => void;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const linkRefs = useRef<Record<string, HTMLAnchorElement | null>>({});

  useEffect(() => {
    if (variant !== 'tablet') return;
    const strip = stripRef.current;
    if (!strip) return;
    const center = () => {
      const item = strip.querySelector<HTMLElement>('[aria-current="page"]');
      if (!item || strip.scrollWidth <= strip.clientWidth) return;
      const left = item.offsetLeft - strip.offsetLeft;
      if (
        left < strip.scrollLeft ||
        left + item.offsetWidth > strip.scrollLeft + strip.clientWidth
      ) {
        strip.scrollTo({ left: left - (strip.clientWidth - item.offsetWidth) / 2 });
      }
    };
    center();
    const resize = new ResizeObserver(center);
    resize.observe(strip);
    return () => resize.disconnect();
  }, [active, variant]);

  const handleRailKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const idx = SETTINGS_SECTIONS.indexOf(active);
    if (idx < 0) return;
    let nextIdx: number | undefined;
    if (event.key === 'ArrowDown' && variant === 'desktop') {
      nextIdx = (idx + 1) % SETTINGS_SECTIONS.length;
    } else if (event.key === 'ArrowUp' && variant === 'desktop') {
      nextIdx = (idx - 1 + SETTINGS_SECTIONS.length) % SETTINGS_SECTIONS.length;
    } else if (event.key === 'ArrowRight' && variant === 'tablet') {
      nextIdx = (idx + 1) % SETTINGS_SECTIONS.length;
    } else if (event.key === 'ArrowLeft' && variant === 'tablet') {
      nextIdx = (idx - 1 + SETTINGS_SECTIONS.length) % SETTINGS_SECTIONS.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = SETTINGS_SECTIONS.length - 1;
    }
    if (nextIdx === undefined) return;
    const target = SETTINGS_SECTIONS[nextIdx];
    if (!target) return;
    event.preventDefault();
    onSelect();
    replaceTo(settingsPath(target));
    linkRefs.current[target]?.focus();
  };

  if (variant === 'tablet') {
    return (
      <div className="hidden shrink-0 flex-col border-b border-line bg-surface-page tablet:flex desktop:hidden">
        <div className="flex h-14 items-center justify-between gap-2 px-5">
          <span className="text-title font-semibold text-text-primary">{t('nav.settings')}</span>
          <OverlayCloseButton onClose={onClose} className="-mr-2" />
        </div>
        <nav
          aria-label={t('settings.nav.label')}
          onKeyDown={handleRailKeyDown}
          ref={stripRef}
          className="pa-no-scrollbar flex items-center gap-1 overflow-x-auto px-4 pb-2.5"
        >
          {SETTINGS_GROUPS.map((group, groupIndex) => (
            <div
              key={group.id}
              role="group"
              aria-label={t(group.labelKey)}
              className="flex shrink-0 items-center gap-1"
            >
              {groupIndex > 0 && <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-line" />}
              {group.sections.map((sectionId) => {
                const meta = SECTION_META[sectionId];
                const Icon = meta.icon;
                const path = settingsPath(sectionId);
                const isActive = active === sectionId;
                return (
                  <a
                    key={sectionId}
                    ref={(el) => {
                      linkRefs.current[sectionId] = el;
                    }}
                    href={path}
                    onClick={(event) => {
                      onSelect();
                      onReplaceLinkClick(path)(event);
                    }}
                    aria-current={isActive ? 'page' : undefined}
                    className="flex min-h-11 shrink-0 items-center gap-2 rounded-row px-3 text-secondary font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary aria-[current=page]:bg-surface-sunken aria-[current=page]:font-semibold aria-[current=page]:text-text-primary"
                  >
                    <Icon
                      aria-hidden
                      size={18}
                      weight={isActive ? 'duotone' : 'regular'}
                      className={'shrink-0 ' + (isActive ? 'text-text-primary' : 'text-text-muted')}
                    />
                    <span>{meta.label()}</span>
                  </a>
                );
              })}
            </div>
          ))}
        </nav>
      </div>
    );
  }

  return (
    <aside className="hidden w-53 shrink-0 flex-col overflow-hidden border-r border-line bg-surface-page desktop:flex">
      <div className="flex h-15 shrink-0 items-center px-5">
        <h1 id="qk-settings-dialog-title" className="text-title font-semibold text-text-primary">
          {t('nav.settings')}
        </h1>
      </div>
      <nav
        aria-label={t('settings.nav.label')}
        onKeyDown={handleRailKeyDown}
        className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-3 pb-4"
      >
        {SETTINGS_GROUPS.map((group) => (
          <div
            key={group.id}
            role="group"
            aria-label={t(group.labelKey)}
            className="flex flex-col gap-0.5"
          >
            <span
              aria-hidden
              className="px-2.5 pt-0.5 pb-1 text-caption font-medium text-text-muted"
            >
              {t(group.labelKey)}
            </span>
            {group.sections.map((sectionId) => {
              const meta = SECTION_META[sectionId];
              const Icon = meta.icon;
              const path = settingsPath(sectionId);
              const isActive = active === sectionId;
              return (
                <a
                  key={sectionId}
                  ref={(el) => {
                    linkRefs.current[sectionId] = el;
                  }}
                  href={path}
                  onClick={(event) => {
                    onSelect();
                    onReplaceLinkClick(path)(event);
                  }}
                  aria-current={isActive ? 'page' : undefined}
                  className="flex min-h-11 shrink-0 items-center gap-2.5 rounded-row px-2.5 text-secondary font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary aria-[current=page]:bg-surface-sunken aria-[current=page]:font-semibold aria-[current=page]:text-text-primary"
                >
                  <Icon
                    aria-hidden
                    size={18}
                    weight={isActive ? 'duotone' : 'regular'}
                    className={'shrink-0 ' + (isActive ? 'text-text-primary' : 'text-text-muted')}
                  />
                  <span className="truncate">{meta.label()}</span>
                </a>
              );
            })}
          </div>
        ))}
      </nav>
    </aside>
  );
}

/** Phone-width grouped settings directory inside the bottom-up sheet (RowLink cards). */
function PhoneSettingsList({
  settings,
  enabledRoutinesCount,
}: {
  settings: Settings | undefined;
  enabledRoutinesCount?: number | undefined;
}) {
  const appearance = useAppearance();
  const readyWorkers = (settings?.workers.runtimes ?? [])
    .filter((r) => r.unavailable === undefined)
    .map((r) => r.name);
  const assistantDesc = settings?.assistant.model
    ? settings.assistant.provider
      ? `${settings.assistant.model} · ${
          authOf(settings.assistant) === 'subscription'
            ? t('settings.assistant.subscriptionOf', {
                name: subscriptionName(settings.assistant.provider),
              })
            : authOf(settings.assistant) === 'gateway'
              ? gatewayName(settings.assistant.provider)
              : settings.assistant.provider
        }`
      : settings.assistant.model
    : settings
      ? t('settings.assistant.notSet')
      : undefined;

  const values: Partial<Record<SettingsSection, string | undefined>> = {
    assistant: assistantDesc,
    workers:
      readyWorkers.length > 0
        ? t('settings.workers.readySummary', { names: readyWorkers.join('、') })
        : settings
          ? t('settings.workers.noneDetected')
          : undefined,
    projects: settings ? projectsSummary(settings) : undefined,
    approvals: settings ? t(`settings.mode.${settings.approvals.mode}`) : undefined,
    routines:
      enabledRoutinesCount !== undefined
        ? t('settings.routines.summary', { count: enabledRoutinesCount })
        : undefined,
    plugins: settings
      ? t('settings.plugins.enabledCount', {
          count: settings.plugins.filter((p) => p.on).length,
        })
      : undefined,
    general: t('settings.appearance.summary', {
      theme: t(`settings.appearance.theme.${appearance.theme}`),
      fontSize: t(`settings.appearance.fontSize.${appearance.fontSize}`),
    }),
    devices: settings
      ? t('settings.devices.summary', { count: settings.devices.devices.length })
      : undefined,
  };

  return (
    <div className="flex flex-col gap-4 tablet:hidden">
      {SETTINGS_GROUPS.map((group) => (
        <section key={group.id} className="flex flex-col gap-2">
          <h2 className="px-1 text-caption font-medium text-text-muted">{t(group.labelKey)}</h2>
          <div className={`${cardClass} divide-y divide-line overflow-hidden`}>
            {group.sections.map((sectionId) => {
              const meta = SECTION_META[sectionId];
              const Icon = meta.icon;
              const path = settingsPath(sectionId);
              return (
                <RowLink
                  key={sectionId}
                  leading={<Icon aria-hidden size={20} className="text-text-secondary" />}
                  title={meta.label()}
                  trailing={
                    <>
                      {values[sectionId] && (
                        <span
                          className={
                            'max-w-1/2 truncate text-secondary ' +
                            (sectionId === 'assistant' && !settings?.assistant.model
                              ? 'text-text-primary'
                              : 'text-text-secondary')
                          }
                        >
                          {values[sectionId]}
                        </span>
                      )}
                      <CaretRight aria-hidden size={16} className="shrink-0 text-text-muted" />
                    </>
                  }
                  href={path}
                  onClick={onLinkClick(path, openedFrom())}
                />
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

export function SettingsPage({
  state,
  section,
  from,
  search,
  pathname,
  onClose,
}: {
  state: NeedsYouState;
  section: SettingsSection;
  from?: Place | undefined;
  search?: string | undefined;
  pathname?: string | undefined;
  onClose?: (() => void) | undefined;
}) {
  const now = useNow(30_000);
  const { settings, connection } = state;
  const hasDesktop = Boolean(desktopBridge());
  const [navSwitched, setNavSwitched] = useState(false);
  const [paneScrolled, setPaneScrolled] = useState(false);
  const paneScrollRef = useRef<HTMLDivElement>(null);
  const sectionHeadingId = useId();

  const currentSearch = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const currentPathname =
    pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  const historyFrom = typeof window !== 'undefined' ? openedFrom() : undefined;

  const resolved = resolveSettingsLocation({
    propSection: section,
    pathname: currentPathname,
    search: currentSearch,
    historyFrom,
    propFrom: from,
  });

  const effectiveSection: SettingsSection = resolved.section;
  const showFromTodayBack =
    effectiveSection === 'records' && resolved.from === 'today' && !navSwitched;
  const showPhoneList = !resolved.explicitSection && !showFromTodayBack;
  const activeMeta = SECTION_META[effectiveSection];

  useEffect(() => {
    const el = paneScrollRef.current;
    if (el) el.scrollTop = 0;
    setPaneScrolled(false);
  }, [effectiveSection, showPhoneList]);

  const handleClose = () => {
    if (onClose) {
      onClose();
      return;
    }
    const target =
      resolved.from && resolved.from !== 'settings' && resolved.from !== 'tasks'
        ? resolved.from
        : 'chat';
    navigateBack(target, { matchPrevPath: (prev) => pathMatchesPlace(prev, target) });
  };

  const askRules = settings?.askRules ?? [];
  const keptWorkspaces = state.tasks.filter(
    (task) =>
      (task.status === 'done' || task.status === 'failed' || task.status === 'stopped') &&
      (task.workspaceState === 'active' ||
        task.workspaceState === 'kept-unpushed' ||
        task.workspaceState === 'kept-dirty'),
  ).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-grouped tablet:bg-surface-card">
      {/* Phone bottom-up sheet chrome: drag handle pill, back-to-directory or centered title, close × */}
      <div className="flex shrink-0 flex-col tablet:hidden">
        <div className="flex justify-center pt-2.5 pb-1">
          <span aria-hidden className="h-1 w-9 rounded-full bg-line" />
        </div>
        <div
          className={
            'flex h-12 items-center justify-between border-b px-3 transition-colors ' +
            (paneScrolled ? 'border-line' : 'border-transparent')
          }
        >
          <div className="flex min-w-21 items-center">
            {!showPhoneList && !showFromTodayBack && (
              <a
                href={PATHS.settings}
                onClick={onBackLinkClick(PATHS.settings, {
                  matchPrevPath: (prev) => prev.replace(/\/+$/, '') === PATHS.settings,
                })}
                aria-label={t('nav.backTo', { place: t('nav.settings') })}
                className="-ml-1 inline-flex min-h-11 items-center gap-1 rounded-row px-2 text-body font-medium text-text-primary transition-colors hover:bg-surface-sunken"
              >
                <CaretLeft aria-hidden size={18} className="shrink-0" />
                <span>{t('nav.settings')}</span>
              </a>
            )}
          </div>
          <span className="truncate text-heading font-semibold text-text-primary">
            {showPhoneList ? t('nav.settings') : activeMeta.label()}
          </span>
          <div className="flex min-w-21 justify-end">
            <OverlayCloseButton onClose={handleClose} />
          </div>
        </div>
      </div>

      {/* Tablet top bar + horizontal section strip (640–1023px) */}
      <SectionNav
        active={effectiveSection}
        variant="tablet"
        onSelect={() => setNavSwitched(true)}
        onClose={handleClose}
      />

      {/* Main split body: Desktop left rail (`surface.page`) + Right content pane (`surface.card`) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <SectionNav
          active={effectiveSection}
          variant="desktop"
          onSelect={() => setNavSwitched(true)}
          onClose={handleClose}
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-grouped tablet:bg-surface-card">
          {/* Desktop / Tablet sticky pane header (hairline reveals on scroll) */}
          <div
            className={
              'hidden h-15 shrink-0 items-center justify-between gap-3 border-b px-7 transition-colors tablet:flex ' +
              (paneScrolled ? 'border-line' : 'border-transparent')
            }
          >
            <h2
              id={sectionHeadingId}
              className="truncate text-title font-semibold text-text-primary"
            >
              {activeMeta.label()}
            </h2>
            <OverlayCloseButton onClose={handleClose} className="-mr-2 hidden desktop:flex" />
          </div>

          <div
            ref={paneScrollRef}
            onScroll={(event) => {
              const next = event.currentTarget.scrollTop > 4;
              setPaneScrolled((prev) => (prev === next ? prev : next));
            }}
            className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pt-2 pb-[calc(env(safe-area-inset-bottom)+24px)] tablet:px-7 tablet:pt-1 tablet:pb-8"
          >
            {connection === 'signedOut' ? (
              <SignedOut />
            ) : (
              <>
                {showPhoneList && (
                  <PhoneSettingsList
                    settings={settings}
                    enabledRoutinesCount={
                      state.routines ? state.routines.filter((r) => r.enabled).length : undefined
                    }
                  />
                )}

                <div
                  className={
                    (showPhoneList ? 'hidden tablet:flex ' : 'flex ') + 'min-w-0 flex-col gap-6'
                  }
                >
                  {connection === 'reconnecting' && (
                    <OfflineBanner message={t('needsYou.offline')} />
                  )}
                  {effectiveSection === 'general' ? (
                    <Section
                      id="settings-general"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.general.subtitle')}
                    >
                      <div className="flex flex-col gap-3">
                        <h3 className="text-secondary font-semibold text-text-secondary">
                          {t('settings.appearance.title')}
                        </h3>
                        <AppearanceSection />
                      </div>
                      {settings && (
                        <div className="flex flex-col gap-3">
                          <h3 className="text-secondary font-semibold text-text-secondary">
                            {t('settings.cleanup.title')}
                          </h3>
                          <Cleanup cleanup={settings.cleanup} keptWorkspaces={keptWorkspaces} />
                        </div>
                      )}
                      {hasDesktop && (
                        <div className="flex flex-col gap-3">
                          <h3 className="text-secondary font-semibold text-text-secondary">
                            {t('desktop.settings.title')}
                          </h3>
                          <DesktopAppSection />
                        </div>
                      )}
                    </Section>
                  ) : effectiveSection === 'routines' ? (
                    <Section
                      id="settings-routines"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.routines.subtitle')}
                    >
                      <RoutinesPage state={state} embedded />
                    </Section>
                  ) : effectiveSection === 'memory' ? (
                    <Section
                      id="settings-memory"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.memory.subtitle')}
                    >
                      <MemorySection now={now} settings={settings} />
                    </Section>
                  ) : effectiveSection === 'skills' ? (
                    <Section
                      id="settings-skills"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.skills.subtitle')}
                    >
                      <SkillsSection now={now} settings={settings} />
                    </Section>
                  ) : effectiveSection === 'records' ? (
                    <Section
                      id="settings-records"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.records.subtitle')}
                    >
                      <RecordsSection
                        settings={settings}
                        approvals={state.approvals}
                        initialTab={resolved.initialRecordsTab}
                        initialAuditRange={resolved.initialAuditRange}
                        initialAuditFilter={resolved.initialAuditFilter}
                      />
                    </Section>
                  ) : settings === undefined ? (
                    <div aria-busy className={`${cardClass} overflow-hidden`}>
                      <p className="sr-only">{t('settings.loading')}</p>
                      <SkeletonRows />
                    </div>
                  ) : effectiveSection === 'assistant' ? (
                    <Section
                      id="settings-assistant"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.assistant.subtitle')}
                    >
                      <AssistantSetup
                        setup={settings.assistant}
                        initialAuth={resolved.initialAuth}
                      />
                    </Section>
                  ) : effectiveSection === 'workers' ? (
                    <Section
                      id="settings-workers"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.workers.subtitle')}
                    >
                      <WorkerChoices workers={settings.workers} />
                    </Section>
                  ) : effectiveSection === 'projects' ? (
                    <Section
                      id="settings-projects"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.projects.subtitle')}
                    >
                      <ProjectsSection projects={settings.projects ?? []} />
                    </Section>
                  ) : effectiveSection === 'approvals' ? (
                    <Section
                      id="settings-approvals"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.approvals.subtitle')}
                    >
                      <SafetyPostureSummary workers={settings.workers} />
                      <ApprovalModes approvals={settings.approvals} />
                      <div className="flex flex-col gap-3">
                        <h3 className="text-secondary font-semibold text-text-secondary">
                          {t('settings.grants.title')}
                        </h3>
                        {settings.grants.length > 0 && (
                          <ul
                            className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}
                          >
                            {settings.grants.map((grant) => (
                              <GrantRow key={grant.id} grant={grant} />
                            ))}
                          </ul>
                        )}
                        <p className="text-secondary text-text-secondary">
                          {settings.grants.length === 0
                            ? t('settings.grants.empty')
                            : t('settings.grants.footnote')}
                        </p>
                      </div>
                      {askRules.length > 0 && (
                        <div className="flex flex-col gap-3">
                          <h3 className="text-secondary font-semibold text-text-secondary">
                            {t('settings.askRules.title')}
                          </h3>
                          <ul
                            className={`${cardClass} divide-y divide-line overflow-hidden px-4 py-1 tablet:px-6`}
                          >
                            {askRules.map((rule) => (
                              <AskRuleRow key={rule.id} rule={rule} />
                            ))}
                          </ul>
                        </div>
                      )}
                    </Section>
                  ) : effectiveSection === 'plugins' ? (
                    <Section
                      id="settings-plugins"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.plugins.subtitle')}
                    >
                      <PluginsList plugins={settings.plugins} />
                    </Section>
                  ) : (
                    <Section
                      id="settings-devices"
                      headingId={sectionHeadingId}
                      subtitle={t('settings.devices.subtitle')}
                    >
                      <DevicesSection setup={settings.devices} />
                    </Section>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
