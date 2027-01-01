// The ledger: one SQLite file in the state directory. Only this module opens it; the state lock
// keeps it to one process. It holds the audit trail (every action with an effect, and who let it
// happen), what is waiting on the user, and the event log clients catch up from.
// sqlite(), the Ledger's open/migrate/atomic/afterCommit and snapshotLedger are ported from
// ginkolic/devbot@24976df src/platform/ledger.ts; the schema and the audit trail are new.
import { EventLog } from './events.ts';
import { NeedsYouStore } from '../needs-you/store.ts';
import { TaskStore } from '../tasks/store.ts';
import { ChatStore } from '../assistant/store.ts';
import { RoutineStore } from '../routines/store.ts';
import { DeviceStore } from '../devices/store.ts';
import { HistorySearch } from '../memory/history.ts';
import { MemoryStore } from '../memory/store.ts';
import { UsageStore } from '../usage/store.ts';
import { EventInboxStore } from '../proactivity/inbox.ts';
import { ProactivityStore } from '../proactivity/store.ts';
import { MountStore } from './mounts.ts';
import { ProjectStore } from './projects.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  EFFECT_KINDS,
  type ApprovalMode,
  type ApprovalReasonCode,
  type AuditAllowReason,
  type AuditDecision as ProtocolAuditDecision,
  type AuditFilter,
  type EffectKind,
  type TaskProposalOutcome,
} from '@quokka/protocol';
import { t } from '@quokka/strings';
import {
  isApprovalMode,
  isApprovalReasonCode,
  isTaskProposalOutcome,
} from '../approvals/reason.ts';
import type { AuditUndoSpec } from '../approvals/undo.ts';
import { redact } from '../shared/redact.ts';
import { UserError } from '../shared/errors.ts';

/** Only ever increases. A ledger newer than this code refuses to open. */
export const LEDGER_SCHEMA = 61;

const quoted = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

type MigrationStep = string | ((db: DatabaseSync) => void);

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, def: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

