// Machine-readable approval reason codes, classification, and safe reason sanitization (#183).
// Never changes approval-gate allow/ask/block decisions: only records why the gate decided as it
// did, maps worker operations to accurate reason codes, and ensures no internal paths, secrets,
// or private config leak onto approval/proposal cards or audit records.
import {
  APPROVAL_REASON_CODES,
  type ApprovalMode,
  type ApprovalReasonCode,
  type EffectKind,
  type TaskProposalOutcome,
} from '@quokka/protocol';
import { t, type StringKey } from '@quokka/strings';
import { redact } from '../shared/redact.ts';
import type { Operation } from './gate.ts';

const REASON_CODE_SET: ReadonlySet<string> = new Set(APPROVAL_REASON_CODES);

const PROPOSAL_OUTCOMES: readonly TaskProposalOutcome[] = [
  'waiting',
  'auto_started',
  'approved',
  'revised',
  'skipped',
  'expired',
  'void',
];
const PROPOSAL_OUTCOME_SET: ReadonlySet<string> = new Set(PROPOSAL_OUTCOMES);

const APPROVAL_MODES: readonly ApprovalMode[] = ['ask', 'auto', 'full'];
const APPROVAL_MODE_SET: ReadonlySet<string> = new Set(APPROVAL_MODES);

const EFFECT_WHY: Record<EffectKind, Extract<StringKey, `approval.why.${string}`>> = {
  'read-only': 'approval.why.readOnly',
  'local-write': 'approval.why.localWrite',
  'external-write': 'approval.why.externalWrite',
  'sends-as-user': 'approval.why.sendsAsUser',
  irreversible: 'approval.why.irreversible',
  money: 'approval.why.money',
  public: 'approval.why.public',
};

export function isApprovalReasonCode(value: unknown): value is ApprovalReasonCode {
  return typeof value === 'string' && REASON_CODE_SET.has(value);
}

export function isTaskProposalOutcome(value: unknown): value is TaskProposalOutcome {
  return typeof value === 'string' && PROPOSAL_OUTCOME_SET.has(value);
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && APPROVAL_MODE_SET.has(value);
}

