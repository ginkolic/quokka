// A working agent brings in other agents (PRODUCT 3.2). It does not run them or wait for them: it
// proposes parts that come after its own, the approval gate decides, and the task goes on as it does
// for parts the user asked for. An agent that wants the result back puts itself last.
import type { TaskAssignment } from '@quokka/protocol';
import { t } from '@quokka/strings';
import type { ApprovalGate } from '../approvals/gate.ts';
import { formatAssignments, formatLineup } from '../assistant/proposal.ts';
import type { GatewayOwnTool } from '../mcp/gateway.ts';
import { UserError } from '../shared/errors.ts';
import { validateConstraints, validateFocusPaths } from './context-fs.ts';
import {
  ASSIGNMENTS_MAX,
  ASSIGNMENT_CONSTRAINTS_MAX,
  ASSIGNMENT_FOCUS_PATHS_MAX,
  ASSIGNMENT_INSTRUCTION_MAX,
  ASSIGNMENT_TITLE_MAX,
  assignmentAt,
  type TaskRecord,
} from './store.ts';

export const HAND_OVER_TOOL = 'quokka_add_agents';

/** CLIs give up on a tool after about a minute, so a call answers before that; the card stays. */
const CALL_WAIT_MS = 40_000;

/** What an agent sent, checked; nothing in it can be trusted to have the right shape. */
function readParts(args: Record<string, unknown>, workspacePath?: string): TaskAssignment[] {
  const parts = args['agents'];
  if (!Array.isArray(parts) || parts.length === 0) throw new UserError(t('task.badInput'));
  return parts.map((raw: unknown, idx) => {
    const part = (raw ?? {}) as Record<string, unknown>;
    const word = (key: string) => {
      const value = part[key];
      return typeof value === 'string' ? value.trim() : '';
    };
    const runtime = word('agent');
    const instruction = word('instruction');
    const title = word('title').replace(/\s+/g, ' ').slice(0, ASSIGNMENT_TITLE_MAX);
    if (!runtime || !title || !instruction) throw new UserError(t('task.badInput'));
    if (instruction.length > ASSIGNMENT_INSTRUCTION_MAX)
      throw new UserError(
        t('task.assignment.instructionTooLong', { max: ASSIGNMENT_INSTRUCTION_MAX }),
      );
    if (idx === 0 && part['together'] === true)
      throw new UserError(t('task.assignment.togetherFirst'));
    const rawIsolation = part['isolation'];
    if (rawIsolation !== undefined && rawIsolation !== 'shared' && rawIsolation !== 'copy') {
      throw new UserError(t('task.badInput'));
    }
    const focusPaths = validateFocusPaths(part['focusPaths'], workspacePath);
    const constraints = validateConstraints(part['constraints']);
    return {
      title,
      instruction,
      runtime,
      ...(part['together'] === true ? { together: true } : {}),
      ...(rawIsolation === 'copy' || rawIsolation === 'shared' ? { isolation: rawIsolation } : {}),
      ...(focusPaths.length > 0 ? { focusPaths } : {}),
      ...(constraints.length > 0 ? { constraints } : {}),
    };
  });
}

export interface HandOver {
  tool: GatewayOwnTool;
  /** Wait until every card it raised is answered, so a "yes" is never lost. */
  settled(): Promise<void>;
  /** The turn did not end well: take back cards that are still open. */
  cancel(): void;
}

