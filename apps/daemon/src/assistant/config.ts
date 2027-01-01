// Which model the main assistant runs on, through pi. The provider and model are settings in the
// ledger, with the models saved before so the user can switch back. A model runs on:
// - an API key (built-in cloud providers, each key in its own secret file),
// - a subscription the user signed in to through pi (AGENTS.md: only when they start it themselves,
//   after being told the vendor may not allow it), or
// - an OpenAI-compatible gateway / local server (Magpie, Ollama, LM Studio, or a custom URL),
//   talking over /v1/chat/completions with an optional write-only API key.
// Nothing is picked up from the environment or another app's login: keys and URLs are passed
// explicitly, and pi's ambient lookups are turned off. The thinking level is a setting too, kept
// within what the model supports.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AuthContext,
  Credential,
  CredentialInfo,
  CredentialStore,
  Model,
  ModelThinkingLevel,
  MutableModels,
  OAuthCredential,
  Provider,
  ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import {
  clampThinkingLevel,
  createModels,
  createProvider,
  getSupportedThinkingLevels,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { writeSecret } from '../platform/secret-file.ts';
import { UserError } from '../shared/errors.ts';

// Register pi-ai's literal dynamic-import OAuth flow loaders once for Node. Without this, pi-ai
// falls back to a variable-specifier `.ts` import against `import.meta.url`, which esbuild cannot
// trace when code-splitting the desktop daemon into `.mjs` chunks (breaking sign-in and refresh).
registerLazyOAuthFlows();

type Factory = () => Promise<Provider>;

/** API-key providers, loaded only when used. */
export const PROVIDERS: Record<string, Factory> = {
  openrouter: async () =>
    (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider(),
  openai: async () => (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider(),
  anthropic: async () =>
    (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider(),
  google: async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider(),
  deepseek: async () => {
    const base = (await import('@earendil-works/pi-ai/providers/deepseek')).deepseekProvider();
    const existing = base.getModels() as Model<'openai-completions'>[];
    const template = existing[0];
    if (!template) return base;
    const ids = new Set(existing.map((m) => m.id));
    const extras: Model<'openai-completions'>[] = [];
    if (!ids.has('deepseek-chat')) {
      extras.push({
        ...template,
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        reasoning: false,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 8_192,
      });
    }
    if (!ids.has('deepseek-reasoner')) {
      extras.push({
        ...template,
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: true,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 64_000,
      });
    }
    if (extras.length === 0) return base;
    return createProvider({
      id: base.id,
      name: base.name,
      ...(base.baseUrl ? { baseUrl: base.baseUrl } : {}),
      ...(base.headers ? { headers: base.headers } : {}),
      auth: base.auth,
      models: [...existing, ...extras],
      api: openAICompletionsApi(),
    });
  },
  moonshotai: async () =>
    (await import('@earendil-works/pi-ai/providers/moonshotai')).moonshotaiProvider(),
  zai: async () => (await import('@earendil-works/pi-ai/providers/zai')).zaiProvider(),
  mistral: async () => (await import('@earendil-works/pi-ai/providers/mistral')).mistralProvider(),
  groq: async () => (await import('@earendil-works/pi-ai/providers/groq')).groqProvider(),
  xai: async () => (await import('@earendil-works/pi-ai/providers/xai')).xaiProvider(),
};

/** Providers whose subscription pi can sign in to, loaded only when used. */
export const SUBSCRIPTIONS: Record<string, Factory> = {
  anthropic: PROVIDERS['anthropic']!,
  openai: PROVIDERS['openai']!,
  'github-copilot': async () =>
    (await import('@earendil-works/pi-ai/providers/github-copilot')).githubCopilotProvider(),
  'kimi-coding': async () =>
    (await import('@earendil-works/pi-ai/providers/kimi-coding')).kimiCodingProvider(),
  xai: PROVIDERS['xai']!,
};

/** Built-in OpenAI-compatible gateway presets (Magpie, Ollama, LM Studio, plus custom). */
export interface GatewayPresetDef {
  readonly id: string;
  /** Pre-filled base URL when the user has not saved a custom one. */
  readonly defaultBaseUrl?: string;
  /** Append `/v1` automatically when the user enters only a bare origin like `http://127.0.0.1:3425`. */
  readonly appendV1OnRoot?: boolean;
  /** Placeholder API key passed to pi's OpenAI client when no user key is stored. */
  readonly fallbackApiKey: string;
}

export const GATEWAYS: Record<string, GatewayPresetDef> = {
  magpie: {
    id: 'magpie',
    defaultBaseUrl: 'http://127.0.0.1:3425/v1',
    appendV1OnRoot: true,
    fallbackApiKey: 'magpie-quokka',
  },
  ollama: {
    id: 'ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    appendV1OnRoot: true,
    fallbackApiKey: 'ollama',
  },
  lmstudio: {
    id: 'lmstudio',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    appendV1OnRoot: true,
    fallbackApiKey: 'lm-studio',
  },
  custom: {
    id: 'custom',
    fallbackApiKey: 'quokka',
  },
};

export function gatewayPresets(): { id: string; defaultBaseUrl?: string }[] {
  return Object.values(GATEWAYS).map(({ id, defaultBaseUrl }) => ({
    id,
    ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
  }));
}

/** How a model is connected: an API key, a subscription signed in through pi, or an OpenAI-compatible gateway. */
export type AuthKind = 'key' | 'subscription' | 'gateway';

export function isAuthKind(value: unknown): value is AuthKind {
  return value === 'key' || value === 'subscription' || value === 'gateway';
}

const PROVIDER_KEY = 'assistant.provider';
const MODEL_KEY = 'assistant.model';
const THINKING_KEY = 'assistant.thinking';
const AUTH_KEY = 'assistant.auth';
const VISION_KEY = 'assistant.vision';
const CONTEXT_WINDOW_KEY = 'assistant.contextWindow';
const MAX_TOKENS_KEY = 'assistant.maxTokens';
const THINKING_LEVELS_KEY = 'assistant.thinkingLevels';
const GATEWAY_URL_PREFIX = 'assistant.gatewayUrl.';
const SAVED_KEY = 'assistant.saved';
const FAST_MODEL_KEY = 'assistant.fastModel';
/** The id some sign-ins ask for (OpenAI's agent host id): made once, the same every time after. */
const DEVICE_KEY = 'assistant.deviceId';
/** Enough to switch between; a longer list is one to tidy. */
export const SAVED_MAX = 20;

const GATEWAY_URL_MAX = 256;
const MODEL_ID_MAX = 200;
const GATEWAY_FETCH_TIMEOUT_MS = 5000;
const DEFAULT_GATEWAY_CONTEXT_WINDOW = 128_000;
const DEFAULT_GATEWAY_MAX_TOKENS = 16_384;
const GATEWAY_CACHE_MAX = 2000;

export type ThinkingLevel = ModelThinkingLevel;

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const DEFAULT_GATEWAY_THINKING: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly unknown[]).includes(value);
}

/** Where a provider's key is kept. Provider names come from PROVIDERS, so they are safe file names. */
export function keyPath(secrets: string, provider: string): string {
  return join(secrets, 'assistant-keys', provider);
}

/** Where a gateway's optional API key is kept. Names come from GATEWAYS. */
export function gatewayKeyPath(secrets: string, provider: string): string {
  return join(secrets, 'assistant-gateway-keys', provider);
}

/** Where a provider's subscription sign-in is kept. Names come from SUBSCRIPTIONS. */
export function signInPath(secrets: string, provider: string): string {
  return join(secrets, 'assistant-signins', `${provider}.json`);
}

/** A model set up once, to switch back to without its key or sign-in again. */
export interface SavedModel {
  provider: string;
  model: string;
  thinking?: ThinkingLevel;
  /** Absent for an API key. */
  auth?: 'subscription' | 'gateway';
  /** Optional explicit image-input capability override (primarily for custom/gateway models). */
  vision?: boolean;
}

type Target = { provider: string; model: string; auth?: AuthKind | undefined };

const kind = (entry: { auth?: AuthKind | undefined }): AuthKind => entry.auth ?? 'key';
const same = (a: Target, b: Target) =>
  a.provider === b.provider && a.model === b.model && kind(a) === kind(b);

/** A model ready to stream, and how to name it to the user. */
export interface AssistantRuntime {
  /** Such as `pi · openrouter/deepseek/deepseek-v4.1-flash`. */
  label: string;
  models: MutableModels;
  model: Model<never> | Model<string>;
  /** Undefined on a subscription: pi takes the sign-in from the credential store and refreshes it. */
  apiKey: string | undefined;
  /** How hard the model thinks, within what it supports. */
  thinking: ThinkingLevel;
}

/** Cached capability metadata discovered from a gateway's `/models` endpoint. */
interface GatewayModelMeta {
  name?: string;
  vision?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  thinking?: ThinkingLevel[];
}

const gatewayModelCache = new Map<string, GatewayModelMeta>();

function cacheGatewayMeta(
  provider: string,
  baseUrl: string,
  modelId: string,
  meta: GatewayModelMeta,
): void {
  if (gatewayModelCache.size >= GATEWAY_CACHE_MAX) gatewayModelCache.clear();
  gatewayModelCache.set(`${provider}\0${baseUrl}\0${modelId}`, meta);
}

function readCachedGatewayMeta(
  provider: string,
  baseUrl: string,
  modelId: string,
): GatewayModelMeta | undefined {
  return gatewayModelCache.get(`${provider}\0${baseUrl}\0${modelId}`);
}

/** Validate and normalize an OpenAI-compatible gateway base URL. */
export function normalizeGatewayBaseUrl(raw: string, provider?: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > GATEWAY_URL_MAX || /\s/.test(trimmed))
    throw new UserError(t('assistant.badGatewayUrl'));
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UserError(t('assistant.badGatewayUrl'));
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new UserError(t('assistant.badGatewayUrl'));
  }
  const preset = provider ? GATEWAYS[provider] : undefined;
  if (preset?.appendV1OnRoot && (parsed.pathname === '' || parsed.pathname === '/')) {
    parsed.pathname = '/v1';
  }
  return parsed.toString().replace(/\/+$/, '');
}