type SnakeToCamel<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<SnakeToCamel<Tail>>}`
  : S;

type ReasonStringSlug = SnakeToCamel<ApprovalReasonCode>;

function snakeToCamel(code: ApprovalReasonCode): ReasonStringSlug {
  return code.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase()) as ReasonStringSlug;
}

/** Concise localized label for one machine-readable reason code. */
export function reasonShortText(code: ApprovalReasonCode): string {
  return t(`approval.reason.${snakeToCamel(code)}.short`);
}

/** Detailed localized explanation for one machine-readable reason code. */
export function reasonDetailText(code: ApprovalReasonCode): string {
  return t(`approval.reason.${snakeToCamel(code)}.detail`);
}

/** Localized label for an approval mode (`ask` / `auto` / `full`). */
export function approvalModeLabel(mode: ApprovalMode): string {
  return t(`approval.mode.${mode}`);
}

const REASON_DETAIL_MAX = 200;

// Patterns that could expose internal filesystem paths or local daemon directories.
const INTERNAL_PATH_PATTERNS: readonly RegExp[] = [
  /file:\/\/[^\s"'`<>()）\]]+/gi,
  /\b[A-Za-z]:\\(?:[^\s"'`<>|*?()）\]]+\\)*[^\s"'`<>|*?()）\]]*/g,
  /\b[A-Za-z]:\/(?:[^\s"'`<>|*?()）\]]+\/)*[^\s"'`<>|*?()）\]]*/g,
  /\\\\[^\s"'`<>|*?()）\]]+\\[^\s"'`<>|*?()）\]]+/g,
  /(?:^|[\s"'`(（\[])(?:~\/\.quokka|\/(?:Users|home|var|tmp|private|etc|opt|root|mnt|Volumes)\/[^\s"'`<>()）\]]+)/g,
];

/**
 * Redact secrets and strip internal filesystem paths from optional free-text reason details
 * (such as approval model explanations) before persisting or returning to clients.
 */
export function sanitizeReasonDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let cleaned = redact(raw);
  for (const pattern of INTERNAL_PATH_PATTERNS) {
    cleaned = cleaned.replace(pattern, (match) => {
      const leading = /^[\s"'`(（\[]/.test(match) ? match[0]! : '';
      return `${leading}[path]`;
    });
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '[path]') return undefined;
  if (cleaned.length > REASON_DETAIL_MAX) {
    return `${cleaned.slice(0, REASON_DETAIL_MAX - 1).trimEnd()}…`;
  }
  return cleaned;
}

/** High-risk operation surface indicators (package installs, auth/login chains, destructive/outbound). */
const HIGH_RISK_PATTERNS: readonly RegExp[] = [
  /\b(?:npm|pnpm|yarn|bun|pip|pip3|uv|poetry|cargo|brew|apt|apt-get|choco|winget|scoop)\s+(?:install|add|i|upgrade|update|uninstall|remove)\b/i,
  /安装包|安装依赖|新增依赖|升级依赖|全局安装|依赖包/,
  /\b(?:oauth|sso|authentication|authorization|credential|credentials|password|passwd|secret|secrets|jwt|keychain|ssh-key|2fa|mfa|rbac|acl)\b/i,
  /登录链路|登录流程|登录逻辑|登录认证|登录态|身份认证|鉴权|授权链路|凭证|密钥|密码|令牌|会话安全/,
  /\b(?:rm\s+-rf|git\s+reset\s+--hard|git\s+push\s+--force|drop\s+table|production|deploy|migration|payment|billing|charge|invoice|curl|wget|Invoke-WebRequest)\b/i,
  /高风险|不可逆|不可撤回|删库|生产环境|发布上线|付款|扣费|外发数据|越界|覆盖本地/,
];

/**
 * Classify whether an operation declined in Auto mode involves a high-risk surface (such as
 * package installation, login/auth/credential chains, in-place non-reversible writes, or
 * outside-boundary/destructive operations). Purely descriptive — never changes gate decisions.
 */
export function isHighRiskSurface(
  op: Pick<
    Operation,
    'effect' | 'what' | 'preview' | 'reversible' | 'boundary' | 'shellCommand' | 'proposal'
  >,
  judgeReason?: string,
): boolean {
  if (op.proposal && op.reversible === false) return true;
  if (op.boundary === 'outside' && op.effect !== 'read-only') return true;
  const parts: string[] = [op.what];
  if (op.proposal) {
    parts.push(op.proposal.title, op.proposal.summary, op.proposal.goal);
  } else if (op.shellCommand) {
    parts.push(op.preview);
  }
  if (judgeReason) parts.push(judgeReason);
  const haystack = parts.join('\n');
  return HIGH_RISK_PATTERNS.some((pattern) => pattern.test(haystack));
}

/** Map a confirm-floor operation to its specific machine-readable reason code. */
export function classifyConfirmFloorReason(
  op: Pick<Operation, 'actor' | 'tool' | 'effect' | 'reasonCode'>,
): ApprovalReasonCode {
  if (op.reasonCode) return op.reasonCode;
  if (op.tool === 'git.push') return 'confirm_floor_push';
  if (op.effect === 'sends-as-user') return 'confirm_floor_sends_as_user';
  if (op.effect === 'public') return 'confirm_floor_public';
  if (op.effect === 'money') return 'confirm_floor_money';
  if (op.effect === 'irreversible') return 'confirm_floor_irreversible';
  if (op.actor === 'assistant' && op.effect === 'external-write') {
    return 'confirm_floor_external_write';
  }
  return 'confirm_floor_rule';
}

export interface ClassifyAskReasonInput {
  op: Pick<
    Operation,
    | 'actor'
    | 'tool'
    | 'effect'
    | 'what'
    | 'where'
    | 'preview'
    | 'reversible'
    | 'confirmFloor'
    | 'boundary'
    | 'shellCommand'
    | 'proposal'
    | 'alwaysAsk'
    | 'reasonCode'
    | 'why'
  >;
  floor: boolean;
  watched: boolean;
  approvalMode: ApprovalMode;
  matchedAskRule: boolean;
  /** True when the operation is a repo task proposal and another active task runs on the same repo. */
  hasConcurrentRepoTask: boolean;
  /** Present when Auto mode invoked the approval model and it returned `fits: false`. */
  judgeDeclined?: {
    reason: string;
    failed?: boolean;
  };
  /** True when Auto mode had no user intent available to judge. */
  autoMissingIntent?: boolean;
}

export interface ClassifiedAskReason {
  reasonCode: ApprovalReasonCode;
  /** Short text stored on `approval.why` (compatible with existing card & test expectations). */
  why: string;
  /** Optional sanitized extra note (e.g. approval model explanation) for expandable display. */
  reasonDetail?: string;
}

/**
 * Determine the stable machine-readable `reasonCode`, display `why`, and optional sanitized
 * `reasonDetail` for an approval or task proposal that the gate decided to ask the user about.
 */
export function classifyAskReason(input: ClassifyAskReasonInput): ClassifiedAskReason {
  const { op, floor, watched, approvalMode, matchedAskRule, hasConcurrentRepoTask } = input;
  const fallbackEffectWhy = t(EFFECT_WHY[op.effect]);

  if (floor) {
    const reasonCode = classifyConfirmFloorReason(op);
    return {
      reasonCode,
      why: op.why ?? reasonShortText(reasonCode),
    };
  }

  if (op.proposal !== undefined && !watched) {
    return {
      reasonCode: 'proposal_unwatched',
      why: op.why ?? reasonShortText('proposal_unwatched'),
    };
  }

  if (op.alwaysAsk === true) {
    const reasonCode: ApprovalReasonCode =
      op.reasonCode ?? (op.proposal ? 'proposal_revised' : 'ask_rule');
    return {
      reasonCode,
      why: op.why ?? reasonShortText(reasonCode),
    };
  }

  if (matchedAskRule) {
    return {
      reasonCode: 'ask_rule',
      why: t('approval.why.askRule'),
    };
  }

  if (approvalMode === 'auto') {
    if (input.autoMissingIntent) {
      return {
        reasonCode: 'auto_no_intent',
        why: op.why ?? fallbackEffectWhy,
      };
    }
    if (input.judgeDeclined) {
      const { reason, failed } = input.judgeDeclined;
      if (failed) {
        return {
          reasonCode: 'auto_judge_failed',
          why: reason,
        };
      }
      const sanitized = sanitizeReasonDetail(reason);
      if (isHighRiskSurface(op, reason)) {
        return {
          reasonCode: 'auto_high_risk',
          why: reason,
          ...(sanitized ? { reasonDetail: sanitized } : {}),
        };
      }
      if (hasConcurrentRepoTask) {
        return {
          reasonCode: 'concurrent_repo_task',
          why: reason,
          ...(sanitized ? { reasonDetail: sanitized } : {}),
        };
      }
      return {
        reasonCode: 'auto_intent_mismatch',
        why: reason,
        ...(sanitized ? { reasonDetail: sanitized } : {}),
      };
    }
  }

  // Ask mode (or fallback when Auto has no judge).
  if (op.proposal) {
    if (hasConcurrentRepoTask) {
      return {
        reasonCode: 'concurrent_repo_task',
        why: op.why ?? reasonShortText('concurrent_repo_task'),
      };
    }
    const reasonCode: ApprovalReasonCode =
      op.reasonCode ?? (approvalMode === 'ask' ? 'ask_mode' : 'no_standing_grant');
    return {
      reasonCode,
      why: op.why ?? reasonShortText(reasonCode),
    };
  }

  if (op.reasonCode) {
    return {
      reasonCode: op.reasonCode,
      why: op.why ?? reasonShortText(op.reasonCode),
    };
  }
  if (op.boundary === 'outside' && op.effect === 'read-only') {
    return {
      reasonCode: 'worker_read_outside',
      why: op.why ?? t('worker.why.readOutside'),
    };
  }
  if (op.boundary === 'outside' && op.effect === 'local-write') {
    return {
      reasonCode: 'worker_write_outside',
      why: op.why ?? reasonShortText('worker_write_outside'),
    };
  }
  if (op.shellCommand) {
    return {
      reasonCode: 'worker_shell_command',
      why: op.why ?? t('worker.why.execute'),
    };
  }
  if (approvalMode === 'ask') {
    // The code records that 每次都问 is why it asks; the text keeps saying what the step does,
    // which tells the user more on an effect card than the mode they picked.
    return {
      reasonCode: 'ask_mode',
      why: op.why ?? fallbackEffectWhy,
    };
  }
  return {
    reasonCode: 'no_standing_grant',
    why: op.why ?? fallbackEffectWhy,
  };
}

/** Combine a reason code's localized label with an optional sanitized detail for assistant read tools. */
export function formatReasonForAssistant(
  code: ApprovalReasonCode | undefined,
  detail?: string,
): string | undefined {
  const safeDetail = sanitizeReasonDetail(detail);
  if (!code) return safeDetail;
  const short = reasonShortText(code);
  if (!safeDetail || safeDetail === short || safeDetail === reasonDetailText(code)) {
    return short;
  }
  return `${short}（${safeDetail}）`;
}
