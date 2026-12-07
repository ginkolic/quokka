// Classifies external MCP tools into Quokka's effect kinds (PRODUCT 5).
// Annotations from MCP servers are trusted only for plugins in the official catalog; tools from
// any other plugin start at external-write regardless of what they declare.
import type { EffectKind } from '@quokka/protocol';

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolSummary {
  name: string;
  description?: string;
  annotations?: McpToolAnnotations;
}

export interface ClassifyOptions {
  /** True only for entries from Quokka's official catalog (PRODUCT 5). */
  official: boolean;
  /**
   * Audited effect overrides from the official catalog. Keys may be exact tool names or
   * prefix/suffix globs using `*` (e.g. `slack_post_*`, `*send_message*`).
   */
  overrides?: Record<string, EffectKind>;
}

export interface ClassifiedTool {
  effect: EffectKind;
  reversible: boolean;
}

const READ_VERBS =
  /^(get|list|search|read|fetch|find|query|lookup|view|show|describe|inspect|check|count|retrieve|whoami|me|info)(?:[_-]|$)/i;
const SEND_VERBS =
  /(?:^|[_-])(send|post_message|post_reply|reply|dm|message|email|mail|notify|invite|mention)(?:[_-]|$)/i;
const PUBLIC_VERBS = /(?:^|[_-])(publish|broadcast|tweet|post_comment|post_public)(?:[_-]|$)/i;
const DELETE_VERBS =
  /(?:^|[_-])(delete|remove|destroy|drop|purge|erase|archive|trash|revoke|cancel)(?:[_-]|$)/i;
const WRITE_VERBS =
  /(?:^|[_-])(create|update|edit|set|add|write|put|patch|move|rename|assign|close|reopen|merge|link|unlink|append|insert|upload)(?:[_-]|$)/i;

function matchPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true;
  if (!pattern.includes('*')) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(name);
}

function findOverride(
  name: string,
  overrides: Record<string, EffectKind> | undefined,
): EffectKind | undefined {
  if (!overrides) return undefined;
  if (overrides[name]) return overrides[name];
  for (const [pattern, effect] of Object.entries(overrides)) {
    if (matchPattern(name, pattern)) return effect;
  }
  return undefined;
}

/** Severity rank used to ensure untrusted plugins never downgrade below external-write. */
const RANK: Record<EffectKind, number> = {
  'read-only': 0,
  'local-write': 1,
  'external-write': 2,
  public: 3,
  'sends-as-user': 4,
  irreversible: 5,
  money: 6,
};

/** Normalize camelCase/PascalCase tool names (e.g. `deleteIssue` -> `delete_issue`) for verb matching. */
function normalizeToolName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
}

function inferFromName(name: string): EffectKind | undefined {
  const normalized = normalizeToolName(name);
  if (DELETE_VERBS.test(normalized)) return 'irreversible';
  if (PUBLIC_VERBS.test(normalized)) return 'public';
  if (SEND_VERBS.test(normalized)) return 'sends-as-user';
  if (WRITE_VERBS.test(normalized)) return 'external-write';
  if (READ_VERBS.test(normalized)) return 'read-only';
  return undefined;
}

export function classifyMcpTool(tool: McpToolSummary, options: ClassifyOptions): ClassifiedTool {
  const { official, overrides } = options;

  if (official) {
    const overridden = findOverride(tool.name, overrides);
    if (overridden) {
      return {
        effect: overridden,
        reversible:
          overridden === 'read-only' ||
          overridden === 'local-write' ||
          overridden === 'external-write',
      };
    }
  }

  const fromName = inferFromName(tool.name);
  const ann = tool.annotations;

  let effect: EffectKind;
  if (!official) {
    // Untrusted catalog: never trust readOnlyHint; start at external-write and escalate on danger.
    effect = 'external-write';
    if (ann?.destructiveHint === true) effect = 'irreversible';
    if (fromName && RANK[fromName] > RANK[effect]) effect = fromName;
  } else if (ann?.destructiveHint === true) {
    effect = 'irreversible';
  } else if (fromName === 'sends-as-user' || fromName === 'public' || fromName === 'irreversible') {
    // Confirm-floor verbs always win over a loose annotation.
    effect = fromName;
  } else if (ann?.readOnlyHint === true) {
    effect = 'read-only';
  } else if (fromName) {
    effect = fromName;
  } else {
    effect = 'external-write';
  }

  const reversible =
    effect === 'read-only' ||
    effect === 'local-write' ||
    (effect === 'external-write' && ann?.destructiveHint !== true);

  return { effect, reversible };
}
