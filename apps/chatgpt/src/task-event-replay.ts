import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { preserveUnreadableFile, type StoreDegradationSink } from "@clawconnect/core";

/**
 * The bounded replay journal behind one task-events partition: what a
 * reconnecting subscriber is owed since its cursor, and the only thing that
 * gives a cursor a meaning.
 *
 * Positions are publication sequence numbers, 1-based and gapless within an
 * incarnation (an `epoch`). A cursor names `(epoch, sequence)` and nothing
 * else; it means nothing to another partition, and nothing after the
 * partition's epoch is replaced (a quarantined snapshot, a revoked grant).
 *
 * With a `dir`, the journal is one atomically replaced JSON snapshot per
 * partition, and an occurrence is durable BEFORE it is delivered live: a
 * subscriber that missed it, across a producer restart, gets it on resume.
 * Without one, the same journal lives in memory and a restart starts a new
 * epoch, so every old cursor reads as truncated rather than silently fresh.
 *
 * Nothing private is stored: a hashed partition id, an epoch, positions,
 * times, and `taskId`/`eventId` pairs. The agent is derived from the
 * partition the hub already knows, never read back from disk.
 *
 * A `dir` has exactly ONE producer process at a time. The journal holds the
 * whole snapshot in memory and replaces the file wholesale on every commit,
 * with no lock and no compare-and-swap, so two processes writing the same
 * directory at once would each overwrite the other's occurrences and epoch —
 * silently invalidating cursors the other already issued. Restarting a
 * producer on the same directory is supported only when the old process has
 * exited first (non-overlapping lifetimes); running two concurrent writers
 * against one directory is unsupported in this pilot.
 */

export const EVENT_ID_PREFIX = "task.completed/";
const SNAPSHOT_VERSION = 1;
const EPOCH_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_TASK_ID = 256;
/** The largest epoch-millisecond a JS Date can represent; `toISOString()` throws past it. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** A commit time that survives `new Date(ms).toISOString()` on every delivery. */
const isTimestamp = (ms: unknown): ms is number =>
  typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_DATE_MS;

export interface ReplayEntry {
  sequence: number;
  /** Epoch milliseconds the occurrence was committed; survives restarts. */
  occurredAt: number;
  eventId: string;
  taskId: string;
}

export interface ReplaySnapshot {
  version: 1;
  /** Digest of the canonical (principal, agent) grant tuple. */
  partition: string;
  /** Random per partition incarnation; cursors from any other epoch are foreign. */
  epoch: string;
  /** Last sequence ever assigned in this epoch (0 before the first). */
  head: number;
  /** Last sequence evicted (0 when nothing was); every entry is > floor. */
  floor: number;
  entries: ReplayEntry[];
}

export interface ReplayLimits {
  maxEvents: number;
  maxAgeMs: number;
}

export interface ReplaySelection {
  /** The `active` cursor: where this delivery starts, so a crash mid-replay resumes before it. */
  cursor: string;
  truncated: boolean;
  events: ReplayEntry[];
  /** The last position this selection covers (the head when it was taken). */
  position: number;
}

export const partitionDigest = (principal: string, agent: string) =>
  createHash("sha256").update(JSON.stringify([principal, agent])).digest("hex");

const newEpoch = () => randomBytes(16).toString("base64url");

const isSeq = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Full-shape validation; returns the reason a snapshot is unusable, or the snapshot. */
export function validateSnapshot(raw: unknown, partition: string): ReplaySnapshot | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "snapshot is not an object";
  const s = raw as Record<string, unknown>;
  const keys = Object.keys(s).sort().join(",");
  if (keys !== "entries,epoch,floor,head,partition,version") return "unexpected snapshot fields";
  if (s.version !== SNAPSHOT_VERSION) return "unsupported snapshot version";
  if (s.partition !== partition) return "snapshot belongs to another partition";
  if (typeof s.epoch !== "string" || !EPOCH_RE.test(s.epoch)) return "malformed epoch";
  if (!isSeq(s.head) || !isSeq(s.floor) || s.floor > s.head) return "malformed head/floor";
  if (!Array.isArray(s.entries)) return "entries is not an array";
  if (s.entries.length !== s.head - s.floor) return "entries do not cover floor..head";
  for (const [i, e] of (s.entries as unknown[]).entries()) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return `entry ${i} is not an object`;
    const entry = e as Record<string, unknown>;
    if (Object.keys(entry).sort().join(",") !== "eventId,occurredAt,sequence,taskId") {
      return `entry ${i} has unexpected fields`;
    }
    if (entry.sequence !== s.floor + i + 1) return `entry ${i} breaks sequence continuity`;
    if (!isTimestamp(entry.occurredAt)) return `entry ${i} has an invalid timestamp`;
    if (typeof entry.taskId !== "string" || entry.taskId.length === 0 || entry.taskId.length > MAX_TASK_ID) {
      return `entry ${i} has an invalid taskId`;
    }
    if (entry.eventId !== `${EVENT_ID_PREFIX}${entry.taskId}`) return `entry ${i} eventId does not name its task`;
  }
  return s as unknown as ReplaySnapshot;
}

