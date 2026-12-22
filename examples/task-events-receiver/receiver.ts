import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import type { EventSubscription } from "@modelcontextprotocol/client/ext/events";

/**
 * A durable receiver for ClawConnect's `task.completed` push events: it turns
 * one completion into exactly one continuation turn on an idle agent thread,
 * and survives being killed at any point in between.
 *
 * Everything that must survive a crash lives in SQLite (WAL, synchronous
 * FULL), in four tables:
 *
 *   subscriptions   — the intended continuation, registered BEFORE run_task:
 *                     which thread to wake, the workflow's event binding, the
 *                     submission state, the task (bound once run_task
 *                     answers), and the persisted cursor.
 *   inbox           — one row per (subscription, eventId); the unique key is
 *                     what makes a redelivered occurrence a no-op.
 *   dispatches      — one row per (thread, task); its state machine is the
 *                     at-most-once guard on the external turn start:
 *                     received → ready → dispatching → accepted → completed,
 *                     `failed` when the host reports the turn failed, or
 *                     `uncertain` when the outcome cannot be known.
 *   reconciliations — at most one snapshot read per (subscription, task),
 *                     claimed durably before the read and kept with its
 *                     outcome: `completed`, or `unresolved` with a reason.
 *
 * Every claim carries a fresh `clientMessageId` (a UUID), durable on the row
 * BEFORE the turn is started, passed to the host as the turn's client user
 * message id, and handed to the caller's prompt builder. That is what lets a
 * restarted receiver ask the host's own durable history what became of a
 * claim it cannot remember, matching on the exact thread, id, and text.
 *
 * Work happens only in reaction to something: an event arriving, a task
 * being bound, the thread going idle, a turn completing, the stream becoming
 * active — plus ONE bounded reconciliation pass at startup, which reads host
 * history once per thread, and at most ONE `get_task` read per outstanding
 * task when a stream (re)activates. The only timers in this file bound a
 * single call; nothing here polls.
 */

export type DispatchState =
  | "received"
  | "ready"
  | "dispatching"
  | "accepted"
  | "completed"
  | "failed"
  | "uncertain";

export const CRASH_POINTS = [
  "before_inbox_commit",
  "after_inbox_commit",
  "after_claim",
  /** The turn start handed to the host, its answer not yet seen. */
  "turn_start_in_flight",
  "after_turn_start",
  "after_accept",
  "after_complete",
] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

/** Sent on `events/stream` AND on every `tools/call` of one workflow. */
export const EVENT_BINDING_HEADER = "X-ClawConnect-Event-Binding";

const EVENT_BINDING = /^[A-Za-z0-9_-]{16,128}$/;

/** A fresh workflow binding: 32 random bytes, base64url. Treat it like a credential. */
export const newEventBinding = (): string => randomBytes(32).toString("base64url");

export interface DispatchRow {
  threadId: string;
  taskId: string;
  subscriptionKey: string;
  /** How the completion was learned: a pushed event, or a reconciliation snapshot. */
  source: "event" | "snapshot";
  state: DispatchState;
  claimedBy: string | null;
  clientMessageId: string | null;
  turnId: string | null;
  output: string | null;
  reason: string | null;
  /** Why a restart could not settle a known turn; the state itself is kept. */
  recoveryError: string | null;
}

/** One turn as the host's durable history reports it. */
export interface HostTurn {
  turnId: string;
  status: "completed" | "inProgress" | "failed" | "interrupted";
  userMessages: Array<{ clientId: string | null; text: string }>;
  output: string | null;
}

/** A history read; `complete: false` when the host could not return all of it. */
export interface HostHistory {
  turns: HostTurn[];
  complete: boolean;
}

export interface OccurrenceInput {
  eventId: string;
  cursor: string | null;
  taskId: string;
  timestamp: string;
}

/** What the caller's prompt builder sees. It must be deterministic in these fields. */
export interface ContinuationPromptInput {
  key: string;
  agent: string;
  threadId: string;
  taskId: string;
  clientMessageId: string;
}
export type PromptBuilder = (input: ContinuationPromptInput) => string;

export type SubmissionState = "submitting" | "bound" | "unresolved";

export interface SubscriptionRow {
  key: string;
  agent: string;
  thread_id: string;
  binding: string;
  task_id: string | null;
  submission: SubmissionState | null;
  submission_reason: string | null;
  submitted_by: string | null;
  cursor: string | null;
  gap_cursor: string | null;
  gaps: number;
}

export interface ReconciliationRow {
  subscriptionKey: string;
  taskId: string;
  outcome: "reading" | "completed" | "unresolved";
  detail: string | null;
}

