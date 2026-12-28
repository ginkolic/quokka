// What a task does next. Everything the user tells a task while it works lands here, and the
// runner asks here, and only here, what to run once the current turn ends:
//
// - An interrupting instruction comes first. It belongs to the run it interrupted, so it lives in
//   memory and goes away with that run.
// - Queued instructions follow, oldest first. They are in the ledger, so every device sees them.
//
// Nothing here starts a worker or changes a task's status.
import type { ChatAttachment } from '@quokka/protocol';
import type { TaskStore } from './store.ts';
import type { TaskAttachmentInput } from './workspace.ts';

/** One instruction waiting for its turn. */
export interface PendingInstruction {
  /** Empty for an interrupt that only asks the task to run again. */
  text: string;
  /** The files themselves, to place in the workspace when the turn starts. */
  attachments?: TaskAttachmentInput[];
  /** How those files are shown in the task's record. */
  attachmentMetas?: ChatAttachment[];
  /** It cut the previous turn short instead of waiting for it. */
  interrupting: boolean;
}

export function attachmentMetas(
  attachments?: readonly TaskAttachmentInput[],
): ChatAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  const metas = attachments.flatMap((a) => (a.meta ? [a.meta] : []));
  return metas.length > 0 ? metas : undefined;
}

function pending(
  text: string,
  interrupting: boolean,
  attachments: TaskAttachmentInput[] | undefined,
  metas = attachmentMetas(attachments),
): PendingInstruction {
  return {
    text,
    interrupting,
    ...(attachments ? { attachments } : {}),
    ...(metas ? { attachmentMetas: metas } : {}),
  };
}

/** The instructions waiting on every task. */
export class TaskSchedule {
  private readonly tasks: TaskStore;
  /** Bytes of queued attachments by queue id. The ledger keeps only how they are shown. */
  private readonly files = new Map<string, TaskAttachmentInput[]>();
  /** Fallback rehydrator loading persisted attachment bytes from AttachmentStore after restarts. */
  private readonly rehydrateAttachments?:
    ((metas: readonly ChatAttachment[]) => TaskAttachmentInput[]) | undefined;

  constructor(
    tasks: TaskStore,
    options: {
      rehydrateAttachments?: (metas: readonly ChatAttachment[]) => TaskAttachmentInput[];
    } = {},
  ) {
    this.tasks = tasks;
    this.rehydrateAttachments = options.rehydrateAttachments;
  }

  /** Add an instruction to run once the current turn ends. */
  queue(taskId: string, text: string, attachments?: TaskAttachmentInput[]): void {
    const { id } = this.tasks.enqueue(taskId, text, Date.now(), attachmentMetas(attachments));
    if (attachments) this.files.set(id, attachments);
  }

  /** Take one queued instruction out of turn; undefined when it already ran or was cancelled. */
  take(taskId: string, queueId: string): PendingInstruction | undefined {
    const item = this.tasks.takeQueued(taskId, queueId);
    return (
      item &&
      pending(item.text, false, this.claimFiles(item.id, item.attachments), item.attachments)
    );
  }

  /** Drop one queued instruction; false when it already ran or was cancelled. */
  cancel(taskId: string, queueId: string): boolean {
    if (!this.tasks.removeQueued(taskId, queueId)) return false;
    this.files.delete(queueId);
    return true;
  }

  /** The instructions for one run of a task, from its start until it settles. */
  open(taskId: string): RunInbox {
    return new RunInbox(() => {
      const item = this.tasks.dequeue(taskId);
      return (
        item &&
        pending(item.text, false, this.claimFiles(item.id, item.attachments), item.attachments)
      );
    });
  }

  private claimFiles(
    queueId: string,
    metas?: readonly ChatAttachment[],
  ): TaskAttachmentInput[] | undefined {
    const files = this.files.get(queueId);
    this.files.delete(queueId);
    if (files && files.length > 0) return files;
    if (metas && metas.length > 0 && this.rehydrateAttachments) {
      const restored = this.rehydrateAttachments(metas);
      if (restored.length > 0) return restored;
    }
    return undefined;
  }
}

/** What one run has been told and not yet acted on. */
export class RunInbox {
  private readonly interrupts: PendingInstruction[] = [];
  private readonly nextQueued: () => PendingInstruction | undefined;

  constructor(nextQueued: () => PendingInstruction | undefined) {
    this.nextQueued = nextQueued;
  }

  /** An instruction that should not wait for the current turn. */
  interrupt(text: string, attachments?: TaskAttachmentInput[]): void {
    this.interrupts.push(pending(text, true, attachments));
  }

  get interrupted(): boolean {
    return this.interrupts.length > 0;
  }

  /** The oldest interrupt, leaving the queue alone: for a turn that was cut short or failed. */
  nextInterrupt(): PendingInstruction | undefined {
    return this.interrupts.shift();
  }

  /** What runs after a turn that ended well: interrupts first, then the queue. */
  next(): PendingInstruction | undefined {
    return this.nextInterrupt() ?? this.nextQueued();
  }

  /** Hand interrupts that were not acted on to the run that takes over. */
  moveInterruptsTo(other: RunInbox): void {
    other.interrupts.push(...this.interrupts.splice(0));
  }
}