export class ReplayJournal {
  /** Writes are refused: the previous snapshot could not be preserved, or never persisted. */
  blocked = false;
  /** The file on disk is an unreadable snapshot that could not be moved aside; never overwrite it in place. */
  private unpreserved = false;
  private state: ReplaySnapshot;
  private readonly file?: string;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    readonly partition: string,
    private readonly limits: ReplayLimits,
    options: {
      dir?: string;
      onDegraded?: StoreDegradationSink;
      now?: () => number;
      syncDir?: (file: string) => Promise<void>;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.onDegraded = options.onDegraded;
    this.syncDir = options.syncDir ?? syncDirectory;
    this.state = this.fresh();
    if (!options.dir) return;
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    this.file = join(options.dir, `${partition}.json`);
    this.state = this.load(this.file);
  }

  private readonly now: () => number;
  private readonly onDegraded?: StoreDegradationSink;
  private syncDir: (file: string) => Promise<void>;

  get epoch(): string {
    return this.state.epoch;
  }
  get head(): number {
    return this.state.head;
  }
  get floor(): number {
    return this.state.floor;
  }

  cursorOf(sequence: number): string {
    return `${this.state.epoch}.${sequence}`;
  }

  /** The sequence a cursor names in THIS epoch, or undefined for any cursor that is not ours. */
  sequenceOf(cursor: string): number | undefined {
    const dot = cursor.lastIndexOf(".");
    if (dot <= 0 || cursor.slice(0, dot) !== this.state.epoch) return undefined;
    const digits = cursor.slice(dot + 1);
    if (!/^(0|[1-9]\d{0,15})$/.test(digits)) return undefined;
    const sequence = Number(digits);
    return Number.isSafeInteger(sequence) ? sequence : undefined;
  }

  private fresh(): ReplaySnapshot {
    return { version: 1, partition: this.partition, epoch: newEpoch(), head: 0, floor: 0, entries: [] };
  }

  private load(file: string): ReplaySnapshot {
    if (existsSync(file)) {
      let reason: string;
      try {
        const checked = validateSnapshot(JSON.parse(readFileSync(file, "utf8")), this.partition);
        if (typeof checked !== "string") {
          this.prune(checked);
          return checked;
        }
        reason = checked;
      } catch (err) {
        reason = (err as Error).message;
      }
      // Never overwrite what could not be read: move it aside first, and if
      // even that fails, refuse every write to this partition.
      if (preserveUnreadableFile(file, "event-replay", reason, this.onDegraded, this.now())) {
        this.blocked = true;
        this.unpreserved = true;
        return this.fresh();
      }
    }
    // The epoch is durable before any cursor naming it is served.
    const initial = this.fresh();
    try {
      writeSnapshotSync(file, initial);
    } catch (err) {
      this.blocked = true;
      this.degraded(`could not persist a new replay epoch at ${file}: ${(err as Error).message}`);
    }
    return initial;
  }

  private degraded(message: string): void {
    console.error(`[event-replay-store] ${message}`);
    this.onDegraded?.({ kind: "event-replay", filePath: this.file ?? "", message, at: this.now() });
  }

  /** Drops what the limits no longer keep, raising the floor. */
  private prune(state: ReplaySnapshot = this.state): void {
    const cutoff = this.now() - this.limits.maxAgeMs;
    let drop = 0;
    while (
      drop < state.entries.length &&
      (state.entries.length - drop > this.limits.maxEvents || state.entries[drop]!.occurredAt < cutoff)
    ) {
      drop += 1;
    }
    if (drop === 0) return;
    state.floor = state.entries[drop - 1]!.sequence;
    state.entries = state.entries.slice(drop);
  }

  /** Runs `work` after every earlier write to this partition has settled. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => {});
    return run;
  }

  /**
   * Commits one occurrence: durable on disk (when there is a dir) before the
   * returned promise resolves, and only then visible to readers. A failed
   * write leaves both the file and the in-memory journal as they were.
   * Re-committing an eventId still retained returns the original entry.
   */
  append(taskId: string, then?: (entry: ReplayEntry) => Promise<void>): Promise<ReplayEntry> {
    return this.serialize(async () => {
      if (this.blocked) throw new Error("task-event replay store is refusing writes (see degradedStores)");
      const eventId = `${EVENT_ID_PREFIX}${taskId}`;
      const existing = this.state.entries.find((e) => e.eventId === eventId);
      if (existing) return existing;
      const entry: ReplayEntry = { sequence: this.state.head + 1, occurredAt: this.now(), eventId, taskId };
      const next: ReplaySnapshot = { ...this.state, head: entry.sequence, entries: [...this.state.entries, entry] };
      this.prune(next);
      if (this.file) {
        try {
          await writeSnapshot(this.file, next, this.syncDir);
        } catch (err) {
          this.degraded(`could not persist replay snapshot at ${this.file}: ${(err as Error).message}`);
          throw err;
        }
      }
      this.state = next;
      await then?.(entry);
      return entry;
    });
  }