export class ContinuationStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS subscriptions (
        key TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        binding TEXT NOT NULL,
        task_id TEXT,
        submission TEXT,
        submission_reason TEXT,
        submitted_by TEXT,
        cursor TEXT,
        gap_cursor TEXT,
        gaps INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS inbox (
        subscription_key TEXT NOT NULL,
        event_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        cursor TEXT,
        occurred_at TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        received_by TEXT NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (subscription_key, event_id)
      );
      CREATE TABLE IF NOT EXISTS dispatches (
        thread_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        subscription_key TEXT NOT NULL,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        claimed_by TEXT,
        client_message_id TEXT,
        turn_id TEXT,
        output TEXT,
        reason TEXT,
        recovery_error TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS reconciliations (
        subscription_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail TEXT,
        read_by TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (subscription_key, task_id)
      );
    `);
  }

  close() {
    this.db.close();
  }

  private immediate<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Rule 1: the continuation exists before the task does. Idempotent. The
   * workflow's event binding is generated here, once, and persisted with it:
   * every receiver and submitter for this key reuses the same value across
   * reconnects and restarts.
   */
  registerContinuation(input: {
    key: string;
    agent: string;
    threadId: string;
    /** Supply one only to share a binding generated elsewhere; omitted, a fresh one is made. */
    binding?: string;
  }): SubscriptionRow {
    if (input.binding !== undefined && !EVENT_BINDING.test(input.binding)) {
      throw new Error("an event binding is 16-128 characters from [A-Za-z0-9_-]");
    }
    this.db
      .prepare(
        "INSERT OR IGNORE INTO subscriptions (key, agent, thread_id, binding) VALUES (?, ?, ?, ?)",
      )
      .run(input.key, input.agent, input.threadId, input.binding ?? newEventBinding());
    return this.subscription(input.key)!;
  }

  subscription(key: string): SubscriptionRow | undefined {
    return this.db.prepare("SELECT * FROM subscriptions WHERE key = ?").get(key) as
      | SubscriptionRow
      | undefined;
  }

  /**
   * Durable BEFORE the run_task request leaves: a submission is attempted at
   * most once per continuation. A crash between this and bindTask leaves a
   * `submitting` row that a restart reads as an unresolved, lost ack — never
   * as permission to submit again.
   */
  beginSubmission(key: string, submitter: string): void {
    this.immediate(() => {
      const row = this.subscription(key);
      if (!row) throw new Error(`no continuation registered for ${key}`);
      if (row.submission !== null || row.task_id !== null) {
        throw new Error(`continuation ${key} was already submitted`);
      }
      this.db
        .prepare(
          "UPDATE subscriptions SET submission = 'submitting', submitted_by = ? WHERE key = ?",
        )
        .run(submitter, key);
    });
  }

  /** Binds the run_task answer. A second, different taskId is a bug, not an update. */
  bindTask(key: string, taskId: string) {
    this.immediate(() => {
      const row = this.subscription(key);
      if (!row) throw new Error(`no continuation registered for ${key}`);
      if (row.task_id && row.task_id !== taskId) {
        throw new Error(`continuation ${key} is already bound to another task`);
      }
      if (row.submission === "unresolved") {
        throw new Error(`continuation ${key} was already recorded unresolved`);
      }
      this.db
        .prepare("UPDATE subscriptions SET task_id = ?, submission = 'bound' WHERE key = ?")
        .run(taskId, key);
    });
  }

  /** The submission's outcome cannot be known (it failed, timed out, or its ack was lost). Never retried. */
  failSubmission(key: string, reason: string, submitter?: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE subscriptions SET submission = 'unresolved', submission_reason = ?
             WHERE key = ? AND submission = 'submitting' AND (? IS NULL OR submitted_by = ?)`,
          )
          .run(reason, key, submitter ?? null, submitter ?? null).changes,
      ) === 1
    );
  }

  /** The stream's first cursor, kept only if nothing newer was committed. */
  adoptInitialCursor(key: string, cursor: string | null) {
    if (cursor === null) return;
    this.db
      .prepare("UPDATE subscriptions SET cursor = ? WHERE key = ? AND cursor IS NULL")
      .run(cursor, key);
  }

  /**
   * Rule 2: the occurrence and the cursor move together, in one IMMEDIATE
   * transaction, and the cursor moves to THIS occurrence's own position —
   * never past anything not yet in the inbox.
   *
   * Only a NEW occurrence moves it. A duplicate is by definition older news:
   * another receiver (or an earlier life) already committed it and moved the
   * cursor at least that far, so writing its position would rewind the
   * cursor behind occurrences committed since — [A, B, late duplicate A]
   * must leave the cursor at B.
   */
  commitOccurrence(key: string, receiverId: string, occurrence: OccurrenceInput): boolean {
    return this.immediate(() => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO inbox
             (subscription_key, event_id, task_id, cursor, occurred_at, received_at, received_by, state)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'unmatched')`,
        )
        .run(
          key,
          occurrence.eventId,
          occurrence.taskId,
          occurrence.cursor,
          occurrence.timestamp,
          Date.now(),
          receiverId,
        );
      const isNew = Number(inserted.changes) === 1;
      if (isNew && occurrence.cursor !== null) {
        this.db
          .prepare("UPDATE subscriptions SET cursor = ? WHERE key = ?")
          .run(occurrence.cursor, key);
      }
      return isNew;
    });
  }

  recordGap(key: string, cursor: string | null) {
    this.db
      .prepare("UPDATE subscriptions SET gaps = gaps + 1, gap_cursor = ? WHERE key = ?")
      .run(cursor, key);
  }

  /** Rule 3: an early completion waits in the inbox until its task is bound. */
  matchPending(key: string): number {
    return this.immediate(() => {
      const sub = this.subscription(key);
      if (!sub?.task_id) return 0;
      const pending = this.db
        .prepare(
          "SELECT event_id FROM inbox WHERE subscription_key = ? AND task_id = ? AND state = 'unmatched'",
        )
        .all(key, sub.task_id) as Array<{ event_id: string }>;
      for (const row of pending) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO dispatches (thread_id, task_id, subscription_key, source, state, updated_at)
             VALUES (?, ?, ?, 'event', 'received', ?)`,
          )
          .run(sub.thread_id, sub.task_id, key, Date.now());
        this.db
          .prepare("UPDATE inbox SET state = 'matched' WHERE subscription_key = ? AND event_id = ?")
          .run(key, row.event_id);
      }
      return pending.length;
    });
  }

  /**
   * The bound task this continuation is still waiting on: submitted and bound,
   * with no occurrence in the inbox, no dispatch row, and no snapshot read
   * yet. At most one per continuation.
   */
  outstanding(key: string): { taskId: string; agent: string; threadId: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT s.task_id, s.agent, s.thread_id FROM subscriptions s
         WHERE s.key = ? AND s.submission = 'bound' AND s.task_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.subscription_key = s.key AND i.task_id = s.task_id)
           AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.thread_id = s.thread_id AND d.task_id = s.task_id)
           AND NOT EXISTS (SELECT 1 FROM reconciliations r WHERE r.subscription_key = s.key AND r.task_id = s.task_id)`,
      )
      .get(key) as { task_id: string; agent: string; thread_id: string } | undefined;
    return row ? { taskId: row.task_id, agent: row.agent, threadId: row.thread_id } : undefined;
  }

  /** Claims the one snapshot read for this task, durably, before it is issued. False if it was ever claimed. */
  beginReconciliation(key: string, taskId: string, readerId: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO reconciliations (subscription_key, task_id, outcome, read_by, at)
             VALUES (?, ?, 'reading', ?, ?)`,
          )
          .run(key, taskId, readerId, Date.now()).changes,
      ) === 1
    );
  }

  /**
   * A snapshot proved the task completed: the same unique dispatch row a
   * pushed occurrence would have created, in one transaction with the
   * reconciliation record. The inbox and cursor are untouched — a snapshot
   * is not a position in the stream. Returns false when the row already
   * existed (the pushed event won the race).
   */
  settleFromSnapshot(key: string, taskId: string): boolean {
    return this.immediate(() => {
      const sub = this.subscription(key);
      if (!sub || sub.task_id !== taskId)
        throw new Error(`continuation ${key} is not bound to that task`);
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO dispatches (thread_id, task_id, subscription_key, source, state, updated_at)
           VALUES (?, ?, ?, 'snapshot', 'received', ?)`,
        )
        .run(sub.thread_id, taskId, key, Date.now());
      this.db
        .prepare(
          "UPDATE reconciliations SET outcome = 'completed', detail = NULL, at = ? WHERE subscription_key = ? AND task_id = ?",
        )
        .run(Date.now(), key, taskId);
      return Number(inserted.changes) === 1;
    });
  }

  /** The snapshot could not prove completion. Durable, final: nothing reads this task again. */
  recordUnresolved(key: string, taskId: string, detail: string) {
    this.db
      .prepare(
        "UPDATE reconciliations SET outcome = 'unresolved', detail = ?, at = ? WHERE subscription_key = ? AND task_id = ? AND outcome = 'reading'",
      )
      .run(detail, Date.now(), key, taskId);
  }

  /** A read claimed by an earlier life that never recorded an outcome: unresolved, not re-read. */
  abandonInterruptedReads(key: string, readerId: string) {
    this.db
      .prepare(
        "UPDATE reconciliations SET outcome = 'unresolved', detail = 'read_interrupted', at = ? WHERE subscription_key = ? AND read_by = ? AND outcome = 'reading'",
      )
      .run(Date.now(), key, readerId);
  }

  reconciliations(key: string): ReconciliationRow[] {
    return (
      this.db
        .prepare(
          "SELECT subscription_key, task_id, outcome, detail FROM reconciliations WHERE subscription_key = ?",
        )
        .all(key) as Array<Record<string, string | null>>
    ).map((r) => ({
      subscriptionKey: r.subscription_key!,
      taskId: r.task_id!,
      outcome: r.outcome as ReconciliationRow["outcome"],
      detail: r.detail,
    }));
  }

  /** Rule 4: idle is a fact the host reports, so `ready` is set only on that report. */
  markReady(threadId: string): number {
    return Number(
      this.db
        .prepare(
          "UPDATE dispatches SET state = 'ready', updated_at = ? WHERE thread_id = ? AND state = 'received'",
        )
        .run(Date.now(), threadId).changes,
    );
  }

  /**
   * Rule 5: one conditional UPDATE is the claim, and it records the claim's
   * clientMessageId in the same write — durable before the host hears
   * anything. SQLite serializes writers, so of any number of receivers
   * racing on the same row exactly one sees `changes === 1`; the others see
   * 0 and stand down. A thread with a turn dispatching, accepted, or
   * `uncertain` (an RPC that may still be in flight) is busy, whatever its
   * idle report said.
   */
  claim(threadId: string, taskId: string, receiverId: string, clientMessageId: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE dispatches SET state = 'dispatching', claimed_by = ?, client_message_id = ?, updated_at = ?
             WHERE thread_id = ? AND task_id = ? AND state = 'ready'
               AND NOT EXISTS (
                 SELECT 1 FROM dispatches busy
                 WHERE busy.thread_id = ? AND busy.state IN ('dispatching', 'accepted', 'uncertain')
               )`,
          )
          .run(receiverId, clientMessageId, Date.now(), threadId, taskId, threadId).changes,
      ) === 1
    );
  }

  /** Rule 7: the accepted turn's id, so a restart never starts another. */
  accept(threadId: string, taskId: string, turnId: string) {
    this.db
      .prepare(
        "UPDATE dispatches SET state = 'accepted', turn_id = ?, updated_at = ? WHERE thread_id = ? AND task_id = ? AND state = 'dispatching'",
      )
      .run(turnId, Date.now(), threadId, taskId);
  }

  /**
   * Rule 9, at restart: what the host's history proved about a claim this
   * receiver made in a previous life. Every transition is conditional on the
   * row still being this receiver's unsettled claim, so it can never
   * overwrite a row another receiver has since accepted or completed. None
   * of them starts anything: a claim with no conclusive evidence stays (or
   * becomes) `uncertain` and is never retried.
   */
  recoverClaim(
    row: Pick<DispatchRow, "threadId" | "taskId">,
    receiverId: string,
    outcome:
      | { state: "accepted"; turnId: string }
      | { state: "completed"; turnId: string; output: string }
      | { state: "failed"; turnId: string; reason: string }
      | { state: "uncertain"; reason: string; turnId?: string },
  ): boolean {
    const turnId = "turnId" in outcome && outcome.turnId !== undefined ? outcome.turnId : null;
    const output = outcome.state === "completed" ? outcome.output : null;
    const reason = "reason" in outcome ? outcome.reason : null;
    return (
      Number(
        this.db
          .prepare(
            `UPDATE dispatches SET state = ?, turn_id = COALESCE(?, turn_id), output = COALESCE(?, output),
               reason = COALESCE(?, reason), updated_at = ?
             WHERE thread_id = ? AND task_id = ? AND claimed_by = ? AND state IN ('dispatching', 'uncertain')`,
          )
          .run(
            outcome.state,
            turnId,
            output,
            reason,
            Date.now(),
            row.threadId,
            row.taskId,
            receiverId,
          ).changes,
      ) === 1
    );
  }

  /**
   * The host reports this exact turn finished. Settles the dispatch tied to
   * it: an `accepted` one, or an `uncertain` one that a restart positively
   * correlated to this turn id (only that path writes a turn id onto an
   * uncertain row). Returns false when nothing was waiting on it — the row
   * is not yet accepted, or is already settled.
   */
  settleTurn(
    threadId: string,
    turnId: string,
    outcome: { state: "completed"; output: string } | { state: "failed"; reason: string },
  ): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE dispatches SET state = ?, output = ?, reason = ?, updated_at = ?
             WHERE thread_id = ? AND turn_id = ? AND state IN ('accepted', 'uncertain')`,
          )
          .run(
            outcome.state,
            outcome.state === "completed" ? outcome.output : null,
            outcome.state === "failed" ? outcome.reason : null,
            Date.now(),
            threadId,
            turnId,
          ).changes,
      ) === 1
    );
  }

  /** A known accepted turn that a restart could not settle: keep the state, record why. */
  recordRecoveryError(threadId: string, taskId: string, error: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            "UPDATE dispatches SET recovery_error = ?, updated_at = ? WHERE thread_id = ? AND task_id = ? AND state = 'accepted'",
          )
          .run(error, Date.now(), threadId, taskId).changes,
      ) === 1
    );
  }

  /**
   * Rule 9, live: the host call that should have started the turn failed or
   * never answered, so whether a turn started is unknown. Same verdict as a
   * crash after the claim — `uncertain`, never retried — written at once.
   */
  markUncertain(threadId: string, taskId: string, receiverId: string, reason: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE dispatches SET state = 'uncertain', reason = ?, updated_at = ?
             WHERE thread_id = ? AND task_id = ? AND state = 'dispatching' AND claimed_by = ?`,
          )
          .run(reason, Date.now(), threadId, taskId, receiverId).changes,
      ) === 1
    );
  }

  dispatches(threadId?: string): DispatchRow[] {
    const rows = (
      threadId
        ? this.db.prepare("SELECT * FROM dispatches WHERE thread_id = ?").all(threadId)
        : this.db.prepare("SELECT * FROM dispatches").all()
    ) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      threadId: r.thread_id!,
      taskId: r.task_id!,
      subscriptionKey: r.subscription_key!,
      source: r.source as DispatchRow["source"],
      state: r.state as DispatchState,
      claimedBy: r.claimed_by,
      clientMessageId: r.client_message_id,
      turnId: r.turn_id,
      output: r.output,
      reason: r.reason,
      recoveryError: r.recovery_error,
    }));
  }

  inbox(key: string) {
    return this.db
      .prepare("SELECT event_id, task_id, state, received_by FROM inbox WHERE subscription_key = ?")
      .all(key) as Array<{ event_id: string; task_id: string; state: string; received_by: string }>;
  }
}