const MIGRATIONS: Record<number, MigrationStep> = {
  1: `
    -- Append-only. A row is written when an action with an effect is decided, and settled once
    -- with what came of it.
    CREATE TABLE audit (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      task_id TEXT,
      -- Who acted: the main assistant, a worker, or a product tool.
      actor TEXT NOT NULL,
      tool TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN (${quoted(EFFECT_KINDS)})),
      -- A verb and an object, in plain words.
      what TEXT NOT NULL,
      -- The target: repository, person, service, path.
      target TEXT,
      -- allowed: went ahead without asking; approved; denied; expired: nobody answered in time.
      decision TEXT NOT NULL CHECK (decision IN ('allowed', 'approved', 'denied', 'expired')),
      -- user, approval-model, grant, mode or rule.
      decided_by TEXT NOT NULL,
      outcome TEXT CHECK (outcome IN ('done', 'failed')),
      detail TEXT,
      settled_at INTEGER
    );
    CREATE INDEX audit_task ON audit (task_id, id);
    CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit
      BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
    CREATE TRIGGER audit_settle_once BEFORE UPDATE ON audit
      WHEN OLD.outcome IS NOT NULL OR NEW.outcome IS NULL
        OR NEW.id IS NOT OLD.id OR NEW.at IS NOT OLD.at OR NEW.task_id IS NOT OLD.task_id
        OR NEW.actor IS NOT OLD.actor OR NEW.tool IS NOT OLD.tool OR NEW.effect IS NOT OLD.effect
        OR NEW.what IS NOT OLD.what OR NEW.target IS NOT OLD.target
        OR NEW.decision IS NOT OLD.decision OR NEW.decided_by IS NOT OLD.decided_by
      BEGIN SELECT RAISE(ABORT, 'audit rows are settled once and never rewritten'); END;
  `,
  2: `
    -- Every change a client sees, in order. AUTOINCREMENT: a seq is never reused, even after the
    -- newest rows are gone.
    CREATE TABLE event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      type TEXT NOT NULL,
      -- The event's data as the protocol defines it, in JSON.
      data TEXT NOT NULL
    );
    -- What is waiting on the user now. A row leaves when it is handled.
    CREATE TABLE needs_you (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('approval', 'question', 'review', 'event')),
      -- Lower comes first; fixed rules until the main assistant orders the list.
      rank INTEGER NOT NULL,
      title TEXT NOT NULL,
      why TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      task_id TEXT,
      approval_id TEXT,
      source TEXT,
      suggestion TEXT,
      url TEXT
    );
    CREATE INDEX needs_you_source ON needs_you (source);
  `,
  3: `
    -- One prepared operation a worker or product tool asks to run. What it does never changes
    -- after it is written; only its state moves on, once.
    CREATE TABLE approval (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      runtime TEXT NOT NULL,
      actor TEXT NOT NULL,
      tool TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN (${quoted(EFFECT_KINDS)})),
      what TEXT NOT NULL,
      target TEXT NOT NULL,
      preview TEXT NOT NULL,
      why TEXT NOT NULL,
      reversible INTEGER NOT NULL,
      confirm_floor INTEGER NOT NULL,
      -- What a grant from this approval covers.
      scope TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'denied', 'expired', 'void')),
      answer TEXT CHECK (answer IN ('once', 'task', 'always', 'deny')),
      decided_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      decided_at INTEGER,
      audit_id INTEGER
    );
    CREATE INDEX approval_state ON approval (state, created_at);
    CREATE TRIGGER approval_prepared BEFORE UPDATE ON approval
      WHEN NOT (OLD.state = 'waiting' OR (OLD.state = 'approved' AND NEW.state = 'void'))
        OR NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.tool IS NOT OLD.tool
        OR NEW.effect IS NOT OLD.effect OR NEW.what IS NOT OLD.what
        OR NEW.target IS NOT OLD.target OR NEW.preview IS NOT OLD.preview
        OR NEW.scope IS NOT OLD.scope OR NEW.confirm_floor IS NOT OLD.confirm_floor
      BEGIN SELECT RAISE(ABORT, 'an approval binds one prepared operation and is settled once'); END;
    -- Standing permission from "for this task" (task_id set) or "always" (task_id NULL). Never
    -- written for a confirm-floor action.
    CREATE TABLE approval_grant (
      id INTEGER PRIMARY KEY,
      scope TEXT NOT NULL,
      task_id TEXT,
      approval_id TEXT NOT NULL REFERENCES approval (id),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX approval_grant_scope ON approval_grant (scope, task_id);
    -- Settings the product keeps, such as the approval mode.
    CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  4: `
    -- One concrete job a worker carries out in its own workspace.
    CREATE TABLE task (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('queued', 'running', 'waiting', 'done', 'failed', 'stopped')),
      runtime TEXT NOT NULL,
      repository TEXT NOT NULL,
      base TEXT,
      workspace TEXT,
      branch TEXT,
      -- The commit the workspace started from, to tell what the task changed.
      base_commit TEXT,
      current_step TEXT,
      summary TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX task_created ON task (created_at);
    -- The task's record: each tool call and message, in order.
    CREATE TABLE task_step (
      id INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES task (id),
      -- The worker's own id for a tool call, to update the same step.
      external_id TEXT,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('tool', 'message')),
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
      detail TEXT
    );
    CREATE INDEX task_step_task ON task_step (task_id, id);
  `,
  5: `
    -- The repository an item is about, and what the product can do about it by itself.
    ALTER TABLE needs_you ADD COLUMN repository TEXT;
    ALTER TABLE needs_you ADD COLUMN action TEXT CHECK (action IN ('fix-ci'));
  `,
  6: `
    -- The conversation with the main assistant. body is the message as the model sees it (for
    -- toolResult rows, only the model sees them); text, activity and error are what the user sees.
    CREATE TABLE chat_message (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'toolResult', 'notice')),
      body TEXT NOT NULL,
      text TEXT NOT NULL,
      activity TEXT,
      error TEXT,
      task_ids TEXT
    );
  `,
  7: `
    -- Items the user dismissed, and how new the item was then: it stays hidden until its source
    -- reports something newer.
    CREATE TABLE needs_you_dismissed (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      dismissed_at INTEGER NOT NULL
    );
  `,
  8: `
    -- Routines: reminders, scheduled checks and the daily brief. schedule is JSON (see
    -- routines/schedule.ts); times are milliseconds since the epoch.
    CREATE TABLE routine (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('brief', 'reminder', 'check')),
      schedule TEXT NOT NULL,
      text TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      confirmed INTEGER NOT NULL,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT CHECK (last_status IN ('done', 'failed')),
      last_result TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    -- A message a routine said in the conversation names it.
    ALTER TABLE chat_message ADD COLUMN routine_id TEXT;
    ALTER TABLE chat_message ADD COLUMN routine_title TEXT;
  `,
  9: `
    -- Devices paired with this daemon. Only a hash of each one's credential is kept; deleting the
    -- row is revoking it.
    CREATE TABLE device (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('browser', 'app')),
      credential_hash TEXT NOT NULL UNIQUE,
      paired_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      last_via TEXT
    );
    -- Pairings: at most one is open or waiting. The secret from the link and the device's claim
    -- are kept as hashes.
    CREATE TABLE pairing (
      id TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('open', 'waiting', 'allowed', 'denied', 'used', 'closed')),
      claim_hash TEXT,
      device_name TEXT,
      device_kind TEXT CHECK (device_kind IN ('browser', 'app')),
      tries INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      device_id TEXT
    );
  `,
  10: `
    -- The user's own request for a task, kept apart from external logs so Auto approvals never
    -- treat untrusted data as the user's intent.
    ALTER TABLE task ADD COLUMN intent TEXT;
  `,
  11: `
    -- A confirm-floor card whose content the user may change before confirming (edit_max: the
    -- longest it may be), and the content as the user changed it; the preview is never rewritten.
    ALTER TABLE approval ADD COLUMN edit_max INTEGER;
    ALTER TABLE approval ADD COLUMN edited_content TEXT;
    -- The card or Needs you item a user message asks about.
    ALTER TABLE chat_message ADD COLUMN about_kind TEXT CHECK (about_kind IN ('approval', 'item'));
    ALTER TABLE chat_message ADD COLUMN about_id TEXT;
    ALTER TABLE chat_message ADD COLUMN about_title TEXT;
  `,
  12: `
    -- Multi-turn tasks: display repository name, turn timing, preserved session context, delivery
    -- state, workspace state, origin, per-turn records, queued follow-up instructions, and pi
    -- message history. Also allow chat_message.about_kind = 'task'.
    ALTER TABLE task ADD COLUMN repo_name TEXT;
    ALTER TABLE task ADD COLUMN started_at INTEGER;
    ALTER TABLE task ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE task ADD COLUMN session_id TEXT;
    ALTER TABLE task ADD COLUMN session_kept INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE task ADD COLUMN push_state TEXT CHECK (push_state IN ('none', 'pending', 'pushed', 'unpushed'));
    ALTER TABLE task ADD COLUMN unpushed_commits INTEGER;
    ALTER TABLE task ADD COLUMN pr_url TEXT;
    ALTER TABLE task ADD COLUMN workspace_state TEXT CHECK (workspace_state IN ('active', 'kept-unpushed', 'kept-dirty', 'cleaned'));
    ALTER TABLE task ADD COLUMN origin TEXT;

    ALTER TABLE task_step ADD COLUMN turn INTEGER;

    CREATE TABLE task_turn (
      task_id TEXT NOT NULL REFERENCES task (id),
      num INTEGER NOT NULL,
      at INTEGER NOT NULL,
      finished_at INTEGER,
      prompt TEXT NOT NULL,
      reply TEXT,
      interrupted_prev INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, num)
    );

    CREATE TABLE task_queue (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES task (id),
      at INTEGER NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX task_queue_task ON task_queue (task_id, at, id);

    CREATE TABLE task_message (
      id INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES task (id),
      body TEXT NOT NULL
    );
    CREATE INDEX task_message_task ON task_message (task_id, id);

    CREATE TABLE chat_message_v12 (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'toolResult', 'notice')),
      body TEXT NOT NULL,
      text TEXT NOT NULL,
      activity TEXT,
      error TEXT,
      task_ids TEXT,
      routine_id TEXT,
      routine_title TEXT,
      about_kind TEXT CHECK (about_kind IN ('approval', 'item', 'task')),
      about_id TEXT,
      about_title TEXT
    );
    INSERT INTO chat_message_v12
      (id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
       about_kind, about_id, about_title)
    SELECT id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
       about_kind, about_id, about_title
    FROM chat_message;
    DROP TABLE chat_message;
    ALTER TABLE chat_message_v12 RENAME TO chat_message;
  `,
  13: `
    -- Image attachments for conversation messages. Raw bytes live under <stateDir>/attachments/;
    -- rows start with message_id NULL on upload and bind to a message when sent.
    CREATE TABLE chat_attachment (
      id TEXT PRIMARY KEY,
      message_id INTEGER REFERENCES chat_message (id),
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX chat_attachment_message ON chat_attachment (message_id);
    CREATE INDEX chat_attachment_orphan ON chat_attachment (created_at) WHERE message_id IS NULL;
  `,
  14: `
    -- Allow desktop app clients as paired devices alongside browser and phone app.
    CREATE TABLE device_v14 (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('browser', 'app', 'desktop')),
      credential_hash TEXT NOT NULL UNIQUE,
      paired_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      last_via TEXT
    );
    INSERT INTO device_v14 (id, name, kind, credential_hash, paired_at, last_seen_at, last_via)
    SELECT id, name, kind, credential_hash, paired_at, last_seen_at, last_via FROM device;
    DROP TABLE device;
    ALTER TABLE device_v14 RENAME TO device;

    CREATE TABLE pairing_v14 (
      id TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('open', 'waiting', 'allowed', 'denied', 'used', 'closed')),
      claim_hash TEXT,
      device_name TEXT,
      device_kind TEXT CHECK (device_kind IN ('browser', 'app', 'desktop')),
      tries INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      device_id TEXT
    );
    INSERT INTO pairing_v14
      (id, secret_hash, status, claim_hash, device_name, device_kind, tries, created_at, expires_at, device_id)
    SELECT id, secret_hash, status, claim_hash, device_name, device_kind, tries, created_at, expires_at, device_id
    FROM pairing;
    DROP TABLE pairing;
    ALTER TABLE pairing_v14 RENAME TO pairing;
  `,
  15: `
    -- Main assistant context governance: isolate routine check turns from main conversation context,
    -- prepare chunked epoch summaries, and add a local SQLite FTS5 index over chat and tasks.
    ALTER TABLE chat_message ADD COLUMN context_scope TEXT NOT NULL DEFAULT 'main'
      CHECK (context_scope IN ('main', 'routine'));
    CREATE INDEX chat_message_scope ON chat_message (context_scope, id);

    CREATE TABLE chat_epoch (
      id INTEGER PRIMARY KEY,
      from_message_id INTEGER NOT NULL,
      to_message_id INTEGER NOT NULL,
      depth INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      token_estimate INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX chat_epoch_range ON chat_epoch (depth, to_message_id);

    CREATE VIRTUAL TABLE history_fts USING fts5(
      source_kind UNINDEXED,
      source_id UNINDEXED,
      ref_id UNINDEXED,
      title,
      content,
      created_at UNINDEXED,
      tokenize = 'trigram'
    );

    INSERT INTO history_fts (source_kind, source_id, ref_id, title, content, created_at)
    SELECT
      'chat',
      CAST(id AS TEXT),
      COALESCE(routine_id, ''),
      COALESCE(routine_title, about_title, role),
      text,
      at
    FROM chat_message
    WHERE role != 'toolResult' AND TRIM(text) != '';

    INSERT INTO history_fts (source_kind, source_id, ref_id, title, content, created_at)
    SELECT
      'task',
      id,
      COALESCE(repo_name, ''),
      title,
      TRIM(
        COALESCE(repo_name, '') || ' ' ||
        goal || ' ' ||
        COALESCE(summary, '') || ' ' ||
        COALESCE(error, '') || ' ' ||
        COALESCE(pr_url, '')
      ),
      updated_at
    FROM task;

    INSERT INTO history_fts (source_kind, source_id, ref_id, title, content, created_at)
    SELECT
      'turn',
      task_id || ':' || CAST(num AS TEXT),
      task_id,
      COALESCE((SELECT title FROM task WHERE task.id = task_turn.task_id), ''),
      TRIM(prompt || ' ' || COALESCE(reply, '')),
      COALESCE(finished_at, at)
    FROM task_turn;
  `,
  16: `
    -- Path-scoped L0/L1/L2 long-term memory with bi-temporal history and Dreaming run logs.
    CREATE TABLE memory_node (
      id TEXT PRIMARY KEY,
      uri TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('user', 'repo', 'topic')),
      abstract TEXT NOT NULL,
      overview TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('candidate', 'active', 'superseded', 'archived')),
      origin TEXT NOT NULL CHECK (origin IN ('explicit', 'dream', 'task', 'approval')),
      evidence_count INTEGER NOT NULL DEFAULT 1,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      valid_from INTEGER NOT NULL,
      superseded_at INTEGER,
      superseded_by TEXT REFERENCES memory_node (id),
      source_refs TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX memory_node_uri_status ON memory_node (uri, status);
    CREATE INDEX memory_node_scope_status ON memory_node (scope, status, last_seen_at DESC);

    CREATE TABLE dream_run (
      id TEXT PRIMARY KEY,
      trigger TEXT NOT NULL CHECK (trigger IN ('auto', 'manual')),
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running', 'done', 'skipped', 'failed')),
      cursor_chat_id INTEGER NOT NULL,
      cursor_task_at INTEGER NOT NULL,
      cursor_approval_at INTEGER NOT NULL,
      changes TEXT,
      summary TEXT,
      error TEXT
    );
    CREATE INDEX dream_run_started ON dream_run (started_at DESC);
  `,
  17: `
    -- Optional per-task worker model and thinking/reasoning level (chosen or reported by runtime).
    ALTER TABLE task ADD COLUMN model TEXT;
    ALTER TABLE task ADD COLUMN thinking TEXT;
  `,
  18: `
    -- Distinguish routine check triggers from brief/reminder notices in conversation history.
    ALTER TABLE chat_message ADD COLUMN routine_kind TEXT
      CHECK (routine_kind IN ('brief', 'reminder', 'check'));
    UPDATE chat_message
    SET routine_kind = COALESCE(
      (SELECT kind FROM routine WHERE routine.id = chat_message.routine_id),
      CASE WHEN context_scope = 'routine' THEN 'check' ELSE NULL END
    )
    WHERE routine_id IS NOT NULL;
  `,
  19: `
    -- Allow routines to record an offline-skipped run ('missed') alongside 'done' and 'failed'.
    CREATE TABLE routine_v19 (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('brief', 'reminder', 'check')),
      schedule TEXT NOT NULL,
      text TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      confirmed INTEGER NOT NULL,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT CHECK (last_status IN ('done', 'failed', 'missed')),
      last_result TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO routine_v19
      (id, title, kind, schedule, text, enabled, confirmed, next_run_at, last_run_at, last_status,
       last_result, created_at, updated_at)
    SELECT id, title, kind, schedule, text, enabled, confirmed, next_run_at, last_run_at,
           last_status, last_result, created_at, updated_at
    FROM routine;
    DROP TABLE routine;
    ALTER TABLE routine_v19 RENAME TO routine;
  `,
  20: `
    -- Allow chat_message.about_kind = 'message' for replying to an earlier conversation message.
    CREATE TABLE chat_message_v20 (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'toolResult', 'notice')),
      body TEXT NOT NULL,
      text TEXT NOT NULL,
      activity TEXT,
      error TEXT,
      task_ids TEXT,
      routine_id TEXT,
      routine_title TEXT,
      routine_kind TEXT CHECK (routine_kind IN ('brief', 'reminder', 'check')),
      about_kind TEXT CHECK (about_kind IN ('approval', 'item', 'task', 'message')),
      about_id TEXT,
      about_title TEXT,
      context_scope TEXT NOT NULL DEFAULT 'main' CHECK (context_scope IN ('main', 'routine'))
    );
    INSERT INTO chat_message_v20
      (id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
       routine_kind, about_kind, about_id, about_title, context_scope)
    SELECT id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
           routine_kind, about_kind, about_id, about_title, context_scope
    FROM chat_message;
    DROP TABLE chat_message;
    ALTER TABLE chat_message_v20 RENAME TO chat_message;
    CREATE INDEX chat_message_scope ON chat_message (context_scope, id);
  `,
  21: `
    -- Structured task proposals ("开任务 · 你点开始才动手") and the 'revise' approval answer.
    CREATE TABLE approval_v21 (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      runtime TEXT NOT NULL,
      actor TEXT NOT NULL,
      tool TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN (${quoted(EFFECT_KINDS)})),
      what TEXT NOT NULL,
      target TEXT NOT NULL,
      preview TEXT NOT NULL,
      why TEXT NOT NULL,
      reversible INTEGER NOT NULL,
      confirm_floor INTEGER NOT NULL,
      scope TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'denied', 'expired', 'void')),
      answer TEXT CHECK (answer IN ('once', 'task', 'always', 'deny', 'revise')),
      decided_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      decided_at INTEGER,
      audit_id INTEGER,
      edit_max INTEGER,
      edited_content TEXT
    );
    INSERT INTO approval_v21
      (id, task_id, runtime, actor, tool, effect, what, target, preview, why, reversible,
       confirm_floor, scope, state, answer, decided_by, created_at, expires_at, decided_at,
       audit_id, edit_max, edited_content)
    SELECT id, task_id, runtime, actor, tool, effect, what, target, preview, why, reversible,
           confirm_floor, scope, state, answer, decided_by, created_at, expires_at, decided_at,
           audit_id, edit_max, edited_content
    FROM approval;
    DROP TABLE approval;
    ALTER TABLE approval_v21 RENAME TO approval;
    CREATE INDEX approval_state ON approval (state, created_at);
    CREATE TRIGGER approval_prepared BEFORE UPDATE ON approval
      WHEN NOT (OLD.state = 'waiting' OR (OLD.state = 'approved' AND NEW.state = 'void'))
        OR NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.tool IS NOT OLD.tool
        OR NEW.effect IS NOT OLD.effect OR NEW.what IS NOT OLD.what
        OR NEW.target IS NOT OLD.target OR NEW.preview IS NOT OLD.preview
        OR NEW.scope IS NOT OLD.scope OR NEW.confirm_floor IS NOT OLD.confirm_floor
      BEGIN SELECT RAISE(ABORT, 'an approval binds one prepared operation and is settled once'); END;

    CREATE TABLE IF NOT EXISTS task_proposal (
      approval_id TEXT PRIMARY KEY REFERENCES approval (id),
      message_id INTEGER REFERENCES chat_message (id),
      title TEXT NOT NULL,
      runtime TEXT NOT NULL,
      model TEXT,
      thinking TEXT,
      repository TEXT,
      branch TEXT,
      where_label TEXT NOT NULL,
      summary TEXT NOT NULL,
      goal TEXT NOT NULL,
      will_ask TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'started', 'revised', 'skipped', 'expired', 'void')),
      task_id TEXT,
      feedback TEXT,
      settled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS task_proposal_message ON task_proposal (message_id);
  `,
  22: `
    -- Audit metadata, undo history, and "ask me next time" rules (#109).
    CREATE TABLE IF NOT EXISTS audit_meta (
      audit_id INTEGER PRIMARY KEY REFERENCES audit (id),
      scope TEXT,
      reason TEXT CHECK (reason IN ('workspace', 'approval-model', 'grant', 'mode')),
      reversible INTEGER NOT NULL DEFAULT 0,
      confirm_floor INTEGER NOT NULL DEFAULT 0,
      grant_id INTEGER,
      undo_spec TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_undo (
      id INTEGER PRIMARY KEY,
      audit_id INTEGER NOT NULL REFERENCES audit (id),
      undo_audit_id INTEGER REFERENCES audit (id),
      status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
      detail TEXT,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_undo_audit ON audit_undo (audit_id, id DESC);

    CREATE TABLE IF NOT EXISTS approval_ask_rule (
      id INTEGER PRIMARY KEY,
      tool TEXT NOT NULL,
      scope TEXT,
      what TEXT NOT NULL,
      target TEXT,
      audit_id INTEGER REFERENCES audit (id),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS approval_ask_rule_tool ON approval_ask_rule (tool, scope);
  `,
  23: `
    -- Routine run history: persist every run with summary, full Markdown, error, and read state (#110).
    CREATE TABLE IF NOT EXISTS routine_run (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      routine_id TEXT NOT NULL REFERENCES routine (id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'missed')),
      summary TEXT NOT NULL,
      content TEXT NOT NULL,
      error TEXT,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS routine_run_order ON routine_run (routine_id, started_at DESC, seq DESC);

    -- Backfill existing routines that already ran before v23 so old data reads cleanly.
    INSERT OR IGNORE INTO routine_run
      (id, routine_id, started_at, finished_at, status, summary, content, error, read_at)
    SELECT
      'legacy-' || id,
      id,
      last_run_at,
      last_run_at,
      last_status,
      COALESCE(last_result, ''),
      COALESCE(last_result, ''),
      CASE WHEN last_status = 'failed' THEN COALESCE(last_result, '') ELSE NULL END,
      last_run_at
    FROM routine
    WHERE last_run_at IS NOT NULL AND last_status IS NOT NULL;
  `,
  24: `
    -- Dedicated table for task research state (plan, findings, caveat, sources), moved out of setting (#133).
    CREATE TABLE IF NOT EXISTS task_research (
      task_id TEXT PRIMARY KEY REFERENCES task (id) ON DELETE CASCADE,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- Move existing task.research.<taskId> settings for tasks that still exist; drop orphans.
    INSERT OR IGNORE INTO task_research (task_id, data, updated_at)
    SELECT
      task.id,
      setting.value,
      COALESCE(
        CASE
          WHEN json_valid(setting.value)
            AND json_type(setting.value, '$.research.updatedAt') = 'text'
            AND json_extract(setting.value, '$.research.updatedAt') != ''
          THEN json_extract(setting.value, '$.research.updatedAt')
        END,
        CASE
          WHEN json_valid(setting.value)
            AND json_type(setting.value, '$.updatedAt') = 'text'
            AND json_extract(setting.value, '$.updatedAt') != ''
          THEN json_extract(setting.value, '$.updatedAt')
        END,
        strftime('%Y-%m-%dT%H:%M:%fZ', task.updated_at / 1000.0, 'unixepoch')
      )
    FROM setting
    JOIN task ON task.id = substr(setting.key, 15)
    WHERE setting.key LIKE 'task.research.%'
      AND substr(setting.key, 1, 14) = 'task.research.';

    DELETE FROM setting
    WHERE key LIKE 'task.research.%'
      AND substr(key, 1, 14) = 'task.research.';
  `,
  25: `
    -- Optional external comment or message being replied to (JSON: { author?, text, url? }),
    -- displayed as plain text on approval cards and decision screens (#124).
    ALTER TABLE approval ADD COLUMN reply_to TEXT;
    DROP TRIGGER IF EXISTS approval_prepared;
    CREATE TRIGGER approval_prepared BEFORE UPDATE ON approval
      WHEN NOT (OLD.state = 'waiting' OR (OLD.state = 'approved' AND NEW.state = 'void'))
        OR NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.tool IS NOT OLD.tool
        OR NEW.effect IS NOT OLD.effect OR NEW.what IS NOT OLD.what
        OR NEW.target IS NOT OLD.target OR NEW.preview IS NOT OLD.preview
        OR NEW.scope IS NOT OLD.scope OR NEW.confirm_floor IS NOT OLD.confirm_floor
        OR NEW.reply_to IS NOT OLD.reply_to
      BEGIN SELECT RAISE(ABORT, 'an approval binds one prepared operation and is settled once'); END;
  `,
  26: `
    -- Immutable task mandate (readonly-compute vs workspace-write) and inline fast-path flag.
    ALTER TABLE task ADD COLUMN mandate TEXT NOT NULL DEFAULT 'workspace-write'
      CHECK (mandate IN ('readonly-compute', 'workspace-write'));
    ALTER TABLE task ADD COLUMN inline INTEGER NOT NULL DEFAULT 0;
  `,
  27: `
    -- General file attachments (text, code, CSV, JSON, PDF) alongside images on chat_attachment.
    ALTER TABLE chat_attachment ADD COLUMN kind TEXT NOT NULL DEFAULT 'image'
      CHECK (kind IN ('image', 'file'));
    ALTER TABLE chat_attachment ADD COLUMN filename TEXT;
  `,
  28: `
    -- Named local workspace mounts and optional read-only triage summaries on Needs you items.
    CREATE TABLE local_mount (
      alias TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('read-only', 'read-write', 'git-worktree')),
      created_at INTEGER NOT NULL
    );
    ALTER TABLE needs_you ADD COLUMN triage TEXT;
  `,
  29: `
    -- Track per-turn fresh-session notice and task-level session-resume failure state.
    ALTER TABLE task ADD COLUMN session_resume_failed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE task_turn ADD COLUMN session_fresh INTEGER NOT NULL DEFAULT 0;
  `,
  30: `
    -- Persist compact context disclosure chips ("带入") on task handoff proposals.
    ALTER TABLE task_proposal ADD COLUMN context_items TEXT;
  `,
  31: `
    -- Mark model-context-only notices (e.g. task proposal started/skipped records already shown on
    -- the proposal card) so they inform the assistant without duplicating visible chat messages.
    ALTER TABLE chat_message ADD COLUMN internal INTEGER NOT NULL DEFAULT 0;
  `,
  32: `
    -- Structured concise result summary for compact Today / Chat task cards (#176).
    ALTER TABLE task ADD COLUMN result_summary TEXT;
  `,
  33: `
    -- Local token usage ledger (append-only, never pruned by housekeeping).
    -- Records both reported token counts (reported = 1) and unreported worker runs (reported = 0).
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN (
        'assistant',
        'task',
        'routine-check',
        'approval-judge',
        'epoch-summary',
        'dreaming',
        'warm-precompute',
        'triage'
      )),
      runtime TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      task_id TEXT,
      turn_num INTEGER,
      routine_id TEXT,
      reported INTEGER NOT NULL DEFAULT 1 CHECK (reported IN (0, 1)),
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS token_usage_at ON token_usage (at);
    CREATE INDEX IF NOT EXISTS token_usage_source_at ON token_usage (source, at);
    CREATE INDEX IF NOT EXISTS token_usage_task ON token_usage (task_id, turn_num);
  `,
  34: (db: DatabaseSync) => {
    // Machine-readable approval reason codes, approval mode snapshots, and task proposal audit
    // lifecycle (proposed, auto_started, approved, revised, skipped, expired, void) (#183).
    db.exec(`
      CREATE TABLE audit_v34 (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        task_id TEXT,
        actor TEXT NOT NULL,
        tool TEXT NOT NULL,
        effect TEXT NOT NULL CHECK (effect IN (${quoted(EFFECT_KINDS)})),
        what TEXT NOT NULL,
        target TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('proposed', 'allowed', 'approved', 'denied', 'revised', 'expired')),
        decided_by TEXT NOT NULL,
        outcome TEXT CHECK (outcome IN ('done', 'failed')),
        detail TEXT,
        settled_at INTEGER
      );
      INSERT INTO audit_v34
        (id, at, task_id, actor, tool, effect, what, target, decision, decided_by, outcome, detail, settled_at)
      SELECT id, at, task_id, actor, tool, effect, what, target, decision, decided_by, outcome, detail, settled_at
      FROM audit;
      DROP TABLE audit;
      ALTER TABLE audit_v34 RENAME TO audit;
      CREATE INDEX audit_task ON audit (task_id, id);
      CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit
        BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
      CREATE TRIGGER audit_settle_once BEFORE UPDATE ON audit
        WHEN OLD.outcome IS NOT NULL OR NEW.outcome IS NULL
          OR NEW.id IS NOT OLD.id OR NEW.at IS NOT OLD.at OR NEW.task_id IS NOT OLD.task_id
          OR NEW.actor IS NOT OLD.actor OR NEW.tool IS NOT OLD.tool OR NEW.effect IS NOT OLD.effect
          OR NEW.what IS NOT OLD.what OR NEW.target IS NOT OLD.target
          OR NEW.decision IS NOT OLD.decision OR NEW.decided_by IS NOT OLD.decided_by
        BEGIN SELECT RAISE(ABORT, 'audit rows are settled once and never rewritten'); END;
    `);

    addColumnIfMissing(db, 'audit_meta', 'reason_code', 'TEXT');
    addColumnIfMissing(db, 'audit_meta', 'approval_mode', 'TEXT');
    addColumnIfMissing(db, 'audit_meta', 'approval_id', 'TEXT');
    addColumnIfMissing(db, 'audit_meta', 'proposal_created_at', 'INTEGER');
    addColumnIfMissing(db, 'audit_meta', 'proposal_outcome', 'TEXT');
    addColumnIfMissing(db, 'audit_meta', 'subject_task_id', 'TEXT');
    db.exec(`
      CREATE INDEX IF NOT EXISTS audit_meta_subject_task ON audit_meta (subject_task_id, audit_id);
      CREATE INDEX IF NOT EXISTS audit_meta_approval ON audit_meta (approval_id);
    `);

    addColumnIfMissing(db, 'approval', 'reason_code', 'TEXT');
    addColumnIfMissing(db, 'approval', 'approval_mode', 'TEXT');
    db.exec(`
      DROP TRIGGER IF EXISTS approval_prepared;
      CREATE TRIGGER approval_prepared BEFORE UPDATE ON approval
        WHEN NOT (OLD.state = 'waiting' OR (OLD.state = 'approved' AND NEW.state = 'void'))
          OR NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.tool IS NOT OLD.tool
          OR NEW.effect IS NOT OLD.effect OR NEW.what IS NOT OLD.what
          OR NEW.target IS NOT OLD.target OR NEW.preview IS NOT OLD.preview
          OR NEW.scope IS NOT OLD.scope OR NEW.confirm_floor IS NOT OLD.confirm_floor
          OR NEW.reply_to IS NOT OLD.reply_to
          OR NEW.reason_code IS NOT OLD.reason_code
          OR NEW.approval_mode IS NOT OLD.approval_mode
        BEGIN SELECT RAISE(ABORT, 'an approval binds one prepared operation and is settled once'); END;
    `);

    addColumnIfMissing(db, 'task_proposal', 'reason_code', 'TEXT');
    addColumnIfMissing(db, 'task_proposal', 'reason', 'TEXT');
    addColumnIfMissing(db, 'task_proposal', 'approval_mode', 'TEXT');
  },
  35: (db: DatabaseSync) => {
    // Steps and audit entries that reached outside the task's workspace, which a runtime's own
    // sandbox may allow without asking Quokka (#205).
    addColumnIfMissing(db, 'task_step', 'outside_workspace', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'audit_meta', 'outside_workspace', 'INTEGER NOT NULL DEFAULT 0');
  },
  36: (db: DatabaseSync) => {
    // Track per-turn stop state (#192) and system-initiated resume turns (#216).
    addColumnIfMissing(db, 'task_turn', 'stopped', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'task_turn', 'resumed', 'INTEGER NOT NULL DEFAULT 0');
  },
  37: (db: DatabaseSync) => {
    // Native external-worker approval requests are surfaced as once-only cards (`once` / `deny`)
    // without being marked as Quokka confirm-floor actions.
    addColumnIfMissing(db, 'approval', 'once_only', 'INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      DROP TRIGGER IF EXISTS approval_prepared;
      CREATE TRIGGER approval_prepared BEFORE UPDATE ON approval
        WHEN NOT (OLD.state = 'waiting' OR (OLD.state = 'approved' AND NEW.state = 'void'))
          OR NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.tool IS NOT OLD.tool
          OR NEW.effect IS NOT OLD.effect OR NEW.what IS NOT OLD.what
          OR NEW.target IS NOT OLD.target OR NEW.preview IS NOT OLD.preview
          OR NEW.scope IS NOT OLD.scope OR NEW.confirm_floor IS NOT OLD.confirm_floor
          OR NEW.reply_to IS NOT OLD.reply_to
          OR NEW.reason_code IS NOT OLD.reason_code
          OR NEW.approval_mode IS NOT OLD.approval_mode
          OR NEW.once_only IS NOT OLD.once_only
        BEGIN SELECT RAISE(ABORT, 'an approval binds one prepared operation and is settled once'); END;
    `);
  },
  38: (db: DatabaseSync) => {
    // Allow `readonly-inspect` on `task.mandate` (detached repo inspection / deep external-CLI
    // research) and persist optional `mandate` on `task_proposal` (#249).
    db.exec(`
      CREATE TABLE task_v38 (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('queued', 'running', 'waiting', 'done', 'failed', 'stopped')),
        runtime TEXT NOT NULL,
        repository TEXT NOT NULL,
        base TEXT,
        workspace TEXT,
        branch TEXT,
        base_commit TEXT,
        current_step TEXT,
        summary TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        intent TEXT,
        repo_name TEXT,
        started_at INTEGER,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        session_kept INTEGER NOT NULL DEFAULT 0,
        push_state TEXT CHECK (push_state IN ('none', 'pending', 'pushed', 'unpushed')),
        unpushed_commits INTEGER,
        pr_url TEXT,
        workspace_state TEXT CHECK (workspace_state IN ('active', 'kept-unpushed', 'kept-dirty', 'cleaned')),
        origin TEXT,
        model TEXT,
        thinking TEXT,
        mandate TEXT NOT NULL DEFAULT 'workspace-write'
          CHECK (mandate IN ('readonly-compute', 'readonly-inspect', 'workspace-write')),
        inline INTEGER NOT NULL DEFAULT 0,
        session_resume_failed INTEGER NOT NULL DEFAULT 0,
        result_summary TEXT
      );
      INSERT INTO task_v38 (
        id, title, goal, status, runtime, repository, base, workspace, branch, base_commit,
        current_step, summary, error, created_at, updated_at, intent, repo_name, started_at,
        duration_ms, session_id, session_kept, push_state, unpushed_commits, pr_url,
        workspace_state, origin, model, thinking, mandate, inline, session_resume_failed,
        result_summary
      )
      SELECT
        id, title, goal, status, runtime, repository, base, workspace, branch, base_commit,
        current_step, summary, error, created_at, updated_at, intent, repo_name, started_at,
        duration_ms, session_id, session_kept, push_state, unpushed_commits, pr_url,
        workspace_state, origin, model, thinking, mandate, inline, session_resume_failed,
        result_summary
      FROM task;
      DROP TABLE task;
      ALTER TABLE task_v38 RENAME TO task;
      CREATE INDEX task_created ON task (created_at);
    `);
    addColumnIfMissing(db, 'task_proposal', 'mandate', 'TEXT');
  },
  39: (db: DatabaseSync) => {
    // Persist universal post-turn closure stage and dynamic next actions on `task`.
    addColumnIfMissing(db, 'task', 'closure', 'TEXT');
  },
  40: `
    -- What a push depends on besides its commits (effective git config, push URL, hooks), recorded
    -- when a repository task's workspace is made and checked before pushing. One row per task and
    -- repository; the empty repository key is the task's only repository.
    CREATE TABLE IF NOT EXISTS task_push_pin (
      task_id TEXT NOT NULL REFERENCES task (id),
      repo TEXT NOT NULL DEFAULT '',
      fingerprint TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, repo)
    );
  `,
  41: (db: DatabaseSync) => {
    db.exec(`
      -- A task on several repositories: one row per repository, each worked on in its own folder
      -- under the task's folder. Tasks on one repository keep using the task row alone (#251).
      CREATE TABLE IF NOT EXISTS task_repo (
        task_id TEXT NOT NULL REFERENCES task (id),
        idx INTEGER NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        repository TEXT NOT NULL DEFAULT '',
        dir TEXT NOT NULL,
        access TEXT NOT NULL,
        base TEXT,
        branch TEXT,
        base_commit TEXT,
        push_state TEXT,
        unpushed_commits INTEGER,
        pushed_commit TEXT,
        PRIMARY KEY (task_id, idx)
      );
      -- A named set of repositories the user configured in Settings (#251).
      CREATE TABLE IF NOT EXISTS project (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_repo (
        project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        source TEXT NOT NULL,
        ref TEXT NOT NULL,
        readonly INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (project_id, idx)
      );
    `);
    addColumnIfMissing(db, 'task', 'project', 'TEXT');
    addColumnIfMissing(db, 'task_proposal', 'project', 'TEXT');
    addColumnIfMissing(db, 'task_proposal', 'repositories', 'TEXT');
  },
  42: (db) => {
    db.exec(`
      -- O(log N) lookup table mapping (source_kind, source_id) -> history_fts.rowid so FTS5 updates
      -- never perform full linear scans over UNINDEXED columns.
      CREATE TABLE IF NOT EXISTS history_fts_doc (
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        fts_rowid INTEGER NOT NULL,
        PRIMARY KEY (source_kind, source_id)
      );
      DELETE FROM history_fts_doc;
      INSERT OR REPLACE INTO history_fts_doc (source_kind, source_id, fts_rowid)
        SELECT source_kind, source_id, rowid FROM history_fts;

      CREATE INDEX IF NOT EXISTS task_status_updated ON task (status, updated_at);
      CREATE INDEX IF NOT EXISTS task_step_external
        ON task_step (task_id, external_id)
        WHERE external_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS audit_at ON audit (at, id);
      CREATE INDEX IF NOT EXISTS audit_decision_at ON audit (decision, at, id);
      CREATE INDEX IF NOT EXISTS chat_message_task_ids
        ON chat_message (task_ids)
        WHERE task_ids IS NOT NULL;
      CREATE INDEX IF NOT EXISTS needs_you_dismissed_source ON needs_you_dismissed (source);
    `);
  },
  43: (db: DatabaseSync) => {
    // Single-session task timeline: allow `thought` and `text` interleaved items on `task_step`
    // alongside `tool` and `message`, and add semantic `category` for grouping read/search steps.
    db.exec(`
      CREATE TABLE task_step_v43 (
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES task (id),
        external_id TEXT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('tool', 'message', 'thought', 'text')),
        category TEXT CHECK (category IS NULL OR category IN ('read', 'search', 'edit', 'command', 'web', 'mcp')),
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
        detail TEXT,
        turn INTEGER,
        outside_workspace INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO task_step_v43
        (id, task_id, external_id, at, kind, title, status, detail, turn, outside_workspace)
      SELECT
        id, task_id, external_id, at, kind, title, status, detail, turn, outside_workspace
      FROM task_step;
      DROP TABLE task_step;
      ALTER TABLE task_step_v43 RENAME TO task_step;
      CREATE INDEX task_step_task ON task_step (task_id, id);
      CREATE INDEX task_step_external
        ON task_step (task_id, external_id)
        WHERE external_id IS NOT NULL;
    `);
  },
  44: (db) => {
    // Task turn user attachments, auto-collected worker output images, queued attachments, and
    // task-bound attachment retention so task-uploaded images are never orphan-pruned.
    addColumnIfMissing(db, 'chat_attachment', 'bound_to_task', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'task_turn', 'attachments', 'TEXT');
    addColumnIfMissing(db, 'task_turn', 'output_images', 'TEXT');
    addColumnIfMissing(db, 'task_queue', 'attachments', 'TEXT');
  },
  45: (db) => {
    // Explicit composer references (project/repository and enabled skills) on user chat messages,
    // and seamless promotion of standalone local directory mounts into single-folder projects.
    addColumnIfMissing(db, 'chat_message', 'refs', 'TEXT');
    const standalone = db
      .prepare(
        `SELECT m.alias, m.mode, m.created_at
         FROM local_mount m
         WHERE NOT EXISTS (
           SELECT 1 FROM project_repo pr WHERE pr.source = 'local' AND pr.ref = m.alias
         )
         ORDER BY m.created_at ASC, m.alias ASC`,
      )
      .all() as unknown as { alias: string; mode: string; created_at: number }[];
    if (standalone.length > 0) {
      const existingNames = new Set(
        (db.prepare('SELECT name FROM project').all() as unknown as { name: string }[]).map((r) =>
          r.name.toLowerCase(),
        ),
      );
      const insertProj = db.prepare(
        'INSERT INTO project (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
      );
      const insertRepo = db.prepare(
        'INSERT INTO project_repo (project_id, idx, source, ref, readonly) VALUES (?, 0, ?, ?, ?)',
      );
      for (const m of standalone) {
        let name = m.alias;
        let suffix = 2;
        while (existingNames.has(name.toLowerCase())) {
          const tag = `-${suffix++}`;
          name = `${m.alias.slice(0, 40 - tag.length)}${tag}`;
        }
        existingNames.add(name.toLowerCase());
        const id = randomUUID();
        const at = m.created_at || Date.now();
        insertProj.run(id, name, at, at);
        insertRepo.run(id, 'local', m.alias, m.mode === 'read-only' ? 1 : 0);
      }
    }
  },
  46: (db) => {
    // Persist read-only handoff reference context preview and internal handoff metadata on
    // `task_proposal` so cards can preview reference context and disclose in-place writes, and
    // "改一下" preserves attached skills/attachments/context cleanly.
    addColumnIfMissing(db, 'task_proposal', 'context', 'TEXT');
    addColumnIfMissing(db, 'task_proposal', 'handoff_meta', 'TEXT');
  },
  47: (db) => {
    // Quiet-when-OK check routines: stay silent in Conversation and unread badges when nothing
    // notable changed, while still recording each run in `routine_run`.
    addColumnIfMissing(db, 'routine', 'quiet_when_ok', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'routine_run', 'quiet', 'INTEGER NOT NULL DEFAULT 0');
  },
  48: (db) => {
    // Several agents on one task: each one's part in order, the part the task is on, and which
    // part and runtime each turn belongs to. A task with one agent has no rows here.
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_assignment (
        task_id TEXT NOT NULL REFERENCES task (id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        runtime TEXT NOT NULL,
        model TEXT,
        thinking TEXT,
        pause_after INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (task_id, idx)
      );
    `);
    addColumnIfMissing(db, 'task', 'assignment', 'INTEGER');
    addColumnIfMissing(db, 'task_turn', 'assignment', 'INTEGER');
    addColumnIfMissing(db, 'task_turn', 'runtime', 'TEXT');
    addColumnIfMissing(db, 'task_proposal', 'assignments', 'TEXT');
  },
  49: (db) => {
    // Agents that work at the same time: which parts start with the one before them, and which of
    // those have finished, so a retry runs only the rest.
    addColumnIfMissing(db, 'task_assignment', 'together', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'task_assignment', 'finished', 'INTEGER NOT NULL DEFAULT 0');
  },
  50: (db) => {
    // Routine results live in their run records and not in the conversation (PRODUCT 3.3): a message
    // can be about a report. Earlier runs were already shown in the conversation, so they start
    // read, and briefs leave Needs you.
    db.exec(`
      CREATE TABLE chat_message_v50 (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'toolResult', 'notice')),
        body TEXT NOT NULL,
        text TEXT NOT NULL,
        activity TEXT,
        error TEXT,
        task_ids TEXT,
        routine_id TEXT,
        routine_title TEXT,
        routine_kind TEXT CHECK (routine_kind IN ('brief', 'reminder', 'check')),
        about_kind TEXT CHECK (about_kind IN ('approval', 'item', 'task', 'message', 'report')),
        about_id TEXT,
        about_title TEXT,
        context_scope TEXT NOT NULL DEFAULT 'main' CHECK (context_scope IN ('main', 'routine')),
        internal INTEGER NOT NULL DEFAULT 0,
        refs TEXT
      );
      INSERT INTO chat_message_v50
        (id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
         routine_kind, about_kind, about_id, about_title, context_scope, internal, refs)
      SELECT id, at, role, body, text, activity, error, task_ids, routine_id, routine_title,
             routine_kind, about_kind, about_id, about_title, context_scope, internal, refs
      FROM chat_message;
      DROP TABLE chat_message;
      ALTER TABLE chat_message_v50 RENAME TO chat_message;
      CREATE INDEX chat_message_scope ON chat_message (context_scope, id);
      CREATE INDEX chat_message_task_ids ON chat_message (task_ids) WHERE task_ids IS NOT NULL;

      UPDATE routine_run SET read_at = finished_at WHERE read_at IS NULL;
      DELETE FROM needs_you WHERE source = 'routine' AND kind = 'review';
    `);
  },
  51: (db) => {
    // Quokka Context FS (ARCHITECTURE 1): persist daemon-observed per-assignment commit facts
    // so `.quokka/context/` (INDEX.md, state.yaml, commits/*) can be deterministically
    // rematerialized from the ledger before each stage, and support single-assignment copy
    // isolation plus focus/constraint metadata.
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_commit_fact (
        task_id TEXT NOT NULL REFERENCES task (id) ON DELETE CASCADE,
        assignment_idx INTEGER NOT NULL,
        slug TEXT NOT NULL,
        runtime TEXT NOT NULL,
        model TEXT,
        isolation TEXT NOT NULL DEFAULT 'shared' CHECK (isolation IN ('shared', 'copy')),
        facts_json TEXT NOT NULL,
        patch_path TEXT,
        output_dir TEXT,
        touched_files_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, assignment_idx)
      );
    `);
    addColumnIfMissing(db, 'task_assignment', 'isolation', 'TEXT');
    addColumnIfMissing(db, 'task_assignment', 'meta_json', 'TEXT');
  },
  52: (db) => {
    // Explicit provenance for approvals raised by isolated routine checks (vs main conversation).
    addColumnIfMissing(db, 'approval', 'routine_id', 'TEXT');
    addColumnIfMissing(db, 'approval', 'routine_title', 'TEXT');
  },
  53: `
    -- Anticipatory Proactivity Kernel M1 (ARCHITECTURE 10):
    -- Durable event inbox, L0 observation snapshots, prospective open loops,
    -- deferred tool call checkpoints, warm context capsules, and proactive telemetry.
    CREATE TABLE IF NOT EXISTS event_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT UNIQUE,
      coalesce_key TEXT,
      kind TEXT NOT NULL CHECK (kind IN (
        'observer_delta', 'timer_due', 'approval_resolved',
        'task_ended', 'idle_entered', 'manual_trigger'
      )),
      trust_level TEXT NOT NULL CHECK (trust_level IN ('first_party', 'untrusted_external')),
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'done', 'dead')),
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS event_inbox_ready
      ON event_inbox (status, available_at, seq)
      WHERE status IN ('pending', 'processing');
    CREATE INDEX IF NOT EXISTS event_inbox_coalesce
      ON event_inbox (coalesce_key, status)
      WHERE coalesce_key IS NOT NULL AND status = 'pending';

    CREATE TABLE IF NOT EXISTS observation_snapshot (
      entity_uri TEXT PRIMARY KEY,
      observer_kind TEXT NOT NULL CHECK (observer_kind IN ('tool_diff', 'plugin_source', 'ledger')),
      fingerprint TEXT NOT NULL,
      state_json TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      changed_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS open_loop (
      id TEXT PRIMARY KEY,
      provenance TEXT NOT NULL CHECK (provenance IN ('explicit', 'inferred')),
      status TEXT NOT NULL CHECK (status IN (
        'candidate', 'active', 'waiting_deferred', 'dormant', 'settled', 'archived'
      )),
      title TEXT NOT NULL,
      intent TEXT NOT NULL,
      autonomy_ceiling TEXT NOT NULL DEFAULT 'D1'
        CHECK (autonomy_ceiling IN ('D0', 'D1', 'D2', 'D3')),
      activation_cues_json TEXT NOT NULL DEFAULT '[]',
      stop_condition_json TEXT,
      state_memory_json TEXT NOT NULL DEFAULT '{}',
      legacy_routine_id TEXT REFERENCES routine (id) ON DELETE CASCADE,
      task_id TEXT REFERENCES task (id) ON DELETE CASCADE,
      next_eval_at INTEGER,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      settled_at INTEGER,
      settled_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS open_loop_due
      ON open_loop (status, next_eval_at)
      WHERE status IN ('active', 'candidate') AND next_eval_at IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS open_loop_legacy_routine
      ON open_loop (legacy_routine_id)
      WHERE legacy_routine_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS deferred_call (
      approval_id TEXT PRIMARY KEY REFERENCES approval (id) ON DELETE CASCADE,
      loop_id TEXT REFERENCES open_loop (id) ON DELETE SET NULL,
      routine_id TEXT REFERENCES routine (id) ON DELETE SET NULL,
      run_started_at INTEGER,
      actor TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      tool_args_json TEXT NOT NULL,
      session_checkpoint_json TEXT NOT NULL,
      still_current_json TEXT,
      state TEXT NOT NULL DEFAULT 'waiting'
        CHECK (state IN ('waiting', 'resuming', 'resumed', 'denied', 'expired', 'void')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS deferred_call_state ON deferred_call (state, created_at);

    CREATE TABLE IF NOT EXISTS warm_context (
      id TEXT PRIMARY KEY,
      topic_key TEXT NOT NULL,
      predicted_need TEXT NOT NULL,
      evidence_md TEXT NOT NULL,
      sources_json TEXT NOT NULL DEFAULT '[]',
      source_chat_id INTEGER,
      loop_id TEXT REFERENCES open_loop (id) ON DELETE SET NULL,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS warm_context_active ON warm_context (expires_at, created_at);

    CREATE TABLE IF NOT EXISTS proactive_ledger (
      id TEXT PRIMARY KEY,
      loop_id TEXT REFERENCES open_loop (id) ON DELETE SET NULL,
      entity_uri TEXT,
      change_hash TEXT,
      action TEXT NOT NULL CHECK (action IN (
        'silent', 'wait', 'precompute', 'inquire', 'prepare', 'interrupt', 'digest'
      )),
      depth TEXT NOT NULL CHECK (depth IN ('D0', 'D1', 'D2', 'D3')),
      channel TEXT,
      artifact_ref TEXT,
      outcome TEXT CHECK (outcome IN (
        'acted', 'approved', 'edited', 'snoozed', 'dismissed',
        'resolved_elsewhere', 'ignored', 'hit', 'expired'
      )),
      suppress_until INTEGER,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      outcome_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS proactive_ledger_surfaced
      ON proactive_ledger (entity_uri, change_hash, created_at);
    CREATE INDEX IF NOT EXISTS proactive_ledger_suppress
      ON proactive_ledger (entity_uri, suppress_until)
      WHERE suppress_until IS NOT NULL;
  `,
  54: `
    -- Anticipatory Proactivity Kernel M2 (ARCHITECTURE 10):
    -- Focus-protected Proactive Outbox decoupling decision from delivery & digest folding.
    CREATE TABLE IF NOT EXISTS proactive_outbox (
      id TEXT PRIMARY KEY,
      dedupe_key TEXT UNIQUE,
      loop_id TEXT REFERENCES open_loop (id) ON DELETE SET NULL,
      entity_uri TEXT,
      change_hash TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('interrupt', 'inquire', 'prepare_ready', 'digest')),
      priority INTEGER NOT NULL DEFAULT 50,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
        'queued', 'deferred_focus', 'delivered', 'digested', 'suppressed', 'expired'
      )),
      deliver_after INTEGER NOT NULL,
      expires_at INTEGER,
      delivered_at INTEGER,
      needs_you_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proactive_outbox_due
      ON proactive_outbox (status, deliver_after, priority, created_at)
      WHERE status IN ('queued', 'deferred_focus');
    CREATE INDEX IF NOT EXISTS proactive_outbox_needs_you
      ON proactive_outbox (needs_you_id)
      WHERE needs_you_id IS NOT NULL;
  `,
  55: (db) => {
    // Anticipatory Proactivity Kernel M3 (ARCHITECTURE 10):
    // Versioned Typed Proactive Spec, counterfactual evolution audit log, and compact decision
    // replay snapshots on `proactive_ledger`.
    db.exec(`
      CREATE TABLE IF NOT EXISTS proactive_spec (
        version INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL CHECK (status IN (
          'active', 'candidate', 'archived', 'rejected', 'rolled_back'
        )),
        spec_json TEXT NOT NULL,
        parent_version INTEGER REFERENCES proactive_spec (version) ON DELETE SET NULL,
        rationale TEXT NOT NULL,
        replay_report_json TEXT,
        proposed_by TEXT NOT NULL CHECK (proposed_by IN ('default', 'evolution', 'user')),
        approval_id TEXT REFERENCES approval (id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        activated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS proactive_spec_status
        ON proactive_spec (status, version DESC);

      CREATE TABLE IF NOT EXISTS proactive_evolution_run (
        id TEXT PRIMARY KEY,
        baseline_version INTEGER NOT NULL,
        candidate_version INTEGER,
        episodes_evaluated INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL CHECK (outcome IN (
          'adopted', 'awaiting_approval', 'rejected_regression', 'rejected_safety',
          'skipped_insufficient_data', 'skipped_no_improvement', 'error'
        )),
        summary TEXT NOT NULL,
        report_json TEXT NOT NULL DEFAULT '{}',
        tokens_used INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS proactive_evolution_created
        ON proactive_evolution_run (created_at DESC);
    `);
    addColumnIfMissing(db, 'proactive_ledger', 'context_json', 'TEXT');
  },
  56: (db) => {
    // Allow dedicated `warm-precompute` attribution in `token_usage` instead of conflating with `dreaming`.
    db.exec(`
      CREATE TABLE token_usage_v56 (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN (
          'assistant',
          'task',
          'routine-check',
          'approval-judge',
          'epoch-summary',
          'dreaming',
          'warm-precompute',
          'triage'
        )),
        runtime TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        task_id TEXT,
        turn_num INTEGER,
        routine_id TEXT,
        reported INTEGER NOT NULL DEFAULT 1 CHECK (reported IN (0, 1)),
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        calls INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO token_usage_v56
        (id, at, source, runtime, provider, model, task_id, turn_num, routine_id, reported,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, calls)
      SELECT id, at, source, runtime, provider, model, task_id, turn_num, routine_id, reported,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, calls
      FROM token_usage;
      DROP TABLE token_usage;
      ALTER TABLE token_usage_v56 RENAME TO token_usage;
      CREATE INDEX IF NOT EXISTS token_usage_at ON token_usage (at);
      CREATE INDEX IF NOT EXISTS token_usage_source_at ON token_usage (source, at);
      CREATE INDEX IF NOT EXISTS token_usage_task ON token_usage (task_id, turn_num);
    `);
  },
  57: (db) => {
    // An urgent finding sends a system notification; other events wait to be seen.
    addColumnIfMissing(db, 'needs_you', 'notify', 'INTEGER');
    // A candidate's separate observations, each with its own evidence (JSON, memory/facts.ts).
    addColumnIfMissing(db, 'memory_node', 'facts', 'TEXT');
    // The user asked for this entry or edited it, so it is never archived for age.
    addColumnIfMissing(db, 'memory_node', 'user_saved', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'memory_node', 'last_used_at', 'INTEGER');
    db.exec(`
      -- Tidying used to replace the origin of an entry the user had saved, so older versions count.
      UPDATE memory_node SET user_saved = 1
      WHERE uri IN (SELECT uri FROM memory_node WHERE origin = 'explicit' AND status != 'candidate')
        AND status != 'candidate';

      -- The built-in policy never let a high-severity change through before the first feedback.
      -- Only the built-in one is corrected: one the user accepted or that was tuned stays as it is.
      UPDATE proactive_spec
      SET spec_json = json_set(spec_json, '$.interruptUtilityThreshold', 0.15)
      WHERE proposed_by = 'default'
        AND json_extract(spec_json, '$.interruptUtilityThreshold') = 0.2;
    `);
  },
  58: (db) => {
    // Move stateful routine check fields directly onto `routine` so checks and follow-ups no
    // longer depend on the removed `open_loop` mirror table.
    addColumnIfMissing(db, 'routine', 'stop_condition', 'TEXT');
    addColumnIfMissing(db, 'routine', 'expires_at', 'INTEGER');
    addColumnIfMissing(db, 'routine', 'last_state_summary', 'TEXT');
    addColumnIfMissing(db, 'routine', 'is_followup', 'INTEGER NOT NULL DEFAULT 0');
    const hasOpenLoop = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'open_loop'`)
      .get();
    if (hasOpenLoop) {
      const rows = db
        .prepare(
          `SELECT legacy_routine_id, stop_condition_json, expires_at, state_memory_json
           FROM open_loop
           WHERE legacy_routine_id IS NOT NULL`,
        )
        .all() as Array<{
        legacy_routine_id: string;
        stop_condition_json: string | null;
        expires_at: number | null;
        state_memory_json: string | null;
      }>;
      const update = db.prepare(
        `UPDATE routine
         SET stop_condition = COALESCE(stop_condition, ?),
             expires_at = COALESCE(expires_at, ?),
             last_state_summary = COALESCE(last_state_summary, ?),
             is_followup = CASE WHEN ? = 1 THEN 1 ELSE is_followup END
         WHERE id = ?`,
      );
      for (const row of rows) {
        let stopSummary: string | null = null;
        if (row.stop_condition_json) {
          try {
            const parsed = JSON.parse(row.stop_condition_json) as { summary?: unknown };
            if (typeof parsed?.summary === 'string' && parsed.summary.trim()) {
              stopSummary = parsed.summary.trim();
            }
          } catch {
            // Ignore malformed legacy JSON.
          }
        }
        let stateSummary: string | null = null;
        let isFollowup = 0;
        if (row.state_memory_json) {
          try {
            const parsed = JSON.parse(row.state_memory_json) as {
              lastStateSummary?: unknown;
              followup?: unknown;
            };
            if (typeof parsed?.lastStateSummary === 'string' && parsed.lastStateSummary.trim()) {
              stateSummary = parsed.lastStateSummary.trim();
            }
            if (parsed?.followup === true) isFollowup = 1;
          } catch {
            // Ignore malformed legacy JSON.
          }
        }
        update.run(stopSummary, row.expires_at, stateSummary, isFollowup, row.legacy_routine_id);
      }
    }
  },
  59: (db) => {
    // Optional async synthesis wakeup mode on tasks (`'synthesize'` wakes the main assistant via
    // EventInbox once the task settles; null / `'silent'` keeps Conversation quiet).
    addColumnIfMissing(db, 'task', 'report_back', 'TEXT');
  },
  60: (db) => {
    // Optional structured read-only probe JSON (`{ toolName, plugin?, args }`) for zero-token
    // change detection before invoking an LLM check routine (ARCHITECTURE 5).
    addColumnIfMissing(db, 'routine', 'watch_probe', 'TEXT');
  },
  61: (db) => {
    // Verified raster output images produced by the task (both Markdown-embedded and auto-collected),
    // surfaced directly on `Task` for Conversation cards, assistant context, and chat channels.
    addColumnIfMissing(db, 'task', 'output_images', 'TEXT');
    db.exec(`
      UPDATE task
      SET output_images = (
        SELECT tt.output_images
        FROM task_turn tt
        WHERE tt.task_id = task.id
          AND tt.output_images IS NOT NULL
        ORDER BY tt.num DESC
        LIMIT 1
      )
      WHERE output_images IS NULL;
    `);
  },
};

let module: typeof import('node:sqlite') | undefined;

/**
 * node:sqlite, loaded without the "SQLite is an experimental feature" warning that some Node
 * versions print on first load. Only that one warning is dropped.
 */
export function sqlite(): typeof import('node:sqlite') {
  if (module) return module;
  const emit = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const text = typeof warning === 'string' ? warning : warning.message;
    if (/SQLite is an experimental feature/i.test(text)) return;
    return (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    module = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
  return module;
}

export class Ledger {
  readonly db: DatabaseSync;
  readonly audit: Audit;
  readonly events: EventLog;
  readonly needsYou: NeedsYouStore;
  readonly tasks: TaskStore;
  readonly chat: ChatStore;
  readonly routines: RoutineStore;
  readonly devices: DeviceStore;
  readonly history: HistorySearch;
  readonly memory: MemoryStore;
  readonly mounts: MountStore;
  readonly projects: ProjectStore;
  readonly usage: UsageStore;
  readonly inbox: EventInboxStore;
  readonly proactivity: ProactivityStore;
  private depth = 0;
  private committed: (() => void)[] = [];
  private readonly statements = new Map<string, StatementSync>();

  /** Return a cached prepared statement for `sql`, avoiding repeated SQLite SQL parsing/planning. */
  stmt(sql: string): StatementSync {
    let cached = this.statements.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.statements.set(sql, cached);
    }
    return cached;
  }

  private constructor(db: DatabaseSync) {
    this.db = db;
    this.audit = new Audit(this);
    this.events = new EventLog(this);
    this.needsYou = new NeedsYouStore(this);
    this.tasks = new TaskStore(this);
    this.chat = new ChatStore(this);
    this.routines = new RoutineStore(this);
    this.devices = new DeviceStore(this);
    this.history = new HistorySearch(this);
    this.memory = new MemoryStore(this);
    this.mounts = new MountStore(this);
    this.projects = new ProjectStore(this);
    this.usage = new UsageStore(this);
    this.inbox = new EventInboxStore(this);
    this.proactivity = new ProactivityStore(this);
  }

  /** A value from the setting table, or undefined. */
  setting(key: string): string | undefined {
    const row = this.stmt('SELECT value FROM setting WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.stmt(
      'INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = ?',
    ).run(key, value, value);
  }

  deleteSetting(key: string): void {
    this.stmt('DELETE FROM setting WHERE key = ?').run(key);
  }

  /** Open (or create) the ledger and bring its schema up to date. */
  static open(path: string): Ledger {
    mkdirSync(dirname(path), { recursive: true });
    const db = new (sqlite().DatabaseSync)(path);
    try {
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;',
      );
      const ledger = new Ledger(db);
      ledger.migrate();
      return ledger;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private migrate(): void {
    const { user_version: version } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version > LEDGER_SCHEMA) throw new UserError(t('ledger.newer', { version }));
    if (version === LEDGER_SCHEMA) return;
    // Table-rebuild migrations on referenced tables (such as chat_message referenced by
    // chat_attachment) require foreign_keys OFF outside the transaction, verified before commit.
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.atomic(() => {
        for (let next = version + 1; next <= LEDGER_SCHEMA; next++) {
          const step = MIGRATIONS[next]!;
          if (typeof step === 'function') step(this.db);
          else this.db.exec(step);
        }
        const violations = this.db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0)
          throw new Error(`migration ${LEDGER_SCHEMA}: foreign key check failed`);
        this.db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA}`);
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  /**
   * Run `work` in one transaction; nested calls join the outer one. Callbacks from `afterCommit`
   * run once the outermost transaction commits, and never after a rollback.
   */
  atomic<T>(work: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return work();
      } finally {
        this.depth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    let result: T;
    try {
      result = work();
      this.db.exec('COMMIT');
    } catch (err) {
      this.committed = [];
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite already rolled back, such as after a full disk.
      }
      throw err;
    } finally {
      this.depth = 0;
    }
    const after = this.committed.splice(0);
    for (const action of after) action();
    return result;
  }

  /** Run `action` after the current transaction commits, or soon when there is none. */
  afterCommit(action: () => void): void {
    if (this.depth > 0) this.committed.push(action);
    else queueMicrotask(action);
  }

  close(): void {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }
}

