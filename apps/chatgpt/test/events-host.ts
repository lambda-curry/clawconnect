import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import type { EventSubscription } from "@modelcontextprotocol/client/ext/events";

/**
 * The host side of the events pilot: a durable receiver that turns one
 * `task.completed` occurrence into exactly one continuation turn on an idle
 * agent thread, and survives being killed at any point in between.
 *
 * Everything that must survive a crash lives in SQLite (WAL, synchronous
 * FULL), in three tables:
 *
 *   subscriptions — the intended continuation, registered BEFORE run_task:
 *                   which thread to wake, with which nonce, for which task
 *                   (bound once run_task answers), and the persisted cursor.
 *   inbox         — one row per (subscription, eventId); the unique key is
 *                   what makes a redelivered occurrence a no-op.
 *   dispatches    — one row per (thread, task); its state machine is the
 *                   at-most-once guard on the external turn/start:
 *                   received → ready → dispatching → accepted → completed,
 *                   or `uncertain` when a crash leaves the outcome unknown.
 *
 * Work happens only in reaction to something: an event arriving, a task
 * being bound, the thread going idle, a turn completing — plus ONE pass over
 * durable pending rows at startup. The only timer in this file bounds a
 * single host.startTurn call; nothing here polls.
 */

export type DispatchState =
  | "received"
  | "ready"
  | "dispatching"
  | "accepted"
  | "completed"
  | "uncertain";

export const CRASH_POINTS = [
  "before_inbox_commit",
  "after_inbox_commit",
  "after_claim",
  "after_turn_start",
  "after_accept",
  "after_complete",
] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

export interface DispatchRow {
  threadId: string;
  taskId: string;
  nonce: string;
  state: DispatchState;
  claimedBy: string | null;
  turnId: string | null;
  output: string | null;
  reason: string | null;
}

export interface OccurrenceInput {
  eventId: string;
  cursor: string | null;
  taskId: string;
  timestamp: string;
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
        nonce TEXT NOT NULL,
        task_id TEXT,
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
        nonce TEXT NOT NULL,
        state TEXT NOT NULL,
        claimed_by TEXT,
        turn_id TEXT,
        output TEXT,
        reason TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, task_id)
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

  /** Rule 1: the continuation exists before the task does. Idempotent. */
  registerContinuation(input: { key: string; agent: string; threadId: string; nonce?: string }) {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO subscriptions (key, agent, thread_id, nonce) VALUES (?, ?, ?, ?)",
      )
      .run(input.key, input.agent, input.threadId, input.nonce ?? randomUUID().slice(0, 8));
    return this.subscription(input.key)!;
  }

  subscription(key: string) {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE key = ?").get(key) as
      | {
          key: string;
          agent: string;
          thread_id: string;
          nonce: string;
          task_id: string | null;
          cursor: string | null;
          gap_cursor: string | null;
          gaps: number;
        }
      | undefined;
    return row;
  }

  /** Binds the run_task answer. A second, different taskId is a bug, not an update. */
  bindTask(key: string, taskId: string) {
    this.immediate(() => {
      const row = this.subscription(key);
      if (!row) throw new Error(`no continuation registered for ${key}`);
      if (row.task_id && row.task_id !== taskId) {
        throw new Error(`continuation ${key} is already bound to another task`);
      }
      this.db.prepare("UPDATE subscriptions SET task_id = ? WHERE key = ?").run(taskId, key);
    });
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
        .prepare("SELECT event_id FROM inbox WHERE subscription_key = ? AND task_id = ? AND state = 'unmatched'")
        .all(key, sub.task_id) as Array<{ event_id: string }>;
      for (const row of pending) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO dispatches (thread_id, task_id, nonce, state, updated_at)
             VALUES (?, ?, ?, 'received', ?)`,
          )
          .run(sub.thread_id, sub.task_id, sub.nonce, Date.now());
        this.db
          .prepare("UPDATE inbox SET state = 'matched' WHERE subscription_key = ? AND event_id = ?")
          .run(key, row.event_id);
      }
      return pending.length;
    });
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
   * Rule 5: one conditional UPDATE is the claim. SQLite serializes writers,
   * so of any number of receivers racing on the same row exactly one sees
   * `changes === 1`; the others see 0 and stand down. A thread with a turn
   * already dispatching or accepted is busy, whatever its idle report said.
   */
  claim(threadId: string, taskId: string, receiverId: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE dispatches SET state = 'dispatching', claimed_by = ?, updated_at = ?
             WHERE thread_id = ? AND task_id = ? AND state = 'ready'
               AND NOT EXISTS (
                 SELECT 1 FROM dispatches busy
                 WHERE busy.thread_id = ? AND busy.state IN ('dispatching', 'accepted')
               )`,
          )
          .run(receiverId, Date.now(), threadId, taskId, threadId).changes,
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

  complete(threadId: string, turnId: string, output: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            "UPDATE dispatches SET state = 'completed', output = ?, updated_at = ? WHERE thread_id = ? AND turn_id = ? AND state = 'accepted'",
          )
          .run(output, Date.now(), threadId, turnId).changes,
      ) === 1
    );
  }

  /**
   * Rule 9: a dispatch THIS receiver claimed in a previous life and never saw
   * accepted is unknowable — turn/start may or may not have reached the host.
   * It is marked `uncertain` and never retried; at-most-once means accepting
   * that window rather than doubling the wake inside it.
   */
  markOwnDispatchingUncertain(receiverId: string): DispatchRow[] {
    return this.immediate(() => {
      const rows = this.dispatches().filter(
        (r) => r.state === "dispatching" && r.claimedBy === receiverId,
      );
      this.db
        .prepare(
          "UPDATE dispatches SET state = 'uncertain', reason = 'receiver_restart', updated_at = ? WHERE state = 'dispatching' AND claimed_by = ?",
        )
        .run(Date.now(), receiverId);
      return rows;
    });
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
      nonce: r.nonce!,
      state: r.state as DispatchState,
      claimedBy: r.claimed_by,
      turnId: r.turn_id,
      output: r.output,
      reason: r.reason,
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
  startTurn(threadId: string, text: string): Promise<{ turnId: string }>;
  /** Turn outcomes the host already knows, for a receiver catching up after a restart. */
  completedTurns(): Array<{ threadId: string; turnId: string; output: string }>;
}