/**
 * How a receiver reaches the host that owns the agent thread. The receiver
 * never starts a turn itself; it asks the host, which is the only party that
 * can say whether the thread is idle and what a turn produced.
 */
export interface HostPort {
  isIdle(threadId: string): boolean;
  /** `clientMessageId` becomes the turn's client user message id on the host. */
  startTurn(threadId: string, text: string, clientMessageId: string): Promise<{ turnId: string }>;
  /**
   * Turn outcomes this process has already been told, with the status the
   * host gave, for the race where a turn's end overtakes its acceptance.
   */
  completedTurns(): Array<{ threadId: string; turnId: string; output: string; status: string }>;
  /** The host's durable history for one thread: read once per thread by the startup reconciliation. */
  readHistory(threadId: string): Promise<HostHistory>;
  /** Resolves once the host has received a turn start this process issued (only an in-flight crash test waits on it). */
  handedOff?(clientMessageId: string): Promise<void>;
}

export type TraceFn = (phase: string, data?: Record<string, unknown>) => void;

export interface ReceiverOptions {
  store: ContinuationStore;
  receiverId: string;
  key: string;
  /** The MCP endpoint, already scoped to exactly one agent (`?agent=`). */
  url: string;
  token: string;
  host: HostPort;
  /** The continuation text for a claim; used both to start the turn and to find it in host history. */
  prompt: PromptBuilder;
  trace: TraceFn;
  crashAt?: CrashPoint;
  /** What a crash does: a real process kills itself; an in-process test throws. */
  crash?: (point: CrashPoint) => never;
  fetch?: typeof fetch;
  /** How long one host.startTurn may take before its outcome is declared unknown. */
  startTurnTimeoutMs?: number;
  /** How long the startup history read may take before reconciliation gives up (uncertain). */
  historyTimeoutMs?: number;
  /** How long reconciliation waits for a busy thread to go idle before reading history anyway. */
  reconcileIdleWaitMs?: number;
  /** How long the one `get_task` snapshot read may take before the task is recorded unresolved. */
  snapshotTimeoutMs?: number;
  /** How long run_task may take before the submission is recorded unresolved. */
  submitTimeoutMs?: number;
}