export function handOverTool(options: {
  gate: ApprovalGate;
  runtime: string;
  /** Agents that can run now. */
  runtimes: readonly string[];
  watched: boolean;
  signal: AbortSignal;
  task: () => TaskRecord;
  worksInPlace: (task: TaskRecord) => boolean;
  /** Throws when these parts cannot be added; the parts come back with the models they will use. */
  check: (task: TaskRecord, parts: readonly TaskAssignment[]) => TaskAssignment[];
  add: (parts: readonly TaskAssignment[], byUser: boolean) => void;
  onAsk: (what: string) => void;
  onAskEnd: () => void;
}): HandOver {
  const { gate, runtime } = options;
  const own = new AbortController();
  const signal = AbortSignal.any([options.signal, own.signal]);
  const open = new Set<Promise<string>>();

  const propose = async (args: Record<string, unknown>): Promise<string> => {
    const task = options.task();
    const parts = options.check(task, readParts(args, task.workspace));
    const at = assignmentAt(task);
    const planned = task.assignments?.slice((at?.idx ?? 0) + 1) ?? [];
    // A part that is tried again tends to ask for the same agents again.
    if (
      parts.every((part) =>
        planned.some((one) => one.runtime === part.runtime && one.title === part.title),
      )
    )
      return 'Already planned: they start after you finish your part.';
    // The lineup below shows when it comes back itself; the title is about the others.
    const names = [...new Set(parts.map((part) => part.runtime))];
    const others = names.filter((name) => name !== runtime);
    const what = t('task.handOver.what', {
      runtime,
      runtimes: (others.length > 0 ? others : names).join(t('handoff.listSeparator')),
    });
    const outcome = await gate.request(
      {
        taskId: task.id,
        runtime,
        actor: `worker:${runtime}`,
        tool: 'task.add_agents',
        effect: 'local-write',
        what,
        where: task.title,
        preview: [
          formatLineup([
            ...(task.assignments?.slice(0, at!.idx + 1) ?? [{ runtime: task.runtime }]),
            ...parts,
            ...planned,
          ]),
          '',
          ...formatAssignments(parts),
        ].join('\n'),
        reversible: !options.worksInPlace(task),
        why: t('task.handOver.why'),
        // A standing answer covers these agents on this task, never any agent on any task.
        scope: `task.add_agents:${task.id}:${formatLineup(parts)}`,
      },
      { watched: options.watched, signal, onAsk: () => options.onAsk(what) },
    );
    options.onAskEnd();
    if (!outcome.run)
      return `Not allowed (${outcome.reason}). Nobody was added. Finish your own part without them and do not ask again.`;
    try {
      options.add(parts, outcome.decidedBy === 'user');
      gate.settle(outcome.auditId, 'done');
    } catch (err) {
      gate.settle(outcome.auditId, 'failed', (err as Error).message);
      throw err;
    }
    return `Added: ${formatLineup(parts)}. They start after you finish your part. Finish it now, and put everything they need in your final reply.`;
  };

  return {
    tool: {
      descriptor: {
        name: HAND_OVER_TOOL,
        description: `Have other agents go on with this task after you. Use it only when the user asked for another agent, or left it to you to bring one in; otherwise do the work yourself. You do not get their result back: they start once you have finished your part, in the same workspace, with your full final reply. To act on their result, add yourself (${runtime}) after them. The user may be asked first. Agents that can run now: ${options.runtimes.join(', ')}. One task takes at most ${ASSIGNMENTS_MAX} parts, done ones included.`,
        inputSchema: {
          type: 'object',
          properties: {
            agents: {
              type: 'array',
              minItems: 1,
              description: 'In the order they should work.',
              items: {
                type: 'object',
                properties: {
                  agent: { type: 'string', enum: [...options.runtimes] },
                  title: {
                    type: 'string',
                    description: `What it does, in a few words in the user’s language, at most ${ASSIGNMENT_TITLE_MAX} characters.`,
                  },
                  instruction: {
                    type: 'string',
                    description: `What exactly it should do, at most ${ASSIGNMENT_INSTRUCTION_MAX} characters. Details go in your final reply.`,
                  },
                  together: {
                    type: 'boolean',
                    description:
                      'Works at the same time as the one before it, on its own copy; nothing is merged. For reviews and comparing. Never on the first.',
                  },
                  isolation: {
                    type: 'string',
                    enum: ['shared', 'copy'],
                    description:
                      'Use "copy" to run this agent in an isolated snapshot copy even when alone (recommended for read-only reviews or speculative checks); changes stay aside as a patch/folder instead of mutating the main workspace.',
                  },
                  focusPaths: {
                    type: 'array',
                    maxItems: ASSIGNMENT_FOCUS_PATHS_MAX,
                    items: { type: 'string' },
                    description:
                      'Optional workspace-relative paths this agent should focus on (must stay inside the workspace).',
                  },
                  constraints: {
                    type: 'array',
                    maxItems: ASSIGNMENT_CONSTRAINTS_MAX,
                    items: { type: 'string' },
                    description:
                      'Optional explicit constraints or non-goals for this agent (for example "do not edit production files").',
                  },
                },
                required: ['agent', 'title', 'instruction'],
                additionalProperties: false,
              },
            },
          },
          required: ['agents'],
          additionalProperties: false,
        },
      },
      call: async (args) => {
        const answer = propose(args);
        open.add(answer);
        void answer.catch(() => {}).finally(() => open.delete(answer));
        let timer: NodeJS.Timeout | undefined;
        const later = new Promise<string>((resolve) => {
          timer = setTimeout(
            () =>
              resolve(
                'The user has not answered yet. Do not wait or ask again: finish your own part. If the user agrees, they start after you.',
              ),
            CALL_WAIT_MS,
          );
        });
        try {
          return await Promise.race([answer, later]);
        } finally {
          clearTimeout(timer);
        }
      },
    },
    settled: async () => {
      await Promise.allSettled(open);
    },
    cancel: () => own.abort(),
  };
}
