// A candidate memory as separate facts, each with its own evidence. Counting evidence for a whole
// document let one observation confirm a different one that happened to share its URI.
import { createHash } from 'node:crypto';
import type { MemorySourceRef } from '@quokka/protocol';

export const FACT_MAX = 300;
export const FACTS_MAX = 20;

export interface CandidateFact {
  text: string;
  /** Tidying runs that found it again in new messages, tasks or approvals, the first included. */
  evidence: number;
  firstSeenAt: number;
  lastSeenAt: number;
  sourceRefs: MemorySourceRef[];
}

const normalize = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。.;；,，]+$/, '')
    .toLowerCase();

/** The same text always has the same id, so a tidying run can name the fact it saw again. */
export const factId = (text: string): string =>
  createHash('sha256').update(normalize(text)).digest('hex').slice(0, 8);

export const cleanFact = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-*•]\s+/, '')
    .slice(0, FACT_MAX);

/** One fact per line of a document. */
export const linesToFacts = (overview: string): string[] =>
  overview.split('\n').map(cleanFact).filter(Boolean);

export const renderFacts = (facts: readonly { text: string }[]): string =>
  facts.length === 1 ? facts[0]!.text : facts.map((fact) => `- ${fact.text}`).join('\n');

/** Whether a document already says a fact, word for word. */
export const saysFact = (overview: string, text: string): boolean => {
  const wanted = normalize(text);
  return overview.split('\n').some((line) => normalize(cleanFact(line)) === wanted);
};

export function parseFacts(raw: string | null): CandidateFact[] | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CandidateFact[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Seen in at least two tidying runs, far enough apart that it is not one conversation. */
export const isProven = (fact: CandidateFact, minSpanMs: number): boolean =>
  fact.evidence >= 2 && fact.lastSeenAt - fact.firstSeenAt >= minSpanMs;