export type TraceFn = (phase: string, data?: Record<string, unknown>) => void;

export interface ReceiverOptions {
  store: ContinuationStore;
  receiverId: string;
  key: string;
  /** The MCP endpoint, already scoped (`?agent=`). */
  url: string;
  token: string;
  host: HostPort;
  trace: TraceFn;
  crashAt?: CrashPoint;
  /** What a crash does: a real process kills itself; an in-process test throws. */
  crash?: (point: CrashPoint) => never;
  fetch?: typeof fetch;
  /** How long one host.startTurn may take before its outcome is declared unknown. */
  startTurnTimeoutMs?: number;
}

const DEFAULT_START_TURN_TIMEOUT_MS = 60_000;

/** A failure's class only — host error text can carry paths or prompt text. */
function sanitizedReason(err: unknown): string {
  if (err instanceof StartTurnTimeout) return "start_turn_timeout";
  return `start_turn_rejected:${err instanceof Error ? err.name : typeof err}`;
}

class StartTurnTimeout extends Error {
  constructor() {
    super("host.startTurn did not answer in time");
    this.name = "StartTurnTimeout";
  }
}

export class ReceiverCrash extends Error {
  constructor(readonly point: CrashPoint) {
    super(`receiver crashed at ${point}`);
  }
}

export const continuationPrompt = (nonce: string) =>
  `Reply with exactly CONTINUED-${nonce} and nothing else.`;

export class Receiver {
  private client?: Client;
  private subscription?: EventSubscription;
  private abort?: AbortController;
  private loop?: Promise<void>;
  private pumping = false;
  private pumpAgain = false;
  private crashed?: ReceiverCrash;
  readonly done: Promise<void>;
  private finish!: () => void;

  constructor(private readonly o: ReceiverOptions) {
    this.done = new Promise((resolve) => (this.finish = resolve));
  }

  private get sub() {
    return this.o.store.subscription(this.o.key)!;
  }

  private hit(point: CrashPoint) {
    if (this.o.crashAt !== point) return;
    this.o.trace("receiver_crash", { point, receiver: this.o.receiverId });
    if (this.o.crash) this.o.crash(point);
    this.crashed = new ReceiverCrash(point);
    throw this.crashed;
  }

  /** Rule 8: one pass over durable state, then everything is event-driven. */
  async start(): Promise<void> {
    const uncertain = this.o.store.markOwnDispatchingUncertain(this.o.receiverId);
    for (const row of uncertain) {
      this.o.trace("dispatch_uncertain", { receiver: this.o.receiverId, taskId: row.taskId, reason: "receiver_restart" });
    }
    for (const done of this.o.host.completedTurns()) {
      if (this.o.store.complete(done.threadId, done.turnId, done.output)) {
        this.o.trace("dispatch_completed", { turnId: done.turnId, recovered: true });
      }
    }
    this.o.trace("receiver_started", {
      receiver: this.o.receiverId,
      pending: this.o.store.dispatches(this.sub.thread_id).map((d) => d.state),
    });
    await this.pump();
    await this.connect();
  }