/** Effective base URL for a gateway provider: saved setting first, else preset default. */
export function gatewayBaseUrl(ledger: Ledger, provider: string): string | undefined {
  const preset = GATEWAYS[provider];
  if (!preset) return undefined;
  const saved = ledger.setting(`${GATEWAY_URL_PREFIX}${provider}`);
  if (saved) {
    try {
      return normalizeGatewayBaseUrl(saved, provider);
    } catch {
      return preset.defaultBaseUrl;
    }
  }
  return preset.defaultBaseUrl;
}

/** Saved custom/explicit gateway URLs keyed by gateway id. */
export function gatewayUrls(ledger: Ledger): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of Object.keys(GATEWAYS)) {
    const saved = ledger.setting(`${GATEWAY_URL_PREFIX}${id}`);
    if (saved) out[id] = saved;
  }
  return out;
}

/** What is set up, without loading anything. */
export function assistantSettings(ledger: Ledger): SavedModel | undefined {
  const provider = ledger.setting(PROVIDER_KEY);
  const model = ledger.setting(MODEL_KEY);
  const thinking = ledger.setting(THINKING_KEY);
  const auth = ledger.setting(AUTH_KEY);
  if (!provider || !model) return undefined;
  return {
    provider,
    model,
    // Unset when the model was saved before levels were kept: the model's lowest is used.
    ...(isThinkingLevel(thinking) ? { thinking } : {}),
    ...(auth === 'subscription' || auth === 'gateway' ? { auth } : {}),
  };
}

