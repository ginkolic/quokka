// Shared Memory UI presentation and manual-creation helpers for Web and Mobile.
// Never exposes internal memory paths (`user/profile`, `topics/...`) in visible copy.
import type { MemoryNode } from '@quokka/protocol';
import { t } from '@quokka/strings';

export type ManualMemoryKind = 'user' | 'repo' | 'project' | 'topic';

const REPO_SEGMENT = /^[a-zA-Z0-9._-]{1,100}$/;
const TOPIC_SLUG = /^[a-zA-Z0-9._\-\u4e00-\u9fff]{1,80}$/;

/**
 * Human-readable scope label for a memory node, or `undefined` when the section heading already
 * identifies the scope (personal preferences and ongoing topics never show internal URIs).
 */
export function memoryDisplayLabel(node: Pick<MemoryNode, 'uri'>): string | undefined {
  if (node.uri.startsWith('repos/local/')) {
    return t('settings.memory.localRepoLabel', { name: node.uri.slice('repos/local/'.length) });
  }
  if (node.uri.startsWith('repos/')) {
    return node.uri.slice('repos/'.length);
  }
  if (node.uri.startsWith('projects/')) {
    return t('settings.memory.projectLabel', { name: node.uri.slice('projects/'.length) });
  }
  return undefined;
}

export type BuildManualMemoryUriResult =
  | { ok: true; uri: string }
  | {
      ok: false;
      errorKey:
        | 'settings.memory.addTargetRequired'
        | 'settings.memory.addTargetInvalid'
        | 'settings.memory.addTargetRepoInvalid';
    };

function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start++;
  while (end > start && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(start, end);
}

/** Convert a user-friendly category + target name from Settings into a validated canonical URI. */
export function buildManualMemoryUri(
  kind: ManualMemoryKind,
  rawTarget: string,
): BuildManualMemoryUriResult {
  if (kind === 'user') return { ok: true, uri: 'user/profile' };
  const trimmed = trimSlashes(rawTarget.trim());
  if (!trimmed) return { ok: false, errorKey: 'settings.memory.addTargetRequired' };

  if (kind === 'repo') {
    const parts = trimmed.split('/');
    if (parts.length === 1) {
      const alias = parts[0]!;
      if (alias !== '.' && !alias.includes('..') && REPO_SEGMENT.test(alias)) {
        return { ok: true, uri: `repos/local/${alias}` };
      }
      return { ok: false, errorKey: 'settings.memory.addTargetRepoInvalid' };
    }
    if (parts.length === 2) {
      const [owner, repo] = parts;
      if (
        owner &&
        repo &&
        owner !== '.' &&
        repo !== '.' &&
        !owner.includes('..') &&
        !repo.includes('..') &&
        REPO_SEGMENT.test(owner) &&
        REPO_SEGMENT.test(repo)
      ) {
        return { ok: true, uri: `repos/${owner}/${repo}` };
      }
      return { ok: false, errorKey: 'settings.memory.addTargetRepoInvalid' };
    }
    return { ok: false, errorKey: 'settings.memory.addTargetRepoInvalid' };
  }

  const slug = trimmed.replace(/\s+/g, '-');
  if (slug !== '.' && !slug.includes('..') && TOPIC_SLUG.test(slug)) {
    return { ok: true, uri: `${kind === 'project' ? 'projects' : 'topics'}/${slug}` };
  }
  return { ok: false, errorKey: 'settings.memory.addTargetInvalid' };
}
