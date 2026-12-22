import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { StoreDegradation } from "@clawconnect/core";
import { partitionDigest, ReplayJournal, validateSnapshot } from "./task-event-replay.ts";

/**
 * The cursor contract and the durability/corruption rules of one partition's
 * replay journal, on its own. task-events.test.ts drives the same journal
 * through the real SDK stream.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "clawconnect-replay-"));
  dirs.push(dir);
  return dir;
};

const ALICE = partitionDigest("alice", "alpha");
const BOB = partitionDigest("bob", "alpha");
const LIMITS = { maxEvents: 3, maxAgeMs: 60_000 };

function journal(opts: { dir?: string; now?: () => number; limits?: typeof LIMITS; partition?: string; degraded?: StoreDegradation[] } = {}) {
  return new ReplayJournal(opts.partition ?? ALICE, opts.limits ?? LIMITS, {
    ...(opts.dir ? { dir: opts.dir } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.degraded ? { onDegraded: (d: StoreDegradation) => opts.degraded!.push(d) } : {}),
  });
}

const tasks = (sel: { events: Array<{ taskId: string }> }) => sel.events.map((e) => e.taskId);

describe("replay journal — cursor contract", () => {
  it("null starts at the given head with no history", async () => {
    const j = journal();
    await j.append("t1");
    const sel = j.select(null, { nullStart: j.head });
    expect(sel).toMatchObject({ truncated: false, events: [], cursor: j.cursorOf(1), position: 1 });
  });

  it("null delivers what was committed after the request arrived", async () => {
    const j = journal();
    const nullStart = j.head;
    await j.append("t1");
    const sel = j.select(null, { nullStart });
    expect(tasks(sel)).toEqual(["t1"]);
    expect(sel).toMatchObject({ truncated: false, cursor: j.cursorOf(0) });
  });

  it("a retained position gets strictly later events, in order", async () => {
    const j = journal();
    for (const t of ["t1", "t2", "t3"]) await j.append(t);
    const sel = j.select(j.cursorOf(1), { nullStart: j.head });
    expect(tasks(sel)).toEqual(["t2", "t3"]);
    expect(sel.truncated).toBe(false);
    expect(sel.cursor).toBe(j.cursorOf(1));
  });

  it("the head gets nothing and is not truncated", async () => {
    const j = journal();
    await j.append("t1");
    expect(j.select(j.cursorOf(1), { nullStart: 0 })).toMatchObject({ truncated: false, events: [] });
  });

  it("count eviction: below the floor is truncated, the exact floor is not", async () => {
    const j = journal();
    for (const t of ["t1", "t2", "t3", "t4", "t5"]) await j.append(t);
    expect(j.floor).toBe(2);
    const below = j.select(j.cursorOf(1), { nullStart: j.head });
    expect(below.truncated).toBe(true);
    expect(tasks(below)).toEqual(["t3", "t4", "t5"]);
    const atFloor = j.select(j.cursorOf(2), { nullStart: j.head });
    expect(atFloor.truncated).toBe(false);
    expect(tasks(atFloor)).toEqual(["t3", "t4", "t5"]);
  });

  it("age eviction raises the floor; a cursor behind it is truncated", async () => {
    let now = 1_000_000;
    const j = journal({ now: () => now, limits: { maxEvents: 100, maxAgeMs: 1_000 } });
    await j.append("old");
    now += 2_000;
    await j.append("new");
    expect(j.floor).toBe(1);
    const sel = j.select(j.cursorOf(0), { nullStart: j.head });
    expect(sel.truncated).toBe(true);
    expect(tasks(sel)).toEqual(["new"]);
    expect(j.select(j.cursorOf(1), { nullStart: j.head }).truncated).toBe(false);
  });

  it("a client maxAgeMs that excludes intervening events is truncated, then the eligible suffix", async () => {
    let now = 1_000_000;
    const j = journal({ now: () => now });
    await j.append("t1");
    now += 5_000;
    await j.append("t2");
    const sel = j.select(j.cursorOf(0), { nullStart: j.head, maxAgeMs: 1_000 });
    expect(sel.truncated).toBe(true);
    expect(tasks(sel)).toEqual(["t2"]);
    expect(sel.cursor).toBe(j.cursorOf(1));
  });

  it.each([
    ["foreign epoch", () => "AAAAAAAAAAAAAAAAAAAAAA.1"],
    ["malformed", () => "not-a-cursor"],
    ["non-canonical digits", (j: ReplayJournal) => `${j.epoch}.01`],
    ["future", (j: ReplayJournal) => j.cursorOf(99)],
  ])("a %s cursor is truncated and gets only this partition's retained suffix", async (_label, make) => {
    const j = journal();
    await j.append("t1");
    await j.append("t2");
    const sel = j.select(make(j), { nullStart: j.head });
    expect(sel.truncated).toBe(true);
    expect(tasks(sel)).toEqual(["t1", "t2"]);
  });

  it("another partition's cursor is foreign to this one", async () => {
    const a = journal();
    const b = journal({ partition: BOB });
    await a.append("alice-task");
    await b.append("bob-task");
    const sel = b.select(a.cursorOf(1), { nullStart: b.head });
    expect(sel.truncated).toBe(true);
    expect(tasks(sel)).toEqual(["bob-task"]);
  });

  it("invalidate replaces the epoch: earlier cursors are foreign and history is gone", async () => {
    const j = journal();
    await j.append("t1");
    const before = j.cursorOf(1);
    await j.invalidate();
    const sel = j.select(before, { nullStart: j.head });
    expect(sel.truncated).toBe(true);
    expect(sel.events).toEqual([]);
  });

  it("between() fills a hole only when every position in it is still retained", async () => {
    let now = 1_000_000;
    const j = journal({ now: () => now, limits: { maxEvents: 2, maxAgeMs: 1_000 } });
    for (const t of ["t1", "t2", "t3"]) await j.append(t);
    // Count eviction took t1: a hole starting before it cannot be closed.
    expect(j.between(0, 3)).toBeUndefined();
    expect(j.between(1, 3)?.map((e) => e.taskId)).toEqual(["t2"]);
    expect(j.between(2, 3)).toEqual([]);
    // Age eviction takes t2 at the next read, not only at the next append.
    now += 2_000;
    expect(j.between(1, 3)).toBeUndefined();
    // The live occurrence itself aging out leaves nothing missing before it.
    expect(j.between(2, 3)).toEqual([]);
  });

  it("a suppressed position is skipped by between() and select(), never read as a gap, even once evicted", async () => {
    const j = journal({ limits: { maxEvents: 2, maxAgeMs: 60_000 } });
    for (const t of ["t1", "t2"]) await j.append(t);
    j.suppress(1);
    // The hole before t2 is closed by skipping t1, not by delivering it.
    expect(j.between(0, 2)).toEqual([]);
    expect(j.between(0, 3)?.map((e) => e.taskId)).toEqual(["t2"]);
    expect(j.select(j.cursorOf(0), { nullStart: 0 })).toMatchObject({ truncated: false, cursor: j.cursorOf(1) });
    expect(tasks(j.select(j.cursorOf(0), { nullStart: 0 }))).toEqual(["t2"]);
    expect(tasks(j.select(null, { nullStart: 0 }))).toEqual(["t2"]);
    // Count eviction takes t1; it is still covered rather than owed.
    await j.append("task-3");
    expect(j.floor).toBe(1);
    expect(j.between(0, 3)?.map((e) => e.taskId)).toEqual(["t2"]);
    // Evicting ONLY a suppressed occurrence does not truncate a resuming cursor.
    expect(j.select(j.cursorOf(0), { nullStart: 0 })).toMatchObject({
      truncated: false,
      events: [
        expect.objectContaining({ taskId: "t2" }),
        expect.objectContaining({ taskId: "task-3" }),
      ],
    });
    expect(j.select(null, { nullStart: 0 })).toMatchObject({ truncated: false });
    // An unsuppressed eviction is still a gap and still truncates.
    await j.append("t4");
    expect(j.between(0, 4)).toBeUndefined();
    expect(j.select(j.cursorOf(0), { nullStart: 0 }).truncated).toBe(true);
    // A replacement epoch forgets every suppression.
    await j.invalidate();
    await j.append("t5");
    expect(tasks(j.select(j.cursorOf(0), { nullStart: 0 }))).toEqual(["t5"]);
  });

  it("consecutive suppressed evictions beyond maxEvents stay covered without false gaps or truncation", async () => {
    const j = journal({ limits: { maxEvents: 1, maxAgeMs: 60_000 } });
    await j.append("t1");
    j.suppress(1);
    await j.append("t2");
    j.suppress(2);
    await j.append("task-3");
    expect(j.floor).toBe(2);
    // Both evicted positions (1 and 2) were suppressed: no gap and no truncation.
    expect(j.between(0, 3)).toEqual([]);
    const sel = j.select(j.cursorOf(0), { nullStart: 0 });
    expect(sel.truncated).toBe(false);
    expect(tasks(sel)).toEqual(["task-3"]);
  });

  it("a suppressed position is withheld from a maxAgeMs selection without marking it truncated", async () => {
    let now = 1_000_000;
    const j = journal({ now: () => now });
    await j.append("t1");
    now += 500;
    await j.append("t2");
    j.suppress(1);
    expect(j.select(j.cursorOf(0), { nullStart: 0, maxAgeMs: 10_000 })).toMatchObject({ truncated: false });
    expect(tasks(j.select(j.cursorOf(0), { nullStart: 0, maxAgeMs: 10_000 }))).toEqual(["t2"]);
  });

  it("re-committing a retained eventId returns the original entry", async () => {
    const j = journal();
    const first = await j.append("t1");
    expect(await j.append("t1")).toEqual(first);
    expect(j.head).toBe(1);
  });
});

describe("replay journal — durability", () => {
  it("a snapshot survives a restart with its epoch, positions, and original times", async () => {
    const dir = scratch();
    let now = 5_000_000;
    const a = journal({ dir, now: () => now });
    await a.append("t1");
    await a.append("t2");
    now += 10_000;
    const b = journal({ dir, now: () => now });
    expect(b.epoch).toBe(a.epoch);
    const sel = b.select(a.cursorOf(1), { nullStart: b.head });
    expect(sel.truncated).toBe(false);
    expect(sel.events).toEqual([expect.objectContaining({ taskId: "t2", occurredAt: 5_000_000, sequence: 2 })]);
  });

  it("persists the initial epoch before serving a cursor, 0600, with nothing but ids and positions", async () => {
    const dir = scratch();
    const a = journal({ dir });
    const file = join(dir, `${ALICE}.json`);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(journal({ dir }).epoch).toBe(a.epoch);
    await a.append("t1");
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain("alice");
    expect(raw).not.toContain("alpha");
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["entries", "epoch", "floor", "head", "partition", "version"]);
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("applies the limits on load", async () => {
    const dir = scratch();
    let now = 1_000_000;
    const a = journal({ dir, now: () => now, limits: { maxEvents: 10, maxAgeMs: 1_000 } });
    await a.append("t1");
    now += 5_000;
    const b = journal({ dir, now: () => now, limits: { maxEvents: 10, maxAgeMs: 1_000 } });
    expect(b.floor).toBe(1);
    expect(b.select(a.cursorOf(0), { nullStart: b.head }).truncated).toBe(true);
  });

  it("a failed invalidation is reported and rethrown with nothing changed; a retry lands the new epoch", async () => {
    const dir = scratch();
    const degraded: StoreDegradation[] = [];
    const j = journal({ dir, degraded });
    await j.append("t1");
    const before = j.cursorOf(0);
    const epoch = j.epoch;
    chmodSync(dir, 0o500);
    await expect(j.invalidate()).rejects.toMatchObject({ code: "EACCES" });
    expect(degraded).toEqual([expect.objectContaining({ kind: "event-replay", message: expect.stringContaining("replacement replay epoch") })]);
    expect(j.epoch).toBe(epoch);
    chmodSync(dir, 0o700);
    await j.invalidate();
    expect(j.epoch).not.toBe(epoch);
    const reopened = journal({ dir });
    expect(reopened.epoch).toBe(j.epoch);
    expect(reopened.select(before, { nullStart: reopened.head })).toMatchObject({ truncated: true, events: [] });
  });

  it("a blocked journal still persists its replacement epoch, moving the unreadable snapshot aside first", async () => {
    const dir = scratch();
    const file = join(dir, `${ALICE}.json`);
    writeFileSync(file, "{corrupt");
    chmodSync(dir, 0o500);
    const degraded: StoreDegradation[] = [];
    const j = journal({ dir, degraded });
    expect(j.blocked).toBe(true);
    // Still unwritable: refused, and the unreadable file is untouched.
    await expect(j.invalidate()).rejects.toThrow(/could not move the unreadable replay snapshot/);
    expect(readFileSync(file, "utf8")).toBe("{corrupt");
    chmodSync(dir, 0o700);
    await j.invalidate();
    expect(j.blocked).toBe(false);
    const preserved = degraded.map((d) => d.preservedAs).filter((p): p is string => typeof p === "string");
    expect(preserved).toHaveLength(1);
    expect(readFileSync(preserved[0]!, "utf8")).toBe("{corrupt");
    expect(journal({ dir }).epoch).toBe(j.epoch);
    await j.append("t1");
    expect(journal({ dir }).head).toBe(1);
  });

  it("a failed durable write fails the append and changes nothing", async () => {
    const dir = scratch();
    const degraded: StoreDegradation[] = [];
    const j = journal({ dir, degraded });
    await j.append("t1");
    chmodSync(dir, 0o500);
    await expect(j.append("t2")).rejects.toThrow();
    expect(j.head).toBe(1);
    expect(degraded).toEqual([
      expect.objectContaining({ kind: "event-replay", message: expect.stringContaining("could not persist replay snapshot") }),
    ]);
    chmodSync(dir, 0o700);
    expect(journal({ dir }).head).toBe(1);
  });
});

describe("replay journal — unreadable snapshots", () => {
  it.each([
    ["not JSON", () => "{nope"],
    ["wrong version", (s: Record<string, unknown>) => JSON.stringify({ ...s, version: 2 })],
    ["broken continuity", (s: Record<string, unknown>) => JSON.stringify({ ...s, floor: 0, head: 3 })],
    [
      "uncorrelated eventId",
      (s: { entries: Array<Record<string, unknown>> } & Record<string, unknown>) =>
        JSON.stringify({ ...s, entries: [{ ...s.entries[0], eventId: "task.completed/other" }] }),
    ],
    ["extra field", (s: Record<string, unknown>) => JSON.stringify({ ...s, prompt: "secret" })],
    [
      "unserializable timestamp",
      (s: { entries: Array<Record<string, unknown>> } & Record<string, unknown>) =>
        JSON.stringify({ ...s, entries: [{ ...s.entries[0], occurredAt: 1e20 }] }),
    ],
  ])("%s: preserved aside, reported, and replaced by a new epoch", async (_label, corrupt) => {
    const dir = scratch();
    const a = journal({ dir });
    await a.append("t1");
    const file = join(dir, `${ALICE}.json`);
    writeFileSync(file, corrupt(JSON.parse(readFileSync(file, "utf8")) as never));
    const degraded: StoreDegradation[] = [];
    const b = journal({ dir, degraded });
    expect(degraded).toEqual([
      expect.objectContaining({ kind: "event-replay", filePath: file, preservedAs: expect.stringContaining(".corrupt-") }),
    ]);
    expect(existsSync(degraded[0]!.preservedAs!)).toBe(true);
    expect(b.blocked).toBe(false);
    expect(b.epoch).not.toBe(a.epoch);
    expect(b.select(a.cursorOf(1), { nullStart: b.head }).truncated).toBe(true);
  });

  it("a snapshot swapped in from another partition is quarantined, never served", async () => {
    const dir = scratch();
    const bob = journal({ dir, partition: BOB });
    await bob.append("bob-task");
    writeFileSync(join(dir, `${ALICE}.json`), readFileSync(join(dir, `${BOB}.json`)));
    const degraded: StoreDegradation[] = [];
    const alice = journal({ dir, degraded });
    expect(degraded[0]?.message).toContain("another partition");
    expect(alice.epoch).not.toBe(bob.epoch);
    expect(alice.select(bob.cursorOf(0), { nullStart: alice.head }).events).toEqual([]);
  });

  it("a fresh directory that refuses the first epoch is unwritable, not blocked, and a probe persists it once writable", async () => {
    const dir = scratch();
    chmodSync(dir, 0o500);
    const degraded: StoreDegradation[] = [];
    const j = journal({ dir, degraded });
    expect(j).toMatchObject({ blocked: false, unwritable: true });
    expect(degraded).toEqual([
      expect.objectContaining({ kind: "event-replay", message: expect.stringContaining("could not persist a new replay epoch") }),
    ]);
    expect(await j.probe()).toBe(false);
    expect(j.unwritable).toBe(true);
    chmodSync(dir, 0o700);
    expect(await j.probe()).toBe(true);
    expect(j.writable).toBe(true);
    expect(journal({ dir }).epoch).toBe(j.epoch);
    await j.append("t1");
    expect(journal({ dir }).head).toBe(1);
    expect(degraded).toHaveLength(1);
  });

  it("a probe never clears a journal blocked on an unpreserved unreadable snapshot", async () => {
    const dir = scratch();
    const file = join(dir, `${ALICE}.json`);
    writeFileSync(file, "{corrupt");
    chmodSync(dir, 0o500);
    const j = journal({ dir });
    expect(j.blocked).toBe(true);
    chmodSync(dir, 0o700);
    expect(await j.probe()).toBe(false);
    expect(j.blocked).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("{corrupt");
  });

  it.each([
    [
      "valid",
      async (dir: string): Promise<string> => {
        const existing = journal({ dir });
        await existing.append("t1");
        return existing.epoch;
      },
    ],
    [
      "corrupt",
      async (dir: string): Promise<string> => {
        writeFileSync(join(dir, `${ALICE}.json`), "{corrupt");
        return "{corrupt";
      },
    ],
  ] as const)(
    "an inaccessible 0400 directory hiding an existing %s snapshot is blocked, never overwritten on probe()",
    async (_kind, seed) => {
      const dir = scratch();
      const file = join(dir, `${ALICE}.json`);
      await seed(dir);
      const before = readFileSync(file, "utf8");
      chmodSync(dir, 0o400);
      const degraded: StoreDegradation[] = [];
      try {
        const j = journal({ dir, degraded });
        expect(j.blocked).toBe(true);
        expect(j.writable).toBe(false);
        expect(degraded).toHaveLength(1);
        chmodSync(dir, 0o700);
        expect(await j.probe()).toBe(false);
        expect(j.blocked).toBe(true);
        expect(readFileSync(file, "utf8")).toBe(before);
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  it("when preservation fails, the journal refuses every write and the file is untouched", async () => {
    const dir = scratch();
    const file = join(dir, `${ALICE}.json`);
    writeFileSync(file, "{corrupt");
    chmodSync(dir, 0o500);
    const degraded: StoreDegradation[] = [];
    const j = journal({ dir, degraded });
    expect(j.blocked).toBe(true);
    expect(degraded[0]).toMatchObject({ kind: "event-replay", preservedAs: undefined });
    await expect(j.append("t1")).rejects.toThrow(/refusing writes/);
    chmodSync(dir, 0o700);
    expect(readFileSync(file, "utf8")).toBe("{corrupt");
  });

  it("validateSnapshot accepts only timestamps a Date can serialize", async () => {
    const dir = scratch();
    const j = journal({ dir });
    await j.append("t1");
    const raw = JSON.parse(readFileSync(join(dir, `${ALICE}.json`), "utf8"));
    const at = (occurredAt: number) => validateSnapshot({ ...raw, entries: [{ ...raw.entries[0], occurredAt }] }, ALICE);
    for (const ok of [0, 1, 8_640_000_000_000_000]) {
      expect(typeof at(ok)).toBe("object");
      expect(() => new Date(ok).toISOString()).not.toThrow();
    }
    for (const bad of [1e20, 8_640_000_000_000_001, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(at(bad)).toBe("entry 0 has an invalid timestamp");
    }
    // What the rejected value would have done on every delivery.
    expect(() => new Date(1e20).toISOString()).toThrow(RangeError);
  });

  it("validateSnapshot accepts exactly what the journal writes", async () => {
    const dir = scratch();
    const j = journal({ dir });
    await j.append("t1");
    const raw = JSON.parse(readFileSync(join(dir, `${ALICE}.json`), "utf8"));
    expect(typeof validateSnapshot(raw, ALICE)).toBe("object");
    expect(validateSnapshot(raw, BOB)).toBe("snapshot belongs to another partition");
  });

  it("propagates a genuine directory fsync I/O failure on invalidate, reports degradation, and recovers on retry", async () => {
    const dir = scratch();
    const degraded: StoreDegradation[] = [];
    let failSync = true;
    const j = new ReplayJournal(ALICE, { maxEvents: 10, maxAgeMs: 60_000 }, {
      dir,
      onDegraded: (d) => degraded.push(d),
      syncDir: async () => {
        if (failSync) {
          const err = Object.assign(new Error("simulated dir fsync EIO"), { code: "EIO" });
          throw err;
        }
      },
    });
    const beforeEpoch = j.epoch;
    await expect(j.invalidate()).rejects.toThrow(/EIO/);
    expect(j.epoch).toBe(beforeEpoch);
    expect(degraded).toEqual([expect.objectContaining({ kind: "event-replay", message: expect.stringContaining("EIO") })]);

    failSync = false;
    await expect(j.invalidate()).resolves.toBeUndefined();
    expect(j.epoch).not.toBe(beforeEpoch);
    expect(j.blocked).toBe(false);
  });
});