export function runtimeLabel(settings: Target): string {
  return kind(settings) === 'subscription'
    ? t('assistant.subscriptionRuntime', { provider: settings.provider, model: settings.model })
    : `pi · ${settings.provider}/${settings.model}`;
}

/** Whether what a model needs to run is in place: its key, its sign-in, or its gateway URL. */
export function isModelReady(ledger: Ledger, secrets: string, target: Target): boolean {
  const auth = kind(target);
  if (auth === 'subscription') return signedIn(secrets, target.provider);
  if (auth === 'gateway') return gatewayBaseUrl(ledger, target.provider) !== undefined;
  return readKey(ledger, secrets, target.provider) !== undefined;
}

/** The label once the provider, model and key/sign-in/gateway URL are all set up; otherwise undefined. */
export function readyLabel(ledger: Ledger, secrets: string): string | undefined {
  const settings = assistantSettings(ledger);
  return settings && isModelReady(ledger, secrets, settings) ? runtimeLabel(settings) : undefined;
}

/** Optional saved model configured for fast background jobs (judge, triage, closure, summaries). */
export function fastModelSettings(ledger: Ledger): SavedModel | undefined {
  const raw = ledger.setting(FAST_MODEL_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed['provider'] !== 'string' || typeof parsed['model'] !== 'string')
      return undefined;
    const auth =
      parsed['auth'] === 'subscription' || parsed['auth'] === 'gateway'
        ? parsed['auth']
        : undefined;
    const target: SavedModel = {
      provider: parsed['provider'],
      model: parsed['model'],
      ...(auth ? { auth } : {}),
    };
    return savedModels(ledger).some((entry) => same(entry, target)) ? target : undefined;
  } catch {
    return undefined;
  }
}

/** Persist or clear the optional background fast model pointer. */
export function setFastModelSetting(ledger: Ledger, target: Target | null): SavedModel | undefined {
  if (target === null) {
    ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(FAST_MODEL_KEY);
    return undefined;
  }
  const auth = kind(target);
  const stored: SavedModel = {
    provider: target.provider,
    model: target.model,
    ...(auth === 'subscription' || auth === 'gateway' ? { auth } : {}),
  };
  ledger.setSetting(FAST_MODEL_KEY, JSON.stringify(stored));
  return stored;
}

/** Unambiguous saved-model spec (`<auth>:<provider>/<model>`) for the fast model when ready. */
export function fastModelSpec(ledger: Ledger, secrets: string): string | undefined {
  const fast = fastModelSettings(ledger);
  if (!fast || !isModelReady(ledger, secrets, fast)) return undefined;
  return `${kind(fast)}:${fast.provider}/${fast.model}`;
}

/** Label of the configured background fast model, optionally falling back to main assistant. */
export function readyFastLabel(
  ledger: Ledger,
  secrets: string,
  options: { fallbackToMain?: boolean } = {},
): string | undefined {
  const fast = fastModelSettings(ledger);
  if (fast && isModelReady(ledger, secrets, fast)) return runtimeLabel(fast);
  return options.fallbackToMain ? readyLabel(ledger, secrets) : undefined;
}

/** Whether the configured model accepts image input, when known without loading providers. */
export function readyVision(ledger: Ledger, secrets: string): boolean | undefined {
  const settings = assistantSettings(ledger);
  if (!settings || !isModelReady(ledger, secrets, settings)) return undefined;
  const kept = ledger.setting(VISION_KEY);
  return kept === '1' ? true : kept === '0' ? false : undefined;
}

/** Whether the model in use has its key, sign-in, or gateway URL ready, without returning secrets. */
export function hasKey(ledger: Ledger, secrets: string): boolean {
  const settings = assistantSettings(ledger);
  return settings !== undefined && isModelReady(ledger, secrets, settings);
}

/** The API-key providers a key is kept for, without the keys. */
export function keptKeys(ledger: Ledger, secrets: string): string[] {
  return Object.keys(PROVIDERS).filter((provider) => readKey(ledger, secrets, provider));
}

/** The gateways that have an optional API key kept, without the keys. */
export function keptGatewayKeys(secrets: string): string[] {
  return Object.keys(GATEWAYS).filter((provider) => readGatewayKey(secrets, provider));
}

/** The subscriptions signed in to, without the sign-ins. */
export function signedInProviders(secrets: string): string[] {
  return Object.keys(SUBSCRIPTIONS).filter((provider) => signedIn(secrets, provider));
}

function signedIn(secrets: string, provider: string): boolean {
  return Boolean(SUBSCRIPTIONS[provider]) && readSignIn(secrets, provider) !== undefined;
}