const DEFAULT_START_TURN_TIMEOUT_MS = 60_000;
const DEFAULT_HISTORY_TIMEOUT_MS = 15_000;
const DEFAULT_RECONCILE_IDLE_WAIT_MS = 15 * 60_000;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 15_000;
const DEFAULT_SUBMIT_TIMEOUT_MS = 60_000;
const EVENTS_ACTIVE_NOTIFICATION = "notifications/events/active";

/** A failure's class only — host error text can carry paths or prompt text. */
function sanitizedReason(err: unknown): string {
  if (err instanceof CallTimeout) return "start_turn_timeout";
  return `start_turn_rejected:${err instanceof Error ? err.name : typeof err}`;
}

class CallTimeout extends Error {
  constructor() {
    super("a bounded call did not answer in time");
    this.name = "CallTimeout";
  }
}

export class ReceiverCrash extends Error {
  readonly point: CrashPoint;

  constructor(point: CrashPoint) {
    super(`receiver crashed at ${point}`);
    this.point = point;
  }
}

export type SnapshotVerdict = { outcome: "completed" } | { outcome: "unresolved"; reason: string };

/**
 * Whether one `get_task({detail:"core"})` answer proves this exact task
 * completed with a live final answer. Anything short of every field agreeing
 * is unresolved, with the first disagreement as the reason.
 */
export function snapshotVerdict(
  result: { isError?: boolean; structuredContent?: unknown } | undefined,
  expected: { taskId: string; agent: string },
): SnapshotVerdict {
  const unresolved = (reason: string): SnapshotVerdict => ({ outcome: "unresolved", reason });
  const sc = result?.structuredContent;
  if (!sc || typeof sc !== "object" || Array.isArray(sc)) return unresolved("malformed");
  const s = sc as Record<string, unknown>;
  if (result!.isError)
    return unresolved(s.error === "Task not found." ? "not_found" : "error_result");
  if (s.taskId !== expected.taskId) return unresolved("wrong_task");
  if (s.agent !== expected.agent) return unresolved("wrong_agent");
  if (
    typeof s.status !== "string" ||
    typeof s.isTerminal !== "boolean" ||
    typeof s.isError !== "boolean"
  ) {
    return unresolved("malformed");
  }
  if (!s.isTerminal) return unresolved("running");
  if (s.isError || s.status !== "completed") return unresolved(`task_${s.status}`);
  if (s.terminalReason !== "live-final") return unresolved("not_live_final");
  return { outcome: "completed" };
}

const TERMINAL_FAILURE = new Set(["failed", "interrupted"]);

export class Receiver {
  private client?: Client;
  private subscription?: EventSubscription;
  private abort?: AbortController;
  /** The connection opening or open now; connect() returns it instead of opening another. */
  private connection?: Promise<void>;
  private loop?: Promise<void>;
  private pumping = false;
  private pumpAgain = false;
  private crashed?: ReceiverCrash;
  /** `notifications/events/active` seen on this receiver's stream(s), this life. */
  private activations = 0;
  /** The push stream is active now: set on `active`, cleared when any stream response ends. */
  private streamLive = false;
  private reconciling?: Promise<void>;
  private reconcileQueued = false;
  readonly done: Promise<void>;
  private finish!: () => void;

  private readonly o: ReceiverOptions;

  constructor(o: ReceiverOptions) {
    this.o = o;
    this.done = new Promise((resolve) => (this.finish = resolve));
  }

  private get sub() {
    return this.o.store.subscription(this.o.key)!;
  }

