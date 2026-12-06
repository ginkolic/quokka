// Signing in to a subscription through pi, driven from Settings. pi's login flow runs here, in the
// daemon; what it shows the user (a sign-in link, a device code) and what it asks back (a pasted
// code, a choice) become the sign-in's state, which Settings shows and answers. Only the user's
// press starts it, one at a time, and it ends after ten minutes. The sign-in pi returns is kept in
// the secret store and never shown.
import type { AuthEvent, AuthInteraction, AuthPrompt } from '@earendil-works/pi-ai';
import type { AssistantSignIn } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { Ledger } from '../platform/ledger.ts';
import { UserError } from '../shared/errors.ts';
import { redact } from '../shared/redact.ts';
import { SUBSCRIPTIONS, deviceId, quietModels } from './config.ts';

/** Long enough to finish signing in on another device; a device code lasts about as long. */
const SIGN_IN_MS = 10 * 60 * 1000;
const ANSWER_MAX = 4096;

export class SubscriptionSignIn {
  private readonly ledger: Ledger;
  private readonly secrets: string;
  private readonly changed: () => void;
  private readonly signedIn: (provider: string) => Promise<void>;
  private current: AssistantSignIn | undefined;
  private abort: AbortController | undefined;
  private answer: ((value: string) => void) | undefined;

  constructor(options: {
    ledger: Ledger;
    secrets: string;
    /** Something the user sees changed. */
    changed: () => void;
    /** The sign-in is kept; record it. */
    signedIn: (provider: string) => Promise<void>;
  }) {
    this.ledger = options.ledger;
    this.secrets = options.secrets;
    this.changed = options.changed;
    this.signedIn = options.signedIn;
  }

  view(): AssistantSignIn | undefined {
    return this.current;
  }

  /** Start signing in, replacing one under way. Returns once the flow has started. */
  start(provider: string): void {
    const factory = SUBSCRIPTIONS[provider];
    if (!factory) throw new UserError(t('api.badBody'));
    this.stop();
    const abort = new AbortController();
    this.abort = abort;
    this.current = { provider, step: 'starting' };
    const timer = setTimeout(() => abort.abort(new Error('expired')), SIGN_IN_MS);
    timer.unref();
    const set = (next: AssistantSignIn) => {
      if (this.abort !== abort) return;
      this.current = next;
      this.changed();
    };
    const interaction: AuthInteraction = {
      signal: abort.signal,
      notify: (event: AuthEvent) => {
        const now = this.current;
        if (!now || this.abort !== abort) return;
        if (event.type === 'auth_url') set({ ...now, step: 'link', url: event.url });
        else if (event.type === 'device_code')
          set({ ...now, step: 'code', url: event.verificationUri, code: event.userCode });
        else if (event.type === 'progress' && now.step !== 'link' && now.step !== 'code')
          set({ ...now, step: 'waiting' });
      },
      prompt: (prompt: AuthPrompt) =>
        new Promise<string>((resolve, reject) => {
          const now = this.current;
          if (!now || this.abort !== abort) return reject(new Error('cancelled'));
          const done = () => {
            this.answer = undefined;
            const after = this.current;
            if (after?.question && this.abort === abort) {
              const { question: _, ...rest } = after;
              set(rest);
            }
          };
          prompt.signal?.addEventListener(
            'abort',
            () => {
              done();
              reject(new Error('answered elsewhere'));
            },
            { once: true },
          );
          abort.signal.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true,
          });
          this.answer = (value) => {
            done();
            resolve(value);
          };
          set({
            ...now,
            question: {
              kind: prompt.type === 'manual_code' ? 'code' : prompt.type,
              message: prompt.message,
              ...('placeholder' in prompt && prompt.placeholder
                ? { placeholder: prompt.placeholder }
                : {}),
              ...(prompt.type === 'select'
                ? { options: prompt.options.map((o) => ({ id: o.id, label: o.label })) }
                : {}),
            },
          });
        }),
    };
    const models = quietModels(this.secrets);
    void factory()
      .then((p) => {
        models.setProvider(p);
        return models.login(provider, 'oauth', interaction, {
          getDeviceId: () => deviceId(this.ledger),
        });
      })
      .then(
        async () => {
          if (this.abort !== abort) return;
          this.abort = undefined;
          this.answer = undefined;
          this.current = undefined;
          await this.signedIn(provider).catch(() => {});
          this.changed();
        },
        (err: unknown) => {
          if (this.abort !== abort) return;
          this.abort = undefined;
          this.answer = undefined;
          const expired = (abort.signal.reason as Error | undefined)?.message === 'expired';
          const detail =
            expired || abort.signal.aborted
              ? undefined
              : redact(String((err as Error)?.message ?? err)).slice(0, 500);
          if (detail) {
            const code = (err as { code?: unknown } | undefined)?.code;
            const hint =
              code === 'ERR_MODULE_NOT_FOUND'
                ? ' (OAuth flow module missing from daemon bundle/installation)'
                : '';
            console.error(`[signin:${provider}] failed${hint}: ${detail}`);
          }
          this.current = {
            provider,
            step: 'failed',
            reason: t(expired ? 'settings.signIn.expired' : 'settings.signIn.failed'),
            ...(detail ? { detail } : {}),
          };
          this.changed();
        },
      )
      .finally(() => clearTimeout(timer));
  }

  /** Answer what the sign-in asked: a pasted code, a choice or a domain. */
  reply(value: unknown): void {
    if (typeof value !== 'string' || value.length > ANSWER_MAX)
      throw new UserError(t('api.badBody'));
    if (!this.answer) throw new UserError(t('settings.signIn.nothingAsked'));
    this.answer(value);
  }

  /** Stop a sign-in under way, or clear why the last one failed. */
  cancel(): void {
    this.stop();
    this.current = undefined;
    this.changed();
  }

  /** Ends any sign-in; nothing is kept from it. */
  close(): void {
    this.stop();
  }

  private stop(): void {
    const abort = this.abort;
    this.abort = undefined;
    this.answer = undefined;
    abort?.abort(new Error('cancelled'));
  }
}