function readSignIn(secrets: string, provider: string): OAuthCredential | undefined {
  try {
    const parsed = JSON.parse(readFileSync(signInPath(secrets, provider), 'utf8')) as unknown;
    const credential = parsed as Partial<OAuthCredential>;
    return credential?.type === 'oauth' &&
      typeof credential.refresh === 'string' &&
      typeof credential.access === 'string'
      ? (credential as OAuthCredential)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Writes per provider, one after another, so a refresh never races a sign-in. */
const writes = new Map<string, Promise<unknown>>();

/**
 * The sign-ins as pi's credential store: one owner-only file per subscription. Only sign-ins live
 * here; API keys are passed with each request instead.
 */
export class SignInStore implements CredentialStore {
  private readonly secrets: string;
  constructor(secrets: string) {
    this.secrets = secrets;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return SUBSCRIPTIONS[providerId] ? readSignIn(this.secrets, providerId) : undefined;
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return signedInProviders(this.secrets).map((providerId) => ({ providerId, type: 'oauth' }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const path = `${this.secrets}\0${providerId}`;
    const run = (writes.get(path) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (!SUBSCRIPTIONS[providerId]) throw new Error(`not a subscription: ${providerId}`);
        const current = readSignIn(this.secrets, providerId);
        const next = await fn(current);
        if (next === undefined) return current;
        if (next.type !== 'oauth') throw new Error('only sign-ins are kept here');
        writeSecret(signInPath(this.secrets, providerId), `${JSON.stringify(next)}\n`);
        return next;
      });
    writes.set(path, run);
    return run;
  }

  async delete(providerId: string): Promise<void> {
    await this.modify(providerId, async () => undefined);
    rmSync(signInPath(this.secrets, providerId), { force: true });
  }
}

/**
 * Before keys were kept per provider, one file held the key of the provider then set up. It moves
 * to that provider's own file the first time a key is read.
 */
function adoptOldKey(ledger: Ledger, secrets: string): void {
  const old = join(secrets, 'assistant-key');
  if (!existsSync(old)) return;
  const provider = ledger.setting(PROVIDER_KEY);
  if (!provider || !PROVIDERS[provider]) return;
  const path = keyPath(secrets, provider);
  if (existsSync(path)) {
    rmSync(old, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  renameSync(old, path);
}

function readKey(ledger: Ledger, secrets: string, provider: string): string | undefined {
  if (!PROVIDERS[provider]) return undefined;
  adoptOldKey(ledger, secrets);
  try {
    const key = readFileSync(keyPath(secrets, provider), 'utf8').trim();
    return key.length > 0 ? key : undefined;
  } catch {
    return undefined;
  }
}

function readGatewayKey(secrets: string, provider: string): string | undefined {
  if (!GATEWAYS[provider]) return undefined;
  try {
    const key = readFileSync(gatewayKeyPath(secrets, provider), 'utf8').trim();
    return key.length > 0 ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The id this install gives sign-ins that ask for one; made on first use. */
export function deviceId(ledger: Ledger): string {
  const kept = ledger.setting(DEVICE_KEY);
  if (kept) return kept;
  const id = randomUUID();
  ledger.setSetting(DEVICE_KEY, id);
  return id;
}

/**
 * The saved models, in the order they were first saved. The one set up now is always among them,
 * also when it was set up before models were saved.
 */
export function savedModels(ledger: Ledger): SavedModel[] {
  let saved: SavedModel[] = [];
  try {
    const parsed: unknown = JSON.parse(ledger.setting(SAVED_KEY) ?? '[]');
    if (Array.isArray(parsed))
      saved = parsed.flatMap((entry: unknown) => {
        const { provider, model, thinking, auth, vision } = (entry ?? {}) as Record<
          string,
          unknown
        >;
        if (typeof provider !== 'string' || typeof model !== 'string') return [];
        return [
          {
            provider,
            model,
            ...(isThinkingLevel(thinking) ? { thinking } : {}),
            ...(auth === 'subscription' || auth === 'gateway' ? { auth } : {}),
            ...(typeof vision === 'boolean' ? { vision } : {}),
          },
        ];
      });
  } catch {
    saved = [];
  }
  const current = assistantSettings(ledger);
  return current && !saved.some((entry) => same(entry, current)) ? [current, ...saved] : saved;
}

/**
 * Take a model off the saved list. Its provider's key, or its sign-in, goes too once no saved model
 * uses it. The caller makes sure it is not the model set up now.
 */
export function forgetModel(
  ledger: Ledger,
  secrets: string,
  target: Target,
): { found: boolean; credentialRemoved: boolean } {
  const saved = savedModels(ledger);
  if (!saved.some((entry) => same(entry, target)))
    return { found: false, credentialRemoved: false };
  const rest = saved.filter((entry) => !same(entry, target));
  const auth = kind(target);
  const lastOfProvider = !rest.some(
    (entry) => entry.provider === target.provider && kind(entry) === auth,
  );
  const hasStoredCredential =
    auth === 'subscription'
      ? signedIn(secrets, target.provider)
      : auth === 'gateway'
        ? readGatewayKey(secrets, target.provider) !== undefined
        : readKey(ledger, secrets, target.provider) !== undefined;
  const credentialRemoved = lastOfProvider && hasStoredCredential;
  ledger.setSetting(SAVED_KEY, JSON.stringify(rest));
  const fast = fastModelSettings(ledger);
  if (!fast || same(fast, target)) {
    const rawFast = ledger.setting(FAST_MODEL_KEY);
    if (rawFast !== undefined) {
      ledger.db.prepare('DELETE FROM setting WHERE key = ?').run(FAST_MODEL_KEY);
    }
  }
  if (credentialRemoved) {
    rmSync(
      auth === 'subscription'
        ? signInPath(secrets, target.provider)
        : auth === 'gateway'
          ? gatewayKeyPath(secrets, target.provider)
          : keyPath(secrets, target.provider),
      { force: true },
    );
  }
  return { found: true, credentialRemoved };
}

/** pi looks for keys in the environment and in other apps' files; Quokka never lets it. */
const NOTHING_AMBIENT: AuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

/**
 * Requests name neither pi nor this machine; providers see a plain client. With `secrets`, pi
 * reads and refreshes the sign-ins kept there.
 */
export function quietModels(secrets?: string): MutableModels {
  return createModels({
    identity: { userAgent: 'short', attribution: null },
    authContext: NOTHING_AMBIENT,
    ...(secrets === undefined ? {} : { credentials: new SignInStore(secrets) }),
  });
}

function factoryFor(provider: string, auth: 'key' | 'subscription'): Factory {
  const table = auth === 'subscription' ? SUBSCRIPTIONS : PROVIDERS;
  const factory = Object.hasOwn(table, provider) ? table[provider] : undefined;
  if (typeof factory !== 'function')
    throw new UserError(
      t('assistant.unknownProvider', { provider, providers: Object.keys(table).join(', ') }),
    );
  return factory;
}

function gatewayPresetFor(provider: string): GatewayPresetDef {
  const preset = Object.hasOwn(GATEWAYS, provider) ? GATEWAYS[provider] : undefined;
  if (!preset)
    throw new UserError(
      t('assistant.unknownProvider', { provider, providers: Object.keys(GATEWAYS).join(', ') }),
    );
  return preset;
}

/** Best-effort vision heuristic when a gateway's `/models` omits modality metadata. */
function inferGatewayVision(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (lower.startsWith('group/')) return true;
  if (/\b(?:embedding|embed|rerank|tts|whisper|moderation)\b/.test(lower)) return false;
  return /(?:claude|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|chatgpt-4o|o3|o4|gemini|pixtral|llava|minicpm-v|internvl|qwen[\d.]*-vl|qvq|glm-4v|glm-4\.5v|glm-4\.6v|kimi-k2\.5|moonshot-v1.*vision|grok-[234]|llama-3\.2.*vision|llama-4|mistral-small-3|vision|vl\b)/.test(
    lower,
  );
}

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parseGatewayVision(item: Record<string, unknown>): boolean | undefined {
  if (typeof item['vision'] === 'boolean') return item['vision'];
  if (typeof item['supports_vision'] === 'boolean') return item['supports_vision'];
  if (typeof item['supportsVision'] === 'boolean') return item['supportsVision'];
  const capabilities = item['capabilities'] as Record<string, unknown> | undefined;
  if (capabilities && typeof capabilities['vision'] === 'boolean') return capabilities['vision'];
  const modalities = item['modalities'] as Record<string, unknown> | undefined;
  if (Array.isArray(modalities?.['input'])) {
    return modalities['input'].includes('image');
  }
  const arch = item['architecture'] as Record<string, unknown> | undefined;
  if (Array.isArray(arch?.['input_modalities'])) {
    return arch['input_modalities'].includes('image');
  }
  if (Array.isArray(item['input'])) {
    return item['input'].includes('image');
  }
  return undefined;
}

function parseGatewayThinking(item: Record<string, unknown>): ThinkingLevel[] | undefined {
  const rawList = item['efforts'] ?? item['reasoning_efforts'] ?? item['supported_efforts'];
  if (Array.isArray(rawList)) {
    const parsed: ThinkingLevel[] = ['off'];
    for (const entry of rawList) {
      const normalized = entry === 'none' ? 'off' : entry;
      if (isThinkingLevel(normalized) && !parsed.includes(normalized)) parsed.push(normalized);
    }
    return parsed;
  }
  if (item['reasoning'] === false || item['supports_reasoning'] === false) {
    return ['off'];
  }
  const capabilities = item['capabilities'] as Record<string, unknown> | undefined;
  if (capabilities && capabilities['reasoning'] === false) {
    return ['off'];
  }
  return undefined;
}

function thinkingLevelMapFor(levels: readonly ThinkingLevel[] | undefined): {
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
} {
  if (!levels || levels.length === 0) return { reasoning: true };
  if (levels.length === 1 && levels[0] === 'off') return { reasoning: false };
  const set = new Set(levels);
  const map: ThinkingLevelMap = {};
  for (const level of THINKING_LEVELS) {
    if (level === 'off') continue;
    if (set.has(level)) {
      if (level === 'xhigh' || level === 'max') map[level] = level;
    } else if (level !== 'xhigh' && level !== 'max') {
      map[level] = null;
    }
  }
  return { reasoning: true, ...(Object.keys(map).length > 0 ? { thinkingLevelMap: map } : {}) };
}

function buildGatewayModel(
  provider: string,
  modelId: string,
  baseUrl: string,
  meta?: GatewayModelMeta,
): Model<'openai-completions'> {
  const { reasoning, thinkingLevelMap } = thinkingLevelMapFor(meta?.thinking);
  const vision = meta?.vision ?? inferGatewayVision(modelId);
  return {
    id: modelId,
    name: meta?.name ?? modelId,
    api: 'openai-completions',
    provider,
    baseUrl,
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: vision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: meta?.contextWindow ?? DEFAULT_GATEWAY_CONTEXT_WINDOW,
    maxTokens: meta?.maxTokens ?? DEFAULT_GATEWAY_MAX_TOKENS,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      supportsUsageInStreaming: true,
      supportsStrictMode: false,
    },
  };
}

function createGatewayRuntime(
  provider: string,
  modelId: string,
  baseUrl: string,
  apiKey: string,
  meta?: GatewayModelMeta,
): { models: MutableModels; model: Model<'openai-completions'> } {
  const model = buildGatewayModel(provider, modelId, baseUrl, meta);
  const models = quietModels();
  models.setProvider(
    createProvider({
      id: provider,
      name: provider,
      baseUrl,
      auth: {
        apiKey: {
          name: `${provider} API key`,
          resolve: async () => ({ auth: { apiKey } }),
        },
      },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  return { models, model };
}

async function findModel(
  provider: string,
  id: string,
  auth: 'key' | 'subscription',
  secrets?: string,
): Promise<{ models: MutableModels; model: Model<string> }> {
  const factory = factoryFor(provider, auth);
  const models = quietModels(secrets);
  models.setProvider(await factory());
  const model = models.getModel(provider, id) as Model<string> | undefined;
  if (!model) throw new UserError(t('assistant.unknownModel', { provider, model: id }));
  return { models, model };
}

/** The level to use with a model: the one asked for, or its lowest, kept within what it supports. */
function thinkingFor(model: Model<string>, level: string | undefined): ThinkingLevel {
  return clampThinkingLevel(model, isThinkingLevel(level) ? level : 'off');
}

/** Query an OpenAI-compatible gateway's `/models` endpoint and cache per-model capability metadata. */
export async function fetchGatewayModels(
  provider: string,
  baseUrl: string,
  apiKey?: string,
  options: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {},
): Promise<{ id: string; name: string; thinking: ThinkingLevel[]; vision: boolean }[]> {
  const preset = gatewayPresetFor(provider);
  const normalized = normalizeGatewayBaseUrl(baseUrl, provider);
  const token = apiKey?.trim() || preset.fallbackApiKey;
  const doFetch = options.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(`${normalized}/models`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? GATEWAY_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new UserError(t('assistant.gatewayFetchFailed', { url: normalized }));
  }
  if (!res.ok) {
    throw new UserError(t('assistant.gatewayHttpError', { status: res.status }));
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new UserError(t('assistant.gatewayFetchFailed', { url: normalized }));
  }
  const rawItems = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : [];
  const seen = new Set<string>();
  const out: { id: string; name: string; thinking: ThinkingLevel[]; vision: boolean }[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
    if (!id || id.length > MODEL_ID_MAX || seen.has(id)) continue;
    seen.add(id);
    const name =
      typeof item['name'] === 'string' && item['name'].trim()
        ? item['name'].trim()
        : typeof item['display_name'] === 'string' && item['display_name'].trim()
          ? item['display_name'].trim()
          : id;
    const contextWindow =
      parsePositiveInt(item['context_window']) ??
      parsePositiveInt(item['context_length']) ??
      parsePositiveInt(item['max_context_length']) ??
      parsePositiveInt(item['input_token_limit']);
    const maxTokens =
      parsePositiveInt(item['max_output_tokens']) ??
      parsePositiveInt(item['max_tokens']) ??
      parsePositiveInt(item['output_token_limit']);
    const explicitVision = parseGatewayVision(item);
    const vision = explicitVision ?? inferGatewayVision(id);
    const thinking = parseGatewayThinking(item);
    const meta: GatewayModelMeta = {
      name,
      vision,
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(thinking ? { thinking } : {}),
    };
    cacheGatewayMeta(provider, normalized, id, meta);
    const levels = thinking ?? [...DEFAULT_GATEWAY_THINKING];
    out.push({ id, name, thinking: levels, vision });
  }
  return out;
}

/** The models a provider or gateway offers, for picking one, with the levels each supports. */
export async function modelChoices(
  provider: string,
  auth: AuthKind = 'key',
  options: {
    ledger?: Ledger;
    secrets?: string;
    baseUrl?: string;
    key?: string;
    fetch?: typeof globalThis.fetch;
  } = {},
): Promise<{ id: string; name: string; thinking: ThinkingLevel[]; vision: boolean }[]> {
  if (auth === 'gateway') {
    const preset = gatewayPresetFor(provider);
    const rawUrl =
      options.baseUrl?.trim() ||
      (options.ledger ? gatewayBaseUrl(options.ledger, provider) : preset.defaultBaseUrl);
    if (!rawUrl) throw new UserError(t('assistant.gatewayUrlNeeded', { provider }));
    const apiKey =
      options.key?.trim() ||
      (options.secrets ? readGatewayKey(options.secrets, provider) : undefined);
    return fetchGatewayModels(provider, rawUrl, apiKey, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }
  const factory = factoryFor(provider, auth);
  const models = quietModels();
  models.setProvider(await factory());
  return models
    .getModels(provider)
    .map((model) => ({
      id: model.id,
      name: model.name,
      thinking: getSupportedThinkingLevels(model),
      vision: model.input.includes('image'),
      cost: model.cost?.input ?? 0,
    }))
    .sort((a, b) => a.cost - b.cost || a.id.localeCompare(b.id))
    .map(({ id, name, thinking, vision }) => ({ id, name, thinking, vision }));
}

function readStoredGatewayMeta(ledger: Ledger): GatewayModelMeta {
  const visionFlag = ledger.setting(VISION_KEY);
  const rawContext = Number(ledger.setting(CONTEXT_WINDOW_KEY));
  const rawMax = Number(ledger.setting(MAX_TOKENS_KEY));
  let thinking: ThinkingLevel[] | undefined;
  try {
    const parsed: unknown = JSON.parse(ledger.setting(THINKING_LEVELS_KEY) ?? 'null');
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((entry): entry is ThinkingLevel => isThinkingLevel(entry));
      if (valid.length > 0) thinking = valid;
    }
  } catch {
    thinking = undefined;
  }
  return {
    ...(visionFlag === '1' ? { vision: true } : visionFlag === '0' ? { vision: false } : {}),
    ...(Number.isInteger(rawContext) && rawContext > 0 ? { contextWindow: rawContext } : {}),
    ...(Number.isInteger(rawMax) && rawMax > 0 ? { maxTokens: rawMax } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

async function loadRuntimeFor(
  ledger: Ledger,
  secrets: string,
  target: NonNullable<ReturnType<typeof assistantSettings>>,
  thinkingOverride: string | undefined,
  syncActiveVision: boolean,
): Promise<AssistantRuntime | undefined> {
  if (!isModelReady(ledger, secrets, target)) return undefined;
  const savedMatch = savedModels(ledger).find((entry) => same(entry, target));
  const visionOverride = savedMatch?.vision;
  const auth = kind(target);
  if (auth === 'gateway') {
    const preset = GATEWAYS[target.provider];
    const baseUrl = gatewayBaseUrl(ledger, target.provider);
    if (!preset || !baseUrl) return undefined;
    const apiKey = readGatewayKey(secrets, target.provider) ?? preset.fallbackApiKey;
    const cachedMeta =
      readCachedGatewayMeta(target.provider, baseUrl, target.model) ??
      (syncActiveVision ? readStoredGatewayMeta(ledger) : undefined);
    const meta: GatewayModelMeta | undefined =
      visionOverride !== undefined ? { ...cachedMeta, vision: visionOverride } : cachedMeta;
    const { models, model } = createGatewayRuntime(
      target.provider,
      target.model,
      baseUrl,
      apiKey,
      meta,
    );
    if (syncActiveVision) {
      const visionFlag = model.input.includes('image') ? '1' : '0';
      if (ledger.setting(VISION_KEY) !== visionFlag) ledger.setSetting(VISION_KEY, visionFlag);
    }
    return {
      label: runtimeLabel(target),
      models,
      model,
      apiKey,
      thinking: thinkingFor(model, thinkingOverride ?? target.thinking),
    };
  }
  const subscription = auth === 'subscription';
  const { models, model: baseModel } = await findModel(
    target.provider,
    target.model,
    auth,
    subscription ? secrets : undefined,
  );
  const model: Model<string> =
    visionOverride === undefined
      ? baseModel
      : {
          ...baseModel,
          input: visionOverride ? ['text', 'image'] : ['text'],
        };
  if (syncActiveVision) {
    const visionFlag = model.input.includes('image') ? '1' : '0';
    if (ledger.setting(VISION_KEY) !== visionFlag) ledger.setSetting(VISION_KEY, visionFlag);
  }
  return {
    label: runtimeLabel(target),
    models,
    model,
    apiKey: subscription ? undefined : readKey(ledger, secrets, target.provider),
    thinking: thinkingFor(model, thinkingOverride ?? target.thinking),
  };
}

/** The runtime as set up now, or undefined when the provider, model, or credential/gateway URL is missing. */
export async function loadRuntime(
  ledger: Ledger,
  secrets: string,
): Promise<AssistantRuntime | undefined> {
  const settings = assistantSettings(ledger);
  if (!settings) return undefined;
  return loadRuntimeFor(ledger, secrets, settings, ledger.setting(THINKING_KEY), true);
}

/**
 * Load the optional fast background model runtime (thinking forced off, never overwriting active
 * vision metadata). Returns `undefined` when unset or unavailable unless `fallbackToMain` is
 * explicitly enabled, so silent background jobs never burn the main assistant's model/quota.
 */
export async function loadFastRuntime(
  ledger: Ledger,
  secrets: string,
  options: { fallbackToMain?: boolean } = {},
): Promise<AssistantRuntime | undefined> {
  const fast = fastModelSettings(ledger);
  if (fast) {
    const resolved = await loadRuntimeFor(ledger, secrets, fast, 'off', false);
    if (resolved) return resolved;
  }
  if (!options.fallbackToMain) return undefined;
  const active = await loadRuntime(ledger, secrets);
  if (!active) return undefined;
  return { ...active, thinking: thinkingFor(active.model, 'off') };
}

export interface ConfigureAssistantOptions {
  provider: string;
  model: string;
  key?: string;
  thinking?: ThinkingLevel;
  auth?: AuthKind;
  baseUrl?: string;
  clearKey?: boolean;
  /** Explicit vision capability override; null resets to auto-detected capability. */
  vision?: boolean | null;
}

/**
 * Validate provider, model, key/sign-in, gateway URL, and saved-model capacity without mutating
 * state or writing secrets. Used before recording an audit entry so rejected inputs never pollute
 * the immutable audit trail.
 */
export async function validateAssistantOptions(
  ledger: Ledger,
  secrets: string,
  options: ConfigureAssistantOptions,
): Promise<void> {
  const auth = kind(options);
  const modelId = options.model.trim();
  const saved = savedModels(ledger);
  const before = saved.find((entry) =>
    same(entry, { provider: options.provider, model: modelId, auth }),
  );
  if (!before && saved.length >= SAVED_MAX)
    throw new UserError(t('assistant.tooMany', { max: SAVED_MAX }));

  const key = options.key?.trim();

  if (auth === 'gateway') {
    gatewayPresetFor(options.provider);
    if (!modelId || modelId.length > MODEL_ID_MAX || /[\r\n\0]/.test(modelId))
      throw new UserError(t('assistant.badModel'));
    if (options.clearKey && key !== undefined) throw new UserError(t('api.badBody'));
    const resolvedBaseUrl =
      options.baseUrl !== undefined && options.baseUrl.trim() !== ''
        ? normalizeGatewayBaseUrl(options.baseUrl, options.provider)
        : gatewayBaseUrl(ledger, options.provider);
    if (!resolvedBaseUrl)
      throw new UserError(t('assistant.gatewayUrlNeeded', { provider: options.provider }));
    if (key !== undefined && (key.length === 0 || /\s/.test(key)))
      throw new UserError(t('assistant.badKey'));
    return;
  }

  if (options.baseUrl !== undefined || options.clearKey !== undefined)
    throw new UserError(t('api.badBody'));

  await findModel(options.provider, modelId, auth);
  if (auth === 'subscription') {
    if (key !== undefined) throw new UserError(t('api.badBody'));
    if (!signedIn(secrets, options.provider))
      throw new UserError(t('assistant.notSignedIn', { provider: options.provider }));
  } else {
    if (key !== undefined && (key.length === 0 || /\s/.test(key)))
      throw new UserError(t('assistant.badKey'));
    if (key === undefined && !readKey(ledger, secrets, options.provider))
      throw new UserError(t('assistant.noKey', { provider: options.provider }));
  }
}

/**
 * Set the provider and model, and the key, gateway URL and thinking level when given, and save the
 * model to switch back to later. Checks the model exists (for built-in providers) or is a valid ID
 * (for gateways) and that the provider has its key, sign-in, or gateway URL. The level kept is what
 * the model supports nearest to the one asked for, else the one saved with this model, else the one
 * in use; it is returned.
 */
export async function configureAssistant(
  ledger: Ledger,
  secrets: string,
  options: ConfigureAssistantOptions,
): Promise<ThinkingLevel> {
  const auth = kind(options);
  const modelId = options.model.trim();
  const saved = savedModels(ledger);
  const before = saved.find((entry) =>
    same(entry, { provider: options.provider, model: modelId, auth }),
  );
  if (!before && saved.length >= SAVED_MAX)
    throw new UserError(t('assistant.tooMany', { max: SAVED_MAX }));

  const key = options.key?.trim();

  if (auth === 'gateway') {
    const preset = gatewayPresetFor(options.provider);
    if (!modelId || modelId.length > MODEL_ID_MAX || /[\r\n\0]/.test(modelId))
      throw new UserError(t('assistant.badModel'));
    if (options.clearKey && key !== undefined) throw new UserError(t('api.badBody'));
    const resolvedBaseUrl =
      options.baseUrl !== undefined && options.baseUrl.trim() !== ''
        ? normalizeGatewayBaseUrl(options.baseUrl, options.provider)
        : gatewayBaseUrl(ledger, options.provider);
    if (!resolvedBaseUrl)
      throw new UserError(t('assistant.gatewayUrlNeeded', { provider: options.provider }));
    if (key !== undefined && (key.length === 0 || /\s/.test(key)))
      throw new UserError(t('assistant.badKey'));
    const visionOverride =
      options.vision === null
        ? undefined
        : options.vision !== undefined
          ? options.vision
          : before?.vision;
    const cachedMeta = readCachedGatewayMeta(options.provider, resolvedBaseUrl, modelId);
    const meta =
      visionOverride !== undefined ? { ...cachedMeta, vision: visionOverride } : cachedMeta;
    const model = buildGatewayModel(options.provider, modelId, resolvedBaseUrl, meta);
    const thinking = thinkingFor(
      model,
      options.thinking ?? before?.thinking ?? ledger.setting(THINKING_KEY),
    );
    if (options.clearKey) {
      rmSync(gatewayKeyPath(secrets, options.provider), { force: true });
    } else if (key !== undefined) {
      writeSecret(gatewayKeyPath(secrets, options.provider), `${key}\n`);
    }
    const entry: SavedModel = {
      provider: options.provider,
      model: modelId,
      thinking,
      auth: 'gateway',
      ...(visionOverride !== undefined ? { vision: visionOverride } : {}),
    };
    const supportedLevels = getSupportedThinkingLevels(model);
    ledger.atomic(() => {
      ledger.setSetting(PROVIDER_KEY, options.provider);
      ledger.setSetting(MODEL_KEY, modelId);
      ledger.setSetting(THINKING_KEY, thinking);
      ledger.setSetting(AUTH_KEY, auth);
      ledger.setSetting(VISION_KEY, model.input.includes('image') ? '1' : '0');
      ledger.setSetting(`${GATEWAY_URL_PREFIX}${options.provider}`, resolvedBaseUrl);
      ledger.setSetting(CONTEXT_WINDOW_KEY, String(model.contextWindow));
      ledger.setSetting(MAX_TOKENS_KEY, String(model.maxTokens));
      ledger.setSetting(THINKING_LEVELS_KEY, JSON.stringify(supportedLevels));
      ledger.setSetting(
        SAVED_KEY,
        JSON.stringify(
          before ? saved.map((other) => (same(other, entry) ? entry : other)) : [...saved, entry],
        ),
      );
    });
    void preset;
    return thinking;
  }

  if (options.baseUrl !== undefined || options.clearKey !== undefined)
    throw new UserError(t('api.badBody'));

  const { model: baseModel } = await findModel(options.provider, modelId, auth);
  const visionOverride =
    options.vision === null
      ? undefined
      : options.vision !== undefined
        ? options.vision
        : before?.vision;
  const effectiveVision =
    visionOverride !== undefined ? visionOverride : baseModel.input.includes('image');
  const thinking = thinkingFor(
    baseModel,
    options.thinking ?? before?.thinking ?? ledger.setting(THINKING_KEY),
  );
  if (auth === 'subscription') {
    if (key !== undefined) throw new UserError(t('api.badBody'));
    if (!signedIn(secrets, options.provider))
      throw new UserError(t('assistant.notSignedIn', { provider: options.provider }));
  } else {
    if (key !== undefined && (key.length === 0 || /\s/.test(key)))
      throw new UserError(t('assistant.badKey'));
    if (key === undefined && !readKey(ledger, secrets, options.provider))
      throw new UserError(t('assistant.noKey', { provider: options.provider }));
    if (key !== undefined) writeSecret(keyPath(secrets, options.provider), `${key}\n`);
  }
  const entry: SavedModel = {
    provider: options.provider,
    model: modelId,
    thinking,
    ...(auth === 'subscription' ? { auth: 'subscription' as const } : {}),
    ...(visionOverride !== undefined ? { vision: visionOverride } : {}),
  };
  ledger.atomic(() => {
    ledger.setSetting(PROVIDER_KEY, options.provider);
    ledger.setSetting(MODEL_KEY, modelId);
    ledger.setSetting(THINKING_KEY, thinking);
    ledger.setSetting(AUTH_KEY, auth);
    ledger.setSetting(VISION_KEY, effectiveVision ? '1' : '0');
    ledger.setSetting(
      SAVED_KEY,
      JSON.stringify(
        before ? saved.map((other) => (same(other, entry) ? entry : other)) : [...saved, entry],
      ),
    );
  });
  return thinking;
}

/** For `quokka assistant` with no options: what is set up, never the key or sign-in. */
export function describeAssistant(ledger: Ledger, secrets: string): string {
  const settings = assistantSettings(ledger);
  if (!settings) return t('assistant.cli.notSet');
  const runtime = runtimeLabel(settings);
  const thinking = t(`thinking.${settings.thinking ?? 'lowest'}`);
  const auth = kind(settings);
  if (auth === 'subscription')
    return t(
      signedIn(secrets, settings.provider)
        ? 'assistant.cli.currentSignedIn'
        : 'assistant.cli.currentSignedOut',
      { runtime, thinking },
    );
  if (auth === 'gateway') {
    const url = gatewayBaseUrl(ledger, settings.provider);
    if (!url) return t('assistant.cli.currentGatewayNoUrl', { runtime, thinking });
    return t(
      readGatewayKey(secrets, settings.provider)
        ? 'assistant.cli.currentGatewayWithKey'
        : 'assistant.cli.currentGateway',
      { runtime, url, thinking },
    );
  }
  return t(
    readKey(ledger, secrets, settings.provider)
      ? 'assistant.cli.current'
      : 'assistant.cli.currentNoKey',
    { runtime, thinking },
  );
}