  /** Whether a stream for this workflow is confirmed active right now. */
  get active(): boolean {
    return this.streamLive;
  }

  private hit(point: CrashPoint) {
    if (this.o.crashAt !== point) return;
    this.o.trace("receiver_crash", { point, receiver: this.o.receiverId });
    if (this.o.crash) this.o.crash(point);
    this.crashed = new ReceiverCrash(point);
    throw this.crashed;
  }

  private closed = false;
  private startWork?: Promise<void>;
  private pumpWork?: Promise<void>;

  /** Rule 8: one bounded reconciliation pass over durable state, then everything is event-driven. */
  async start(): Promise<void> {
    if (this.closed) return;
    const work = (async () => {
      if (this.o.store.failSubmission(this.o.key, "submission_ack_lost", this.o.receiverId)) {
        this.o.trace("submission_unresolved", {
          receiver: this.o.receiverId,
          reason: "submission_ack_lost",
        });
      }
      this.o.store.abandonInterruptedReads(this.o.key, this.o.receiverId);
      await this.reconcile();
      if (this.closed) return;
      this.o.trace("receiver_started", {
        receiver: this.o.receiverId,
        pending: this.o.store.dispatches(this.sub.thread_id).map((d) => d.state),
      });
      await this.pump();
      if (this.closed) return;
      await this.connect();
    })();
    this.startWork = work;
    try {
      await work;
    } finally {
      if (this.startWork === work) this.startWork = undefined;
    }
  }

  /**
   * What happened to this receiver's own unsettled claims while it was
   * gone, asked of the host's durable history — once per thread, bounded,
   * never repeated, never followed by a retry:
   *
   *   dispatching/uncertain, exactly one turn whose user message is this
   *     claim's clientMessageId and exact prompt:
   *       inProgress → accepted (its notification will finish it)
   *       completed  → completed with the host's recorded output
   *       failed/interrupted → failed (interrupted read while the host is
   *         still busy → uncertain `host_busy`, tied to that turn; below)
   *   no such turn, several, an incomplete history, or a failed read
   *     → uncertain (zero retries: the RPC may still be in flight)
   *   accepted → that exact turn only: completed/failed when the host says
   *     so (not `interrupted` while still busy); otherwise it stays accepted
   *     (with any recovery error recorded)
   *   completed/failed → nothing
   *
   * The one read waits (bounded, on the host's own idle signal, never a
   * timer loop) until the thread is idle. A host may list a running turn
   * without its items — Codex app-server does, and can even report a running
   * turn's status wrongly — so a read taken mid-turn cannot attribute the
   * turn this claim may have started. The claim already excludes the thread,
   * so waiting costs nothing. If the thread is still busy at the bound, the
   * read happens anyway and an unattributable result is `host_busy`.
   *
   * Read while the host is still busy, `interrupted` is provisional, not
   * terminal: Codex app-server has been seen listing a turn that is still
   * running (and later completes) as `interrupted`. So at the bound an
   * `accepted` row whose turn reads `interrupted` stays accepted (recovery
   * error `host_busy`), and a `dispatching` claim matched to such a turn
   * becomes `uncertain` (`host_busy`) WITH that turn id — still excluding
   * the thread, and settled only by a completion notification for that
   * exact turn. A verdict is final before any trace line is written, and a
   * row that something else settled first is traced as
   * `reconcile_already_settled`, never as a transition.
   */
  private async reconcile(): Promise<void> {
    const { store, receiverId, host } = this.o;
    const own = store
      .dispatches(this.sub.thread_id)
      .filter(
        (r) =>
          r.claimedBy === receiverId && ["dispatching", "accepted", "uncertain"].includes(r.state),
      );
    if (own.length === 0) return;
    const threadId = this.sub.thread_id;
    this.o.trace("reconcile_started", {
      receiver: receiverId,
      threadId,
      rows: own.map((r) => r.state),
    });
    const busyAtStart = !host.isIdle(threadId);
    const waitStarted = Date.now();
    const idle = await this.untilIdle(
      threadId,
      this.o.reconcileIdleWaitMs ?? DEFAULT_RECONCILE_IDLE_WAIT_MS,
    );
    if (this.closed) return;
    if (busyAtStart) {
      this.o.trace("reconcile_waited_for_idle", {
        receiver: receiverId,
        threadId,
        idle,
        waitedMs: Date.now() - waitStarted,
      });
    }
    let history: HostHistory | undefined;
    let readError: string | undefined;
    try {
      history = await this.bounded(
        host.readHistory(threadId),
        this.o.historyTimeoutMs ?? DEFAULT_HISTORY_TIMEOUT_MS,
      );
      if (!history.complete) readError = "history_incomplete";
    } catch (err) {
      readError =
        err instanceof CallTimeout
          ? "history_timeout"
          : `history_read_failed:${err instanceof Error ? err.name : typeof err}`;
    }
    const idleAfterRead = host.isIdle(threadId);
    for (const row of own) {
      const observed = this.verdict(row, readError ? undefined : history);
      const provisional =
        !idleAfterRead && observed.state === "failed" && observed.reason === "turn_interrupted";
      const base = { receiver: receiverId, taskId: row.taskId, from: row.state };
      const cachedFor = (turnId: string) =>
        host.completedTurns().find((t) => t.threadId === threadId && t.turnId === turnId);
      const settleCached = (turnId: string, cached: { output: string; status: string }) => {
        const outcome =
          cached.status === "completed"
            ? { state: "completed" as const, output: cached.output }
            : { state: "failed" as const, reason: `turn_${cached.status}` };
        const settled = store.settleTurn(threadId, turnId, outcome);
        const phase = !settled
          ? "reconcile_already_settled"
          : outcome.state === "completed"
            ? "dispatch_completed"
            : "dispatch_failed";
        this.o.trace(phase, { ...base, ...outcome, turnId, recovered: true, applied: settled });
      };
      if (row.state === "accepted") {
        // A completion notification that arrived during the history read is
        // fresher than a stale `interrupted` snapshot from before it finished.
        const cached = row.turnId ? cachedFor(row.turnId) : undefined;
        if (cached) {
          settleCached(row.turnId!, cached);
          continue;
        }
        const terminal =
          (observed.state === "completed" || observed.state === "failed") && !provisional;
        if (terminal) {
          const settled = store.settleTurn(
            threadId,
            row.turnId!,
            observed.state === "completed"
              ? { state: "completed", output: observed.output }
              : { state: "failed", reason: observed.reason },
          );
          const phase = !settled
            ? "reconcile_already_settled"
            : observed.state === "completed"
              ? "dispatch_completed"
              : "dispatch_failed";
          this.o.trace(phase, { ...base, ...observed, recovered: true, applied: settled });
          continue;
        }
        const current = store.dispatches(threadId).find((d) => d.taskId === row.taskId);
        if (!current || current.state !== "accepted") {
          this.o.trace("reconcile_already_settled", {
            ...base,
            turnId: row.turnId,
            recovered: true,
            applied: false,
          });
          continue;
        }
        const recoveryError = provisional
          ? "host_busy"
          : observed.state === "uncertain"
            ? (readError ?? observed.reason)
            : undefined;
        if (recoveryError && !store.recordRecoveryError(threadId, row.taskId, recoveryError)) {
          this.o.trace("reconcile_already_settled", {
            ...base,
            turnId: row.turnId,
            recovered: true,
            applied: false,
          });
          continue;
        }
        this.o.trace("reconcile_kept_accepted", {
          ...base,
          turnId: row.turnId,
          ...(provisional ? { observedStatus: "interrupted" } : {}),
          ...(recoveryError ? { recoveryError } : {}),
        });
        continue;
      }
      const cachedObserved = "turnId" in observed ? cachedFor(observed.turnId) : undefined;
      const outcome: Parameters<ContinuationStore["recoverClaim"]>[2] = cachedObserved &&
        "turnId" in observed
        ? cachedObserved.status === "completed"
          ? { state: "completed", turnId: observed.turnId, output: cachedObserved.output }
          : { state: "failed", turnId: observed.turnId, reason: `turn_${cachedObserved.status}` }
        : provisional && observed.state === "failed"
          ? { state: "uncertain", reason: "host_busy", turnId: observed.turnId }
          : observed.state === "uncertain" && readError
            ? { state: "uncertain", reason: readError }
            : observed.state === "uncertain" && !idleAfterRead && observed.reason === "no_host_evidence"
              ? { state: "uncertain", reason: "host_busy" }
              : observed;
      const moved = store.recoverClaim(row, receiverId, outcome);
      const correlatedTurnId = "turnId" in outcome ? outcome.turnId : undefined;
      const cached =
        moved && correlatedTurnId && (outcome.state === "accepted" || outcome.state === "uncertain")
          ? cachedFor(correlatedTurnId)
          : undefined;
      if (cached && correlatedTurnId) {
        settleCached(correlatedTurnId, cached);
        continue;
      }
      const phase = !moved
        ? "reconcile_already_settled"
        : outcome.state === "uncertain"
          ? "dispatch_uncertain"
          : outcome.state === "completed"
            ? "dispatch_completed"
            : outcome.state === "failed"
              ? "dispatch_failed"
              : "dispatch_accepted";
      this.o.trace(phase, {
        ...base,
        ...outcome,
        ...(provisional ? { observedStatus: "interrupted" } : {}),
        recovered: true,
        applied: moved,
      });
    }
  }