export type AuditDecision = ProtocolAuditDecision;
/** request: the user asked for exactly this in the message being answered; timeout: nobody answered in time; gate: raised a proposal/confirmation card. */
export type AuditDecider =
  'user' | 'approval-model' | 'grant' | 'mode' | 'request' | 'rule' | 'timeout' | 'gate';

export interface AuditEntry {
  taskId?: string;
  actor: string;
  tool: string;
  effect: EffectKind;
  what: string;
  target?: string;
  decision: AuditDecision;
  decidedBy: AuditDecider;
  scope?: string;
  reason?: AuditAllowReason;
  reasonCode?: ApprovalReasonCode;
  approvalMode?: ApprovalMode;
  approvalId?: string;
  proposalCreatedAt?: Date;
  proposalOutcome?: TaskProposalOutcome;
  subjectTaskId?: string;
  reversible?: boolean;
  confirmFloor?: boolean;
  grantId?: number;
  undoSpec?: AuditUndoSpec;
  /** The step named a path outside the task's workspace (#205). */
  outsideWorkspace?: boolean;
}

export interface AuditRow extends AuditEntry {
  id: number;
  at: Date;
  outcome?: 'done' | 'failed';
  detail?: string;
  settledAt?: Date;
}

interface RawRow {
  id: number;
  at: number;
  task_id: string | null;
  actor: string;
  tool: string;
  effect: EffectKind;
  what: string;
  target: string | null;
  decision: AuditDecision;
  decided_by: AuditDecider;
  outcome: 'done' | 'failed' | null;
  detail: string | null;
  settled_at: number | null;
  scope: string | null;
  reason: AuditAllowReason | null;
  reason_code: string | null;
  approval_mode: string | null;
  approval_id: string | null;
  proposal_created_at: number | null;
  proposal_outcome: string | null;
  subject_task_id: string | null;
  reversible: number | null;
  confirm_floor: number | null;
  grant_id: number | null;
  undo_spec: string | null;
  outside_workspace: number | null;
}

