import { mkdtempSync } from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";

/**
 * A yielded turn is a pause, not the task's answer.
 *
 * Runs the real gateway client and SessionManager against a WebSocket fixture
 * whose frames follow a live capture: the yielded run's `final` carries
 * `yielded: true` with progress text, and the continuation is a new run. A run
 * another caller submits has an input receipt before it starts and a visible
 * prompt under `<runId>:user`; a background-command wake has neither, and a
 * child-session wake has a receipt but no visible prompt.
 *
 * HOME moves before the import: the gateway writes its device identity there.
 * The quiet watchdog is sped up so a test can outlast it.
 */
process.env.HOME = mkdtempSync(join(tmpdir(), "clawconnect-yielded-"));
process.env.CLAWCONNECT_RECONCILE_QUIET_MS = "40";
process.env.CLAWCONNECT_RECONCILE_SAMPLE_INTERVAL_MS = "10";
const { SessionManager } = await import("./session.ts");
const { OpenClawGateway } = await import("./gateway.ts");
const { ParentObservationTimeoutError } = await import("./types.ts");
type PersistedJob = import("./job-store.ts").PersistedJob;

const PROGRESS = "Running it now. Waiting for the command to finish.";
const text = (t: string) => [{ type: "text", text: t }];

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function fixture() {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const history: unknown[] = [];
  const aborts: Array<Record<string, unknown>> = [];
  const receipts = new Map<string, "pending" | "consumed">();
  const state = {
    /** Answers a receipt lookup; the default is what the ledger holds. */
    lookup: undefined as undefined | ((runId: string, answer: (ok: boolean) => void) => void),
    /** Delays a plain transcript read until called. */
    onRead: undefined as undefined | ((answer: () => void) => void),
    onAbort: undefined as undefined | ((runId: unknown) => Promise<boolean> | boolean),
  };
  let socket: ServerSocket | undefined;
  let sessionKey = "";
  let sends = 0;
  const event = (name: string, payload: Record<string, unknown>) =>
    socket!.send(JSON.stringify({ type: "event", event: name, payload: { sessionKey, ...payload } }));

  wss.on("connection", (s) => {
    socket = s;
    s.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }));
    s.on("message", (raw: Buffer) => {
      const f = JSON.parse(raw.toString()) as {
        id: string;
        method: string;
        params: Record<string, unknown>;
      };
      const reply = (ok: boolean, payload: unknown) =>
        s.send(JSON.stringify({ type: "res", id: f.id, ok, [ok ? "payload" : "error"]: payload }));
      if (f.method === "connect") return reply(true, { protocol: 4 });
      if (f.method === "chat.history") {
        const ids = f.params.inputRunIds as string[] | undefined;
        const answer = (ok = true) =>
          ok
            ? reply(true, {
                messages: history,
                hasMore: false,
                sessionId: "s-1",
                ...(ids && {
                  inputReceipts: ids
                    .filter((runId) => receipts.has(runId))
                    .map((runId) => ({ runId, state: receipts.get(runId) })),
                }),
              })
            : reply(false, { message: "unavailable" });
        if (ids && state.lookup) return state.lookup(ids[0]!, answer);
        if (!ids && state.onRead) return state.onRead(answer);
        return answer();
      }
      if (f.method === "chat.abort") {
        aborts.push(f.params);
        void (async () =>
          reply(true, { ok: true, aborted: (await state.onAbort?.(f.params.runId)) ?? true }))();
        return;
      }
      if (f.method !== "chat.send") return reply(true, { ok: true });
      sessionKey = f.params.sessionKey as string;
      sends += 1;
      up.prompt("run-1", "do the thing");
      reply(true, { runId: "run-1", status: "started" });
    });
  });

  /** What OpenClaw does, one call per observable step. */
  const up = {
    /** Recorded, not yet in the transcript: all a caller's run has when it starts. */
    submit: (runId: string) => {
      receipts.set(runId, "pending");
      event("chat", { runId, state: "status", phase: "preparing_context" });
    },
    /** A wake OpenClaw records in the same ledger, with its prompt hidden. */
    wake: (runId: string) => receipts.set(runId, "consumed"),
    prompt: (runId: string, body: string) => {
      receipts.set(runId, "consumed");
      history.push({
        role: "user",
        content: text(body),
        provenance: { kind: "external_user" },
        idempotencyKey: `${runId}:user`,
      });
    },
    start: (runId: string, sessionId = "s-1") =>
      event("agent", { runId, sessionId, stream: "lifecycle", data: { phase: "start" } }),
    tool: (runId: string, name: string, args: Record<string, unknown>) =>
      event("agent", { runId, stream: "tool", data: { phase: "start", name, args } }),
    streamed: (runId: string, body: string) =>
      event("agent", { runId, stream: "assistant", data: { text: body } }),
    delta: (runId: string, body: string) =>
      event("chat", { runId, state: "delta", message: { content: text(body) } }),
    persist: (runId: string, body: string) =>
      history.push({ role: "assistant", content: text(body), __openclaw: { runId } }),
    final: (runId: string, body: string) => {
      up.persist(runId, body);
      event("chat", { runId, state: "final", stopReason: "stop", message: { content: text(body) } });
    },
    yields: (runId: string, body: string) => {
      history.push(
        { role: "assistant", content: text(body), __openclaw: { runId } },
        { role: "toolResult", content: text('{"status":"yielded"}'), __openclaw: { runId } },
      );
      event("agent", { runId, stream: "lifecycle", data: { phase: "end", yielded: true } });
      up.yieldedFinal(runId, body);
    },
    yieldedFinal: (runId: string, body: string) =>
      event("chat", {
        runId,
        state: "final",
        stopReason: "end_turn",
        yielded: true,
        message: { content: text(body) },
      }),
    error: (runId: string, errorMessage: string) =>
      event("chat", { runId, state: "error", errorMessage }),
  };

  const gateway = new OpenClawGateway({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    token: "t",
  });
  const saved: PersistedJob[][] = [];
  const sessions = new SessionManager(gateway, "main", {
    load: () => [],
    save: (jobs) => void saved.push(jobs),
  });
  cleanups.push(async () => {
    sessions.close();
    gateway.close();
    wss.clients.forEach((c) => c.terminate());
    await new Promise<void>((r) => wss.close(() => r()));
  });
  return { gateway, sessions, up, aborts, state, saved, sends: () => sends };
}

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function yieldedJob(options?: Parameters<InstanceType<typeof SessionManager>["submitTask"]>[1]) {
  const f = await fixture();
  const job = f.sessions.submitTask({ task: "do the thing" }, options);
  await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
  f.up.yields("run-1", PROGRESS);
  await settle();
  return { ...f, job };
}