  private promptFor(row: DispatchRow, clientMessageId: string): string {
    const sub = this.o.store.subscription(row.subscriptionKey);
    const built = this.o.prompt({
      key: row.subscriptionKey,
      agent: sub?.agent ?? "",
      threadId: row.threadId,
      taskId: row.taskId,
      clientMessageId,
    });
    return built.includes(clientMessageId) ? built : `${built}\n[claim:${clientMessageId}]`;
  }

  private verdict(
    row: DispatchRow,
    history: HostHistory | undefined,
  ):
    | { state: "accepted"; turnId: string }
    | { state: "completed"; turnId: string; output: string }
    | { state: "failed"; turnId: string; reason: string }
    | { state: "uncertain"; reason: string } {
    if (!history) return { state: "uncertain", reason: "history_unavailable" };
    let turns: HostTurn[];
    if (row.state === "accepted") {
      turns = history.turns.filter((t) => t.turnId === row.turnId);
      if (turns.length === 0) return { state: "uncertain", reason: "accepted_turn_not_in_history" };
    } else {
      if (!row.clientMessageId) return { state: "uncertain", reason: "no_client_message_id" };
      const prompt = this.promptFor(row, row.clientMessageId);
      turns = history.turns.filter((t) =>
        t.userMessages.some(
          (m) => m.text === prompt && (m.clientId === null || m.clientId === row.clientMessageId),
        ),
      );
      if (turns.length === 0) return { state: "uncertain", reason: "no_host_evidence" };
      if (turns.length > 1) return { state: "uncertain", reason: "multiple_matches" };
    }
    const turn = turns[0]!;
    if (turn.status === "completed")
      return { state: "completed", turnId: turn.turnId, output: turn.output ?? "" };
    if (TERMINAL_FAILURE.has(turn.status))
      return { state: "failed", turnId: turn.turnId, reason: `turn_${turn.status}` };
    return { state: "accepted", turnId: turn.turnId };
  }

  /**
   * Opens the push stream from the persisted cursor, carrying the workflow's
   * binding. Every `notifications/events/active` — the first, and each one
   * after the SDK's automatic reconnect — is seen here, before the SDK
   * handles it, and schedules the one-shot snapshot reconciliation.
   *
   * Idempotent: while a connection is opening or open (start() opens one),
   * another call returns that same connection rather than opening a second
   * stream. After disconnect(), or once the stream has ended, it opens anew.
   */
  connect(): Promise<void> {
    if (this.connection) return this.connection;
    const controller = new AbortController();
    this.abort = controller;
    const attempt = this.open(controller).catch((err: unknown) => {
      if (this.connection === attempt) this.connection = undefined;
      throw err;
    });
    this.connection = attempt;
    return attempt;
  }