function toAuditRow(row: RawRow): AuditRow {
  let undoSpec: AuditUndoSpec | undefined;
  if (row.undo_spec) {
    try {
      undoSpec = JSON.parse(row.undo_spec) as AuditUndoSpec;
    } catch {
      undoSpec = undefined;
    }
  }
  const reasonCode = isApprovalReasonCode(row.reason_code) ? row.reason_code : undefined;
  const approvalMode = isApprovalMode(row.approval_mode) ? row.approval_mode : undefined;
  const proposalOutcome = isTaskProposalOutcome(row.proposal_outcome)
    ? row.proposal_outcome
    : undefined;
  return {
    id: row.id,
    at: new Date(row.at),
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    actor: row.actor,
    tool: row.tool,
    effect: row.effect,
    what: row.what,
    ...(row.target === null ? {} : { target: row.target }),
    decision: row.decision,
    decidedBy: row.decided_by,
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ...(row.detail === null ? {} : { detail: row.detail }),
    ...(row.settled_at === null ? {} : { settledAt: new Date(row.settled_at) }),
    ...(row.scope === null ? {} : { scope: row.scope }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(approvalMode === undefined ? {} : { approvalMode }),
    ...(row.approval_id === null ? {} : { approvalId: row.approval_id }),
    ...(row.proposal_created_at === null
      ? {}
      : { proposalCreatedAt: new Date(row.proposal_created_at) }),
    ...(proposalOutcome === undefined ? {} : { proposalOutcome }),
    ...(row.subject_task_id === null ? {} : { subjectTaskId: row.subject_task_id }),
    ...(row.reversible === 1 ? { reversible: true } : {}),
    ...(row.confirm_floor === 1 ? { confirmFloor: true } : {}),
    ...(row.grant_id === null ? {} : { grantId: row.grant_id }),
    ...(undoSpec ? { undoSpec } : {}),
    ...(row.outside_workspace === 1 ? { outsideWorkspace: true } : {}),
  };
}

export interface AuditListOptions {
  taskId?: string;
  before?: number;
  since?: number;
  limit?: number;
  filter?: AuditFilter;
  q?: string;
}

/** The audit trail. Text is redacted before it is stored. */
export class Audit {
  private readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  record(entry: AuditEntry, now = Date.now()): number {
    return this.ledger.atomic(() => {
      const result = this.ledger.db
        .prepare(
          `INSERT INTO audit (at, task_id, actor, tool, effect, what, target, decision, decided_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          now,
          entry.taskId ?? null,
          entry.actor,
          entry.tool,
          entry.effect,
          redact(entry.what),
          entry.target === undefined ? null : redact(entry.target),
          entry.decision,
          entry.decidedBy,
        );
      const id = Number(result.lastInsertRowid);
      const hasMeta =
        entry.scope !== undefined ||
        entry.reason !== undefined ||
        entry.reasonCode !== undefined ||
        entry.approvalMode !== undefined ||
        entry.approvalId !== undefined ||
        entry.proposalCreatedAt !== undefined ||
        entry.proposalOutcome !== undefined ||
        entry.subjectTaskId !== undefined ||
        entry.reversible !== undefined ||
        entry.confirmFloor !== undefined ||
        entry.grantId !== undefined ||
        entry.undoSpec !== undefined ||
        entry.outsideWorkspace === true;
      if (hasMeta) {
        this.ledger.db
          .prepare(
            `INSERT INTO audit_meta
               (audit_id, scope, reason, reason_code, approval_mode, approval_id,
                proposal_created_at, proposal_outcome, subject_task_id,
                reversible, confirm_floor, grant_id, undo_spec, outside_workspace)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            entry.scope === undefined ? null : redact(entry.scope),
            entry.reason ?? null,
            entry.reasonCode ?? null,
            entry.approvalMode ?? null,
            entry.approvalId ?? null,
            entry.proposalCreatedAt ? entry.proposalCreatedAt.getTime() : null,
            entry.proposalOutcome ?? null,
            entry.subjectTaskId ?? null,
            entry.reversible ? 1 : 0,
            entry.confirmFloor ? 1 : 0,
            entry.grantId ?? null,
            entry.undoSpec ? JSON.stringify(entry.undoSpec) : null,
            entry.outsideWorkspace ? 1 : 0,
          );
      }
      return id;
    });
  }

  /** Update the recorded proposal outcome on all audit_meta rows for a given proposal approval id. */
  setProposalOutcomeByApproval(approvalId: string, outcome: TaskProposalOutcome): void {
    this.ledger.db
      .prepare('UPDATE audit_meta SET proposal_outcome = ? WHERE approval_id = ?')
      .run(outcome, approvalId);
  }

  /** Link a created task id onto an existing audit entry (e.g. an auto-started task proposal). */
  linkSubjectTask(auditId: number, taskId: string): void {
    this.ledger.db
      .prepare(
        `INSERT INTO audit_meta (audit_id, subject_task_id)
         VALUES (?, ?)
         ON CONFLICT (audit_id) DO UPDATE SET subject_task_id = excluded.subject_task_id`,
      )
      .run(auditId, taskId);
  }

  /** Link a created task id onto all audit rows associated with a settled task proposal approval. */
  linkApprovalTask(approvalId: string, taskId: string): void {
    this.ledger.db
      .prepare('UPDATE audit_meta SET subject_task_id = ? WHERE approval_id = ?')
      .run(taskId, approvalId);
  }

  /** Record what came of an action. False when it was already settled. */
  settle(id: number, outcome: 'done' | 'failed', detail?: string, now = Date.now()): boolean {
    const result = this.ledger.db
      .prepare(
        'UPDATE audit SET outcome = ?, detail = ?, settled_at = ? WHERE id = ? AND outcome IS NULL',
      )
      .run(outcome, detail === undefined ? null : redact(detail), now, id);
    return Number(result.changes) === 1;
  }

  /** Attach or update a verified undo specification for an audit entry. */
  setUndoSpec(id: number, undoSpec: AuditUndoSpec): void {
    this.ledger.db
      .prepare(
        `INSERT INTO audit_meta (audit_id, undo_spec)
         VALUES (?, ?)
         ON CONFLICT (audit_id) DO UPDATE SET undo_spec = excluded.undo_spec`,
      )
      .run(id, JSON.stringify(undoSpec));
  }

  get(id: number): AuditRow | undefined {
    const row = this.ledger.db
      .prepare(
        `SELECT a.*, m.scope, m.reason, m.reason_code, m.approval_mode, m.approval_id,
                m.proposal_created_at, m.proposal_outcome, m.subject_task_id,
                m.reversible, m.confirm_floor, m.grant_id, m.undo_spec, m.outside_workspace
         FROM audit a
         LEFT JOIN audit_meta m ON m.audit_id = a.id
         WHERE a.id = ?`,
      )
      .get(id) as RawRow | undefined;
    return row ? toAuditRow(row) : undefined;
  }

  private buildWhere(
    options: AuditListOptions,
    includeBefore: boolean,
  ): {
    clause: string;
    params: (string | number)[];
  } {
    const filter = options.filter ?? 'all';
    const q = options.q?.trim();
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (options.taskId !== undefined) {
      where.push(
        'a.id IN (SELECT id FROM audit WHERE task_id = ? UNION SELECT audit_id FROM audit_meta WHERE subject_task_id = ?)',
      );
      params.push(options.taskId, options.taskId);
    }
    if (includeBefore && options.before !== undefined) {
      where.push('a.id < ?');
      params.push(options.before);
    }
    if (options.since !== undefined) {
      where.push('a.at >= ?');
      params.push(options.since);
    }
    if (filter === 'auto') {
      where.push("a.decision = 'allowed' AND a.decided_by != 'user'");
    } else if (filter === 'attention') {
      where.push("(a.outcome = 'failed' OR a.decision IN ('denied', 'expired'))");
    } else if (filter === 'failed') {
      where.push("a.outcome = 'failed'");
    } else if (filter === 'denied') {
      where.push("a.decision IN ('denied', 'expired')");
    } else if (filter === 'outside') {
      where.push(
        "a.decision = 'allowed' AND a.decided_by != 'user' AND (a.effect NOT IN ('read-only', 'local-write') OR COALESCE(m.outside_workspace, 0) = 1)",
      );
    }
    if (q) {
      where.push(
        '(INSTR(LOWER(a.what), LOWER(?)) > 0 OR (a.target IS NOT NULL AND INSTR(LOWER(a.target), LOWER(?)) > 0) OR (a.detail IS NOT NULL AND INSTR(LOWER(a.detail), LOWER(?)) > 0) OR (m.reason_code IS NOT NULL AND INSTR(LOWER(m.reason_code), LOWER(?)) > 0))',
      );
      params.push(q, q, q, q);
    }
    return {
      clause: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
      params,
    };
  }

  /** Total matching rows (ignoring `before` and `limit`). */
  count(options: AuditListOptions = {}): number {
    const { clause, params } = this.buildWhere(options, false);
    const row = this.ledger.db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit a LEFT JOIN audit_meta m ON m.audit_id = a.id ${clause}`,
      )
      .get(...params) as { n: number };
    return row.n;
  }

  /**
   * Matching rows (ignoring `before` and `limit`) split by where their effect lands: read-only,
   * inside the workspace (local writes), or outside it (every other effect, and any step that
   * names a path outside the workspace).
   */
  effectCounts(options: AuditListOptions = {}): {
    readOnly: number;
    workspace: number;
    outside: number;
  } {
    const { clause, params } = this.buildWhere(options, false);
    // Outside: an effect beyond the workspace, or any step that names a path outside it (#205).
    const OUTSIDE =
      "(a.effect NOT IN ('read-only', 'local-write') OR COALESCE(m.outside_workspace, 0) = 1)";
    const row = this.ledger.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN ${OUTSIDE} THEN 0 WHEN a.effect = 'read-only' THEN 1 ELSE 0 END), 0)
             AS read_only,
           COALESCE(SUM(CASE WHEN ${OUTSIDE} THEN 0 WHEN a.effect = 'local-write' THEN 1 ELSE 0 END), 0)
             AS workspace,
           COALESCE(SUM(CASE WHEN ${OUTSIDE} THEN 1 ELSE 0 END), 0) AS outside
         FROM audit a LEFT JOIN audit_meta m ON m.audit_id = a.id ${clause}`,
      )
      .get(...params) as { read_only: number; workspace: number; outside: number };
    return {
      readOnly: Number(row.read_only),
      workspace: Number(row.workspace),
      outside: Number(row.outside),
    };
  }

  /** Newest first. */
  list(options: AuditListOptions = {}): AuditRow[] {
    const { clause, params } = this.buildWhere(options, true);
    params.push(options.limit ?? 100);
    const rows = this.ledger.db
      .prepare(
        `SELECT a.*, m.scope, m.reason, m.reason_code, m.approval_mode, m.approval_id,
                m.proposal_created_at, m.proposal_outcome, m.subject_task_id,
                m.reversible, m.confirm_floor, m.grant_id, m.undo_spec, m.outside_workspace
         FROM audit a
         LEFT JOIN audit_meta m ON m.audit_id = a.id
         ${clause}
         ORDER BY a.id DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as RawRow[];
    return rows.map(toAuditRow);
  }

  /** Record the outcome of an undo attempt for `auditId`. */
  recordUndo(
    auditId: number,
    undoAuditId: number,
    status: 'done' | 'failed',
    detail?: string,
    now = Date.now(),
  ): void {
    this.ledger.db
      .prepare(
        `INSERT INTO audit_undo (audit_id, undo_audit_id, status, detail, at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(auditId, undoAuditId, status, detail === undefined ? null : redact(detail), now);
  }

  /** True when `auditId` already has a completed undo record. */
  isUndone(auditId: number): boolean {
    return (
      this.ledger.db
        .prepare("SELECT 1 FROM audit_undo WHERE audit_id = ? AND status = 'done' LIMIT 1")
        .get(auditId) !== undefined
    );
  }

  /** Set of audit ids among `ids` that have already been successfully undone. */
  undoneIds(ids: readonly number[]): Set<number> {
    if (ids.length === 0) return new Set();
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.ledger.db
      .prepare(
        `SELECT DISTINCT audit_id FROM audit_undo WHERE status = 'done' AND audit_id IN (${placeholders})`,
      )
      .all(...ids) as unknown as { audit_id: number }[];
    return new Set(rows.map((r) => r.audit_id));
  }
}

/**
 * Write a consistent copy of the ledger at `path` to `into`, taken while the daemon may be
 * writing it. False when there is no ledger yet.
 */
export function snapshotLedger(path: string, into: string): boolean {
  if (!existsSync(path)) return false;
  const db = new (sqlite().DatabaseSync)(path, { readOnly: true });
  try {
    rmSync(into, { force: true });
    db.prepare('VACUUM INTO ?').run(into);
    return true;
  } finally {
    db.close();
  }
}

/** The ledger's bytes from a consistent snapshot, for backups; undefined without a ledger. */
export function ledgerSnapshot(path: string): Buffer | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-ledger-'));
  try {
    const copy = join(dir, 'ledger.sqlite');
    return snapshotLedger(path, copy) ? readFileSync(copy) : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
