// A standing grant and a preference in the user's memory can disagree (#204): the profile says
// "doesn't like npx fetching outside packages" while an `npx` grant still lets it run. The gate
// never reads memory, and this does not change that: it only finds, for each grant that runs a
// command, a sentence of the user's own profile memory that names the same program, so Settings
// can show the two side by side and the user decides whether to keep the grant.
import type { Grant, GrantMemoryNote, MemoryNode } from '@quokka/protocol';
import type { Ledger } from '../platform/ledger.ts';

/** Shells and wrappers that run another program; the program after them is the one named. */
const WRAPPERS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'env',
  'sudo',
  'call',
  'start',
  '&',
]);

/** Programs too common to point at a preference: nearly every task runs them. */
const TOO_COMMON = new Set(['cd', 'echo', 'ls', 'dir', 'cat', 'type', 'set', 'export', 'rm']);

/** At most this many characters of the memory sentence are shown. */
const NOTE_MAX = 120;

/** Tools whose grant covers a shell command. */
const SHELL_TOOL = /(?:^|\.)(?:execute|bash|powershell|shell|command|exec_sandbox)$/;

/**
 * The program a command runs, lower case without folder or extension: `npx.cmd -y x` → `npx`.
 * Undefined when there is none worth naming.
 */
export function commandProgram(command: string): string | undefined {
  // A quoted path may hold spaces (`"C:\Program Files\nodejs\npx.cmd"`); a quoted command
  // handed to a wrapper (`powershell -Command "pnpm test"`) is split into its own words.
  const tokens = (command.match(/"[^"]*"|'[^']*'|`[^`]*`|\S+/g) ?? []).flatMap((token) => {
    const inner = token.replace(/^["'`]+|["'`]+$/g, '');
    return inner !== token && /\s/.test(inner) && !/[\\/]/.test(inner.split(/\s+/)[0]!)
      ? inner.split(/\s+/)
      : [inner];
  });
  for (const token of tokens) {
    if (!token || token.startsWith('-') || /^\/[a-z]$/i.test(token)) continue;
    const name = token
      .split(/[\\/]/)
      .pop()!
      .replace(/\.(?:cmd|exe|bat|ps1|sh)$/i, '')
      .toLowerCase();
    if (WRAPPERS.has(name)) continue;
    if (!/^[a-z0-9][a-z0-9._+-]*$/.test(name) || name.length < 2 || TOO_COMMON.has(name)) {
      return undefined;
    }
    return name;
  }
  return undefined;
}

/** The first sentence of `text` that names `program` as a word. */
export function sentenceNaming(program: string, text: string): string | undefined {
  const escaped = program.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i');
  for (const raw of text.split(/[\n。；;！？!?]|(?<=\.)\s/)) {
    const sentence = raw.replace(/^[\s\-*•#>]+/, '').trim();
    if (sentence && word.test(sentence)) {
      return sentence.length > NOTE_MAX ? `${sentence.slice(0, NOTE_MAX)}…` : sentence;
    }
  }
  return undefined;
}

/** The note for one command against the user's active profile memory. */
export function memoryNoteFor(
  command: string,
  memory: readonly Pick<MemoryNode, 'uri' | 'abstract' | 'overview'>[],
): GrantMemoryNote | undefined {
  const program = commandProgram(command);
  if (!program) return undefined;
  for (const node of memory) {
    const text = sentenceNaming(program, node.abstract) ?? sentenceNaming(program, node.overview);
    if (text) return { program, text, uri: node.uri };
  }
  return undefined;
}

/** The grants, each with a note when active memory (profile first, then repo/project/topic) names the program it runs. */
export function withMemoryNotes(ledger: Ledger, grants: Grant[]): Grant[] {
  if (grants.length === 0) return grants;
  const memory = ledger.memory.list({ statuses: ['active'] });
  if (memory.length === 0) return grants;
  const commands = new Map(
    (
      ledger.db
        .prepare(
          `SELECT g.id, a.tool, a.preview FROM approval_grant g
           JOIN approval a ON a.id = g.approval_id`,
        )
        .all() as unknown as { id: number; tool: string; preview: string }[]
    ).flatMap((row) => (SHELL_TOOL.test(row.tool) ? [[row.id, row.preview] as const] : [])),
  );
  return grants.map((grant) => {
    const command = commands.get(grant.id);
    const note = command === undefined ? undefined : memoryNoteFor(command, memory);
    return note ? { ...grant, memoryNote: note } : grant;
  });
}