describe("a yielded turn", () => {
  it("stays running through its progress text and delivers the continuation's answer", async () => {
    const { up, job } = await yieldedJob();
    expect(job).toMatchObject({ status: "running" });
    expect(job.summary).toBeUndefined();

    up.start("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job).toMatchObject({ summary: "the real answer", terminalReason: "live-final" });
  });

  it("stays running when the continuation yields again", async () => {
    const { up, job } = await yieldedJob();
    up.start("run-2");
    up.delta("run-2", "Step one is done.");
    up.yields("run-2", "Step one is done. Waiting for step two.");
    await settle();
    expect(job.status).toBe("running");

    up.start("run-3");
    up.final("run-3", "both steps done");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("both steps done");
  });

  it("never takes an unrelated caller's turn as the answer, live or from the transcript", async () => {
    const { up, job } = await yieldedJob();
    up.prompt("other-run", "unrelated question");
    up.start("other-run");
    up.final("other-run", "unrelated answer");
    // Long enough for several quiet-watchdog rounds to see that text sit still.
    await settle(500);
    expect(job.status).toBe("running");

    up.start("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the real answer");
  });

  it("publishes a live-only completion once, for the real answer", async () => {
    const completed: string[] = [];
    const { up, job } = await yieldedJob({
      liveOnly: { onCompleted: ({ taskId }) => completed.push(taskId) },
    });
    expect(completed).toEqual([]);
    expect(job.status).toBe("running");

    up.start("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(completed).toEqual([job.jobId]));
    expect(job).toMatchObject({ status: "completed", summary: "the real answer" });
  });

  it("reports the continuation's failure as the task's error", async () => {
    const { up, job } = await yieldedJob();
    up.start("run-2");
    up.error("run-2", "model unavailable");
    await vi.waitFor(() => expect(job.status).toBe("error"));
    expect(job.error).toContain("model unavailable");
  });

  it("keeps the session busy, and cancels the run that is actually executing", async () => {
    const { up, job, sessions, aborts, sends } = await yieldedJob();
    const second = sessions.submitTask({ task: "another", sessionKey: job.sessionKey });
    expect(second.status).toBe("error");
    expect(sends()).toBe(1);

    up.start("run-2");
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
    await sessions.requestCancel(job.jobId);
    expect(aborts).toMatchObject([{ runId: "run-2" }]);
    expect(job.status).toBe("cancelled");

    up.final("run-2", "too late");
    await settle();
    expect(job.status).toBe("cancelled");
  });

  it("accepts a child-session wake, which has a receipt but no visible prompt", async () => {
    const { up, job } = await yieldedJob();
    up.wake("announce:child");
    up.start("announce:child");
    up.final("announce:child", "the child's result");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the child's result");
  });

  it("waits out a caller's run whose prompt is not in the transcript yet", async () => {
    const completed: string[] = [];
    const { up, job } = await yieldedJob({
      liveOnly: { onCompleted: ({ taskId }) => completed.push(taskId) },
    });
    up.submit("other-run");
    up.start("other-run");
    await settle();
    up.prompt("other-run", "unrelated question");
    up.final("other-run", "unrelated answer");
    await settle(700);
    expect(job.status).toBe("running");
    expect(completed).toEqual([]);

    up.start("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(completed).toEqual([job.jobId]));
    expect(job.summary).toBe("the real answer");
  });

  it("ignores another caller's submission that fails before it runs", async () => {
    const { up, job } = await yieldedJob();
    up.error("refused-run", "attachment too large");
    await settle();
    expect(job.status).toBe("running");
  });

  it("keeps waiting on one unplaceable run while it adopts the right one", async () => {
    const { up, job, state } = await yieldedJob();
    state.lookup = (runId, answer) => answer(runId !== "other-run");
    up.start("other-run");
    up.final("other-run", "whose answer is this");
    await settle();
    expect(job.status).toBe("running");

    up.start("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the real answer");
  });

  it("does not trust a receipt lookup answered for another session incarnation", async () => {
    const { up, job } = await yieldedJob();
    up.start("after-reset", "s-2");
    up.final("after-reset", "whose answer is this");
    await settle();
    expect(job.status).toBe("running");
  });

  it("never falls back to the paused turn's text when its continuation has none", async () => {
    const f = await fixture();
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    f.up.delta("run-1", PROGRESS);
    f.up.yields("run-1", PROGRESS);
    f.up.start("run-2");
    f.up.final("run-2", "");
    await vi.waitFor(() => expect(job.recovery?.reason).toBe("no_live_final_text"), 8_000);
    expect(job.status).toBe("running");
  }, 10_000);

  it("adopts a run once a failed lookup succeeds", async () => {
    const { up, job, state } = await yieldedJob();
    state.lookup = (_runId, answer) => {
      state.lookup = undefined;
      answer(false);
    };
    up.start("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 2_000);
    expect(job.summary).toBe("the real answer");
  });

  it("keeps a second continuation that finishes before the first is placed", async () => {
    const { up, job, state } = await yieldedJob();
    const held: Array<() => void> = [];
    state.lookup = (_runId, answer) => held.push(() => answer(true));
    up.start("run-2");
    up.yields("run-2", "Waiting for step two.");
    up.start("run-3");
    up.final("run-3", "both steps done");
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[0]!();
    await vi.waitFor(() => expect(job.yieldedRunIds).toEqual(["run-1", "run-2"]));
    expect(job.status).toBe("running");

    held[1]!();
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("both steps done");
  });

  it("discards a watchdog round that was reading when the turn yielded", async () => {
    const f = await fixture();
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    f.up.persist("run-1", PROGRESS);
    // Two quiet rounds of two reads each: hold the read that would confirm the text.
    let reads = 0;
    let release: (() => void) | undefined;
    f.state.onRead = (answer) => (++reads === 4 ? (release = answer) : answer());
    await vi.waitFor(() => expect(release).toBeDefined(), 3_000);
    f.up.yieldedFinal("run-1", PROGRESS);
    await settle();
    f.state.onRead = undefined;
    release!();
    await settle(300);
    expect(job.status).toBe("running");
  });

  it("follows the task to its new run when that starts during a cancel", async () => {
    const { up, job, sessions, aborts, state } = await yieldedJob();
    state.onAbort = async (runId) => {
      if (runId !== "run-1") return true;
      up.start("run-2");
      await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
      return false;
    };
    await sessions.requestCancel(job.jobId);
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "run-2"]);
    expect(job.status).toBe("cancelled");
  });

  it("recovers only a continuation's text from the transcript", async () => {
    const { up, gateway, job, saved } = await yieldedJob();
    // Survives a restart: recovery is what a reloaded job runs.
    expect(saved.at(-1)).toMatchObject([{ yieldedRunIds: ["run-1"] }]);
    const recover = () =>
      gateway.pollTranscriptForFinalText(job.sessionKey, {
        attempts: 3,
        intervalMs: 5,
        stableThreshold: 2,
        yieldedRunIds: job.yieldedRunIds,
      });
    expect(await recover()).toBe("");
    up.persist("run-2", "the real answer");
    up.prompt("other-run", "unrelated question");
    up.persist("other-run", "unrelated answer");
    expect(await recover()).toBe("the real answer");
  });

  it("keeps a held `message` reply when streamed text overflows the hold", async () => {
    const { up, job, state } = await yieldedJob();
    let place: (() => void) | undefined;
    state.lookup = (_runId, answer) => (place = () => answer(true));
    up.start("run-2");
    up.tool("run-2", "message", { action: "send", message: "the full report" });
    for (let i = 0; i < 520; i++) up.streamed("run-2", `Sent ${i}`);
    up.final("run-2", "Sent.");
    await vi.waitFor(() => expect(place).toBeDefined());
    await settle();
    place!();
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the full report");
  });

  it("is still bounded by the observation window when nothing resumes it", async () => {
    const { gateway, up } = await fixture();
    const reply = gateway.chat("agent:main:main:thread:t", "hi", 300, undefined, () =>
      setTimeout(() => up.yields("run-1", PROGRESS), 0),
    );
    await expect(reply).rejects.toBeInstanceOf(ParentObservationTimeoutError);
  });
});