  /**
   * Replaces the incarnation: a new epoch with no history, durable before it
   * resolves, so no cursor issued before it can reopen anything after it.
   *
   * A blocked journal is NOT exempt: the replacement is exactly the write
   * that must land, or the old snapshot (and every cursor into it) survives
   * the next load. An unreadable snapshot still in place is moved aside
   * first, never overwritten. Any failure is reported and rethrown with the
   * in-memory journal unchanged, so the caller can retry; success clears
   * `blocked`, since the file now holds exactly what memory does.
   */
  invalidate(): Promise<void> {
    return this.serialize(async () => {
      const next = this.fresh();
      const file = this.file;
      if (file) {
        if (this.unpreserved && existsSync(file)) {
          // Reports its own degradation; true means the file is still in place.
          if (preserveUnreadableFile(file, "event-replay", "still unreadable when its epoch was replaced", this.onDegraded, this.now())) {
            throw new Error(`could not move the unreadable replay snapshot at ${file} aside; the epoch was not replaced`);
          }
        }
        this.unpreserved = false;
        try {
          await writeSnapshot(file, next, this.syncDir);
        } catch (err) {
          this.degraded(`could not persist a replacement replay epoch at ${file}: ${(err as Error).message}`);
          throw err;
        }
      }
      this.state = next;
      this.blocked = false;
    });
  }

  /**
   * What a subscriber resuming from `from` is owed, read at one instant.
   *
   *   null                          → nothing historical: start at `nullStart`
   *   a retained position ≥ floor   → everything after it, truncated: false
   *   below the floor               → truncated: true, then the retained suffix
   *   foreign/malformed/future/old  → truncated: true, then this partition's retained suffix
   *   `maxAgeMs` excludes something → truncated: true, then what is young enough
   */
  select(from: string | null, options: { nullStart: number; maxAgeMs?: number }): ReplaySelection {
    this.prune();
    const { head, floor, entries } = this.state;
    let start: number;
    let truncated = false;
    if (from === null) {
      start = Math.max(Math.min(options.nullStart, head), floor);
      truncated = options.nullStart < floor;
    } else {
      const sequence = this.sequenceOf(from);
      if (sequence === undefined || sequence > head || sequence < floor) {
        start = floor;
        truncated = true;
      } else {
        start = sequence;
      }
    }
    let events = entries.filter((e) => e.sequence > start);
    if (options.maxAgeMs !== undefined) {
      const cutoff = this.now() - options.maxAgeMs;
      const young = events.filter((e) => e.occurredAt >= cutoff);
      if (young.length < events.length) truncated = true;
      events = young;
    }
    const first = events[0];
    return {
      cursor: this.cursorOf(first ? first.sequence - 1 : head),
      truncated,
      events,
      position: head,
    };
  }

  /**
   * Every occurrence strictly between two positions, for closing a hole in
   * live delivery — or undefined when ANY of them is no longer retained
   * (evicted by count or by age), so the hole cannot be closed and the
   * caller must not advance past `after`. Limits are applied first, exactly
   * as a resuming `select` would apply them.
   */
  between(after: number, before: number): ReplayEntry[] | undefined {
    this.prune();
    // Retained entries are exactly floor+1..head, so a full count IS full coverage.
    const missing = this.state.entries.filter((e) => e.sequence > after && e.sequence < before);
    return missing.length === Math.max(0, before - after - 1) ? missing : undefined;
  }
}

function snapshotBytes(snapshot: ReplaySnapshot): string {
  return `${JSON.stringify(snapshot)}\n`;
}

function tempName(file: string): string {
  return `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
}

/** 0600 temp file, fsync, atomic rename, then the directory where that is supported. */
async function writeSnapshot(
  file: string,
  snapshot: ReplaySnapshot,
  dirSync: (file: string) => Promise<void> = syncDirectory,
): Promise<void> {
  const temp = tempName(file);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(snapshotBytes(snapshot));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
  await dirSync(file);
}

/** Codes indicating the OS/filesystem does not support fsync on a directory fd. */
const UNSUPPORTED_DIR_SYNC_CODES = new Set(["EINVAL", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EROFS", "EBADF"]);

function isUnsupportedDirSync(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && UNSUPPORTED_DIR_SYNC_CODES.has(code);
}

function writeSnapshotSync(file: string, snapshot: ReplaySnapshot): void {
  const temp = tempName(file);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, snapshotBytes(snapshot));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {}
    throw err;
  }
  try {
    const dirFd = openSync(join(file, ".."), "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch (err) {
    if (!isUnsupportedDirSync(err)) throw err;
  }
}

async function syncDirectory(file: string): Promise<void> {
  try {
    const dir = await open(join(file, ".."), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch (err) {
    // Only tolerate platforms/filesystems where directory fsync is unsupported;
    // genuine I/O failures (e.g. EIO) must propagate so durability is never faked.
    if (!isUnsupportedDirSync(err)) throw err;
  }
}