  /** Opens the push stream from the persisted cursor. */
  async connect(): Promise<void> {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    const baseFetch = this.o.fetch ?? fetch;
    const transport = new StreamableHTTPClientTransport(new URL(this.o.url), {
      fetch: (input, init) =>
        baseFetch(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        }),
      requestInit: { headers: { Authorization: `Bearer ${this.o.token}` } },
    });
    const events = new EventsClientExtension();
    this.client = new Client(
      { name: `receiver-${this.o.receiverId}`, version: "0.0.0" },
      {
        capabilities: {},
        versionNegotiation: { mode: { pin: "2026-07-28" } },
        extensions: [events],
      },
    );
    await this.client.connect(transport);
    const from = this.sub.cursor;
    this.subscription = await events.subscribe<{ taskId: string; agent: string; status: string }>({
      name: "task.completed",
      arguments: { agent: this.sub.agent },
      delivery: "push",
      cursor: from,
      onGap: (cursor) => {
        this.o.store.recordGap(this.o.key, cursor);
        this.o.trace("replay_gap", { receiver: this.o.receiverId });
      },
    });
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
        this.finish();
      }
    })();
  }

  /** Severs the stream abruptly (the server sees the request abort) and closes the client. */
  async disconnect(): Promise<void> {
    this.abort?.abort();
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
    await this.pump();
  }

  /** The host reports a turn finished. */
  async onTurnCompleted(turnId: string, output: string): Promise<void> {
    if (this.crashed) throw this.crashed;
    if (this.o.store.complete(this.sub.thread_id, turnId, output)) {
      this.o.trace("dispatch_completed", { receiver: this.o.receiverId, turnId });
      this.hit("after_complete");
    }
    await this.pump();
  }

  /** Serialized: a wake that lands mid-pass runs one more pass, never a concurrent one. */
  private async pump(): Promise<void> {
    if (this.crashed) throw this.crashed;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        await this.pass();
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  private async pass() {
    const { store, host, receiverId } = this.o;
    const sub = this.sub;
    if (store.matchPending(this.o.key) > 0) {
      this.o.trace("task_matched", { receiver: receiverId, taskId: sub.task_id });
    }
    if (!host.isIdle(sub.thread_id)) return;
    store.markReady(sub.thread_id);
    for (const row of store.dispatches(sub.thread_id)) {
      if (row.state !== "ready") continue;
      if (!store.claim(row.threadId, row.taskId, receiverId)) {
        this.o.trace("claim_lost", { receiver: receiverId, taskId: row.taskId });
        continue;
      }
      // Rule 6: `dispatching` is durable before the host hears anything.
      this.o.trace("dispatch_claimed", { receiver: receiverId, taskId: row.taskId, threadId: row.threadId });
      this.hit("after_claim");
      this.o.trace("turn_start_requested", { receiver: receiverId, taskId: row.taskId, threadId: row.threadId });
      let turnId: string;
      try {
        ({ turnId } = await this.startTurnBounded(row.threadId, continuationPrompt(row.nonce)));
      } catch (err) {
        // The host may or may not have started a turn: uncertain, at once,
        // and never retried. The stream loop that called us keeps running.
        const reason = sanitizedReason(err);
        store.markUncertain(row.threadId, row.taskId, receiverId, reason);
        this.o.trace("dispatch_uncertain", { receiver: receiverId, taskId: row.taskId, reason });
        continue;
      }
      this.o.trace("turn_start_accepted", { receiver: receiverId, taskId: row.taskId, threadId: row.threadId, turnId });
      this.hit("after_turn_start");
      store.accept(row.threadId, row.taskId, turnId);
      this.o.trace("dispatch_accepted", { receiver: receiverId, turnId });
      this.hit("after_accept");
      // The completion report may have overtaken the acceptance write.
      const known = host.completedTurns().find((t) => t.turnId === turnId);
      if (known && store.complete(row.threadId, turnId, known.output)) {
        this.o.trace("dispatch_completed", { receiver: receiverId, turnId });
        this.hit("after_complete");
      }
    }
  }

  private startTurnBounded(threadId: string, text: string): Promise<{ turnId: string }> {
    const ms = this.o.startTurnTimeoutMs ?? DEFAULT_START_TURN_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StartTurnTimeout()), ms);
    });
    return Promise.race([this.o.host.startTurn(threadId, text), timeout]).finally(() =>
      clearTimeout(timer),
    );
  }

  async close(): Promise<void> {
    await this.disconnect();
  }
}