  private async open(controller: AbortController): Promise<void> {
    const signal = controller.signal;
    const baseFetch = this.o.fetch ?? fetch;
    const binding = this.sub.binding;
    const transport = new StreamableHTTPClientTransport(new URL(this.o.url), {
      fetch: async (input, init) => {
        const response = await baseFetch(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        });
        const method = new Headers(init?.headers).get("mcp-method");
        if (method !== "events/stream" || !response.body) return response;
        // The stream's own end is the only signal that it is no longer live.
        const ended = () => {
          this.streamLive = false;
        };
        const reader = response.body.getReader();
        const tracked = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                ended();
                controller.close();
              } else {
                controller.enqueue(value);
              }
            } catch (err) {
              ended();
              controller.error(err);
            }
          },
          cancel: async (reason) => {
            ended();
            await reader.cancel(reason);
          },
        });
        return new Response(tracked, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      },
      requestInit: {
        headers: { Authorization: `Bearer ${this.o.token}`, [EVENT_BINDING_HEADER]: binding },
      },
    });
    // Set before connect: the client chains a transport handler that already exists.
    transport.onmessage = (message) => {
      if ("method" in message && message.method === EVENTS_ACTIVE_NOTIFICATION) this.onActive();
    };
    const events = new EventsClientExtension();
    this.client = new Client(
      { name: `receiver-${this.o.receiverId}`, version: "0.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2026-07-28" } },
        extensions: [events],
      },
    );
    const client = this.client;
    await client.connect(transport);
    const from = this.sub.cursor;
    try {
      this.subscription = await events.subscribe<{ taskId: string; agent: string; status: string }>({
        name: "task.completed",
        arguments: { agent: this.sub.agent },
        delivery: "push",
        cursor: from,
        onGap: (cursor) => {
          this.o.store.recordGap(this.o.key, cursor);
          this.o.trace("replay_gap", { receiver: this.o.receiverId });
          this.scheduleReconcile();
        },
      });
    } catch (err) {
      // Refused before `active` (e.g. the producer's replay store cannot take
      // writes): nothing is live, so leave no half-open connection behind.
      this.streamLive = false;
      await client.close().catch(() => {});
      throw err;
    }
    this.o.store.adoptInitialCursor(this.o.key, this.subscription.cursor);
    this.o.trace("stream_active", { receiver: this.o.receiverId, resumed: from !== null });
    const subscription = this.subscription;
    this.loop = (async () => {
      try {
        for await (const event of subscription) {
          await this.onEvent({
            eventId: event.eventId,
            cursor: event.cursor ?? null,
            taskId: String(event.data.taskId),
            timestamp: event.timestamp,
          });
        }
      } catch (err) {
        if (!(err instanceof ReceiverCrash) && !signal.aborted) {
          this.o.trace("stream_error", { receiver: this.o.receiverId, error: String(err) });
        }
      } finally {
        this.streamLive = false;
        if (this.abort === controller) this.connection = undefined;
        this.finish();
      }
    })();
  }

  private onActive(): void {
    this.activations += 1;
    this.streamLive = true;
    this.o.trace("stream_activated", { receiver: this.o.receiverId, activation: this.activations });
    this.scheduleReconcile();
  }

  /**
   * Coalesces every trigger from one activation (the `active` itself and an
   * `onGap` reported with it) into a single pass. A pass reads nothing unless
   * a task is outstanding, and reads each such task at most once, ever.
   */
  private scheduleReconcile(): void {
    if (this.closed || this.reconcileQueued) return;
    this.reconcileQueued = true;
    const previous = this.reconciling ?? Promise.resolve();
    this.reconciling = previous.then(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      this.reconcileQueued = false;
      await this.reconcileSnapshot().catch((err: unknown) => {
        if (err instanceof ReceiverCrash) throw err;
        this.o.trace("snapshot_error", {
          receiver: this.o.receiverId,
          error: err instanceof Error ? err.name : "error",
        });
      });
    });
  }

  /** Resolves once every scheduled snapshot pass has finished. */
  async settled(): Promise<void> {
    await this.reconciling?.catch(() => {});
  }

  private async reconcileSnapshot(): Promise<void> {
    if (this.closed || !this.client) return;
    const { store, receiverId, key } = this.o;
    const task = store.outstanding(key);
    if (!task) return;
    if (!store.beginReconciliation(key, task.taskId, receiverId)) return;
    this.o.trace("snapshot_read", {
      receiver: receiverId,
      taskId: task.taskId,
      activation: this.activations,
    });
    let verdict: SnapshotVerdict;
    try {
      const result = await this.bounded(
        this.client.callTool({
          name: "get_task",
          arguments: { taskId: task.taskId, detail: "core" },
        }),
        this.o.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS,
      );
      verdict = snapshotVerdict(result as { isError?: boolean; structuredContent?: unknown }, task);
    } catch (err) {
      verdict = {
        outcome: "unresolved",
        reason:
          err instanceof CallTimeout
            ? "read_timeout"
            : `read_failed:${err instanceof Error ? err.name : "error"}`,
      };
    }
    if (verdict.outcome === "completed") {
      const created = store.settleFromSnapshot(key, task.taskId);
      this.o.trace("snapshot_completed", { receiver: receiverId, taskId: task.taskId, created });
      await this.pump();
      return;
    }
    store.recordUnresolved(key, task.taskId, verdict.reason);
    this.o.trace("snapshot_unresolved", {
      receiver: receiverId,
      taskId: task.taskId,
      reason: verdict.reason,
    });
  }

  /**
   * Submits this continuation's task through the receiver's own connection,
   * so the call carries the workflow's binding. Refused unless the stream is
   * confirmed active: without a listener ClawConnect would run the task
   * ordinarily and publish nothing. Attempted at most once: the `submitting`
   * mark is durable before the request leaves, and a failure or timeout is
   * recorded unresolved, never retried.
   */
  async submitTask(args: {
    task: string;
    context?: string;
    [key: string]: unknown;
  }): Promise<string> {
    if (!this.client || !this.streamLive)
      throw new Error("the event stream is not active; refusing to submit");
    const { store, key, receiverId } = this.o;
    store.beginSubmission(key, receiverId);
    this.o.trace("submission_started", { receiver: receiverId });
    let taskId: string;
    try {
      const result = (await this.bounded(
        this.client.callTool({ name: "run_task", arguments: { agent: this.sub.agent, ...args } }),
        this.o.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS,
      )) as { isError?: boolean; structuredContent?: { taskId?: unknown } };
      const id = result.structuredContent?.taskId;
      if (result.isError || typeof id !== "string")
        throw new Error("run_task did not return a task id");
      taskId = id;
    } catch (err) {
      const reason = err instanceof CallTimeout ? "submission_timeout" : "submission_failed";
      store.failSubmission(key, reason, receiverId);
      this.o.trace("submission_unresolved", { receiver: receiverId, reason });
      throw err;
    }
    store.bindTask(key, taskId);
    this.o.trace("task_bound", { receiver: receiverId, taskId });
    await this.onTaskBound();
    return taskId;
  }

  /** Severs the stream abruptly (the server sees the request abort) and closes the client. */
  async disconnect(): Promise<void> {
    this.connection = undefined;
    this.abort?.abort();
    this.streamLive = false;
    await this.client?.close().catch(() => {});
    await this.loop?.catch(() => {});
  }

  private async onEvent(occurrence: OccurrenceInput) {
    this.o.trace("event_received", {
      receiver: this.o.receiverId,
      eventId: occurrence.eventId,
      taskId: occurrence.taskId,
      // The cursor is opaque producer state; the trace only needs to tell positions apart.
      cursorHash: occurrence.cursor
        ? createHash("sha256").update(occurrence.cursor).digest("hex").slice(0, 12)
        : null,
    });
    this.hit("before_inbox_commit");
    const inserted = this.o.store.commitOccurrence(this.o.key, this.o.receiverId, occurrence);
    this.o.trace(inserted ? "inbox_committed" : "inbox_duplicate", {
      receiver: this.o.receiverId,
      eventId: occurrence.eventId,
      taskId: occurrence.taskId,
    });
    this.hit("after_inbox_commit");
    await this.pump();
  }

  /** Task bound by the host after run_task answered. */
  async onTaskBound(): Promise<void> {
    await this.pump();
  }

  /** The host reports the thread went idle. */
  async onIdle(): Promise<void> {
    this.wakeIdleWaiters();
    await this.pump();
  }

  private idleWaiters: Array<(idle: boolean) => void> = [];

  private wakeIdleWaiters(): void {
    if (this.o.host.isIdle(this.sub.thread_id))
      for (const wake of this.idleWaiters.splice(0)) wake(true);
  }

  private cancelIdleWaiters(): void {
    for (const wake of this.idleWaiters.splice(0)) wake(false);
  }

  /** Resolves true once the host reports the thread idle, false at the bound or on close(). */
  private untilIdle(threadId: string, ms: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.o.host.isIdle(threadId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const wake = (idle: boolean) => {
        clearTimeout(timer);
        resolve(idle);
      };
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((w) => w !== wake);
        resolve(false);
      }, ms);
      this.idleWaiters.push(wake);
    });
  }

  /** The host reports a turn finished (`status` as the host gives it; absent means completed). */
  async onTurnCompleted(turnId: string, output: string, status = "completed"): Promise<void> {
    if (this.crashed) throw this.crashed;
    this.wakeIdleWaiters();
    this.settleTurn(this.sub.thread_id, turnId, output, status);
    await this.pump();
  }

  /**
   * The one settlement of a host-reported turn end, whichever arrived first:
   * the completion notification (onTurnCompleted) or the acceptance write
   * (pass(), from the host's completed-turn cache). Both carry the host's
   * status, so a failed turn is `failed` in either order.
   */
  private settleTurn(threadId: string, turnId: string, output: string, status: string): void {
    const failed = TERMINAL_FAILURE.has(status);
    const settled = this.o.store.settleTurn(
      threadId,
      turnId,
      failed ? { state: "failed", reason: `turn_${status}` } : { state: "completed", output },
    );
    if (!settled) return;
    if (failed) {
      this.o.trace("dispatch_failed", {
        receiver: this.o.receiverId,
        turnId,
        reason: `turn_${status}`,
      });
      return;
    }
    this.o.trace("dispatch_completed", { receiver: this.o.receiverId, turnId });
    this.hit("after_complete");
  }

  /** Serialized: a wake that lands mid-pass runs one more pass, never a concurrent one. */
  private async pump(): Promise<void> {
    if (this.crashed) throw this.crashed;
    if (this.closed) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    const work = (async () => {
      try {
        do {
          this.pumpAgain = false;
          if (this.closed) break;
          await this.pass();
        } while (this.pumpAgain && !this.closed);
      } finally {
        this.pumping = false;
      }
    })();
    this.pumpWork = work;
    try {
      await work;
    } finally {
      if (this.pumpWork === work) this.pumpWork = undefined;
    }
  }

  private async pass() {
    if (this.closed) return;
    const { store, host, receiverId } = this.o;
    const sub = this.sub;
    if (store.matchPending(this.o.key) > 0) {
      this.o.trace("task_matched", { receiver: receiverId, taskId: sub.task_id });
    }
    if (!host.isIdle(sub.thread_id)) return;
    store.markReady(sub.thread_id);
    for (const row of store.dispatches(sub.thread_id)) {
      if (this.closed) break;
      if (row.state !== "ready") continue;
      if (!host.isIdle(sub.thread_id)) break;
      const clientMessageId = randomUUID();
      if (!store.claim(row.threadId, row.taskId, receiverId, clientMessageId)) {
        this.o.trace("claim_lost", { receiver: receiverId, taskId: row.taskId });
        continue;
      }
      // Rule 6: `dispatching` and its clientMessageId are durable before the host hears anything.
      this.o.trace("dispatch_claimed", {
        receiver: receiverId,
        taskId: row.taskId,
        threadId: row.threadId,
      });
      this.hit("after_claim");
      this.o.trace("turn_start_requested", {
        receiver: receiverId,
        taskId: row.taskId,
        threadId: row.threadId,
      });
      let turnId: string;
      try {
        const accepted = this.startTurnBounded(
          row.threadId,
          this.promptFor(row, clientMessageId),
          clientMessageId,
        );
        if (this.o.crashAt === "turn_start_in_flight") {
          // Die with the RPC in the host's hands and its answer unseen.
          accepted.catch(() => {});
          await this.o.host.handedOff?.(clientMessageId);
          this.hit("turn_start_in_flight");
        }
        ({ turnId } = await accepted);
      } catch (err) {
        if (err instanceof ReceiverCrash) throw err;
        // The host may or may not have started a turn: uncertain, at once,
        // and never retried. The stream loop that called us keeps running.
        const reason = sanitizedReason(err);
        store.markUncertain(row.threadId, row.taskId, receiverId, reason);
        this.o.trace("dispatch_uncertain", { receiver: receiverId, taskId: row.taskId, reason });
        continue;
      }
      this.o.trace("turn_start_accepted", {
        receiver: receiverId,
        taskId: row.taskId,
        threadId: row.threadId,
        turnId,
      });
      this.hit("after_turn_start");
      store.accept(row.threadId, row.taskId, turnId);
      this.o.trace("dispatch_accepted", { receiver: receiverId, turnId });
      this.hit("after_accept");
      // The completion report may have overtaken the acceptance write.
      const known = host.completedTurns().find((t) => t.turnId === turnId);
      if (known) this.settleTurn(row.threadId, turnId, known.output, known.status);
    }
  }

  private startTurnBounded(
    threadId: string,
    text: string,
    clientMessageId: string,
  ): Promise<{ turnId: string }> {
    return this.bounded(
      this.o.host.startTurn(threadId, text, clientMessageId),
      this.o.startTurnTimeoutMs ?? DEFAULT_START_TURN_TIMEOUT_MS,
    );
  }

  private bounded<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CallTimeout()), ms);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelIdleWaiters();
    await this.disconnect();
    await this.startWork?.catch(() => {});
    await this.pumpWork?.catch(() => {});
    await this.reconciling?.catch(() => {});
  }
}
