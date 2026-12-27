// Shared worker process diagnostics: bounded multi-line stderr tails, interactive startup-gate
// detection (trust/login prompts that stall headless CLIs), and typed failure classification.
import { redact } from '../shared/redact.ts';

export type WorkerFailureCategory =
  | 'auth_required'
  | 'trust_gate'
  | 'rate_limited'
  | 'model_unavailable'
  | 'session_not_found'
  | 'startup_timeout'
  | 'unknown';

export const WORKER_STDERR_TAIL_LINES = 20;
export const WORKER_STDERR_TAIL_CHARS = 1_200;
export const DEFAULT_WORKER_STARTUP_TIMEOUT_MS = 45_000;

export interface WorkerDiagnostic {
  category: WorkerFailureCategory;
  detail: string;
}

const TRUST_GATE_PATTERNS = [
  /do you trust the files in this folder/i,
  /trust this (?:directory|folder|workspace)/i,
  /press enter to continue/i,
  /accept (?:the )?(?:terms|license)/i,
  /enter to confirm/i,
];

const AUTH_REQUIRED_PATTERNS = [
  /please (?:log ?in|sign ?in)/i,
  /not logged in/i,
  /authentication (?:required|failed)/i,
  /run [`']?(?:claude|codex|pi|agy) (?:auth )?login/i,
  /(?:invalid|missing|no) api key/i,
  /unauthorized|401\b/i,
];

const SESSION_NOT_FOUND_PATTERNS = [
  /session (?:not found|does not exist|expired|invalid)/i,
  /no conversation found/i,
  /cannot resume/i,
  /corrupt session file/i,
];

const RATE_LIMIT_PATTERNS = [
  /rate[ _-]?limit/i,
  /too many requests|\b429\b/i,
  /quota exceeded|insufficient[ _-]?quota|credit balance|billing[ _-]?error/i,
];

const MODEL_UNAVAILABLE_PATTERNS = [
  /model\b.*(?:not found|unavailable|does not exist|not supported)/i,
  /unknown model|invalid model/i,
];

/** Keep up to the last `maxLines` non-empty stderr lines (redacted and capped to `maxChars`). */
export function tailStderrLines(
  raw: string,
  maxLines = WORKER_STDERR_TAIL_LINES,
  maxChars = WORKER_STDERR_TAIL_CHARS,
): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return '';
  const joined = redact(lines.slice(-maxLines).join('\n'));
  if (joined.length <= maxChars) return joined;
  return `…\n${joined.slice(-maxChars).trimStart()}`;
}

/** Detect an interactive terminal prompt (workspace trust or login) that stalls headless workers. */
export function detectStartupGate(
  text: string,
): { category: 'trust_gate' | 'auth_required'; detail: string } | undefined {
  const detail = tailStderrLines(text);
  if (!detail) return undefined;
  if (TRUST_GATE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return { category: 'trust_gate', detail };
  }
  if (AUTH_REQUIRED_PATTERNS.some((pattern) => pattern.test(detail))) {
    return { category: 'auth_required', detail };
  }
  return undefined;
}

/** Classify raw worker stderr or timeout into a typed failure category + redacted stderr tail. */
export function classifyWorkerFailure(
  text: string,
  options: { timedOut?: boolean } = {},
): WorkerDiagnostic {
  const detail = tailStderrLines(text);
  const gate = detectStartupGate(detail);
  if (gate) return gate;
  if (options.timedOut) {
    return { category: 'startup_timeout', detail };
  }
  if (detail && SESSION_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(detail))) {
    return { category: 'session_not_found', detail };
  }
  if (detail && RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(detail))) {
    return { category: 'rate_limited', detail };
  }
  if (detail && MODEL_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return { category: 'model_unavailable', detail };
  }
  return { category: 'unknown', detail };
}

/** Format a classified diagnostic for surfacing inside worker error messages. */
export function formatWorkerDiagnostic(category: WorkerFailureCategory, detail: string): string {
  const trimmed = detail.trim();
  if (category === 'unknown') return trimmed;
  return trimmed ? `[${category}] ${trimmed}` : `[${category}]`;
}
