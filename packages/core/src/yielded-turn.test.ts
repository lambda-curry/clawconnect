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
 * another caller submits opens with their prompt. A run OpenClaw starts itself
 * opens with an input that names what woke it: the run that started a finished
 * command, or the finished child. Only `sessions.get` returns those inputs.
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
  type Row = { content: ReturnType<typeof text>; [key: string]: unknown };
  const history: Row[] = [];
  const aborts: Array<Record<string, unknown>> = [];
  const state = {
    /** Intercepts a lookup of whose runs these are, or a read of the answer text. */
    onLookup: undefined as undefined | ((answer: (ok?: boolean) => void) => void),
    onRead: undefined as undefined | ((answer: (ok?: boolean) => void) => void),
    active: false,
    onAbort: undefined as undefined | ((runId: unknown) => Promise<boolean> | boolean),
  };
  let socket: ServerSocket | undefined;
  let sessionKey = "";
  let sends = 0;
  const event = (name: string, payload: Record<string, unknown>) =>
    socket?.send(
      JSON.stringify({ type: "event", event: name, payload: { sessionKey, ...payload } }),
    );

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
      if (f.method === "chat.history" || f.method === "sessions.get") {
        const raw = f.method === "sessions.get";
        const answer = (ok = true) =>
          ok
            ? reply(true, {
                messages: history
                  .filter((row) => raw || row.display !== false)
                  .slice(-(f.params.limit as number)),
                ...(!raw && { sessionInfo: { hasActiveRun: state.active } }),
              })
            : reply(false, { message: "unavailable" });
        const intercept = raw ? state.onLookup : state.onRead;
        return intercept ? intercept(answer) : answer();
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
    prompt: (runId: string, body: string) =>
      history.push({
        role: "user",
        content: text(body),
        provenance: { kind: "external_user" },
        idempotencyKey: `${runId}:user`,
      }),
    /** An input OpenClaw adds itself; chat history leaves it out. */
    input: (provenance: Record<string, unknown>, rest: Partial<Row> = {}) =>
      history.push({
        role: "user",
        content: text("internal"),
        display: false,
        provenance,
        ...rest,
      }),
    /** A command that `startedBy` left running ends, and OpenClaw starts `runId` with its result. */
    wake: (runId: string, startedBy = "run-1") => {
      up.input({ kind: "internal_system", sourceTool: "exec", runId: startedBy });
      up.start(runId);
    },
    /** A child session ends, and its result starts `runId`, or joins it if `steered`. */
    childWake: (runId: string, childRunId: string, steered = false) => {
      up.input(
        { kind: "inter_session", sourceTool: "subagent_settle" },
        {
          idempotencyKey: steered ? "announce:steered:user" : `${runId}:user`,
          __openclaw: {
            subagentCompletions: [{ runId: childRunId, sessionKey: "agent:main:subagent:c" }],
            ...(steered && { steerTargetRunId: runId }),
          },
        },
      );
      up.start(runId);
    },
    spawn: (runId: string, childRunId: string) =>
      up.row(runId, {
        role: "toolResult",
        toolName: "sessions_spawn",
        content: text(JSON.stringify({ status: "accepted", runId: childRunId })),
      }),
    start: (runId: string) =>
      event("agent", { runId, stream: "lifecycle", data: { phase: "start" } }),
    tool: (runId: string, name: string, args: Record<string, unknown>) =>
      event("agent", { runId, stream: "tool", data: { phase: "start", name, args } }),
    /** A row reaching the transcript subscription, as opposed to a later read. */
    pushed: (runId: string, message: Record<string, unknown>) =>
      event("session.message", { message: { ...message, __openclaw: { runId } } }),
    wrote: (runId: string, body: string, path: string) =>
      up.pushed(runId, {
        role: "assistant",
        content: [...text(body), { type: "toolCall", name: "write", arguments: { path } }],
      }),
    streamed: (runId: string, body: string) =>
      event("agent", { runId, stream: "assistant", data: { text: body } }),
    delta: (runId: string, body: string) =>
      event("chat", { runId, state: "delta", message: { content: text(body) } }),
    row: (runId: string, row: Row) => history.push({ ...row, __openclaw: { runId } }),
    persist: (runId: string, body: string) =>
      up.row(runId, { role: "assistant", content: text(body) }),
    final: (runId: string, body: string) => {
      up.persist(runId, body);
      up.liveFinal(runId, body);
    },
    liveFinal: (runId: string, body: string) =>
      event("chat", {
        runId,
        state: "final",
        stopReason: "stop",
        message: { content: text(body) },
      }),
    yieldCall: (runId: string, status = "yielded") =>
      up.row(runId, {
        role: "toolResult",
        toolName: "sessions_yield",
        content: text(JSON.stringify({ status })),
      }),
    yields: (runId: string, body: string) => {
      up.persist(runId, body);
      up.yieldCall(runId);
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
  return { gateway, sessions, up, aborts, state, saved, history, sends: () => sends };
}

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function yieldedJob(
  options?: Parameters<InstanceType<typeof SessionManager>["submitTask"]>[1],
) {
  const f = await fixture();
  const job = f.sessions.submitTask({ task: "do the thing" }, options);
  await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
  f.up.yields("run-1", PROGRESS);
  await settle();
  return { ...f, job };
}

/** A live-only job has no watchdog, whose own lookups would race the ones a test controls. */
const NO_WATCHDOG = { liveOnly: { onCompleted: () => {} } };

describe("a yielded turn", () => {
  it("stays running through its progress text and delivers the continuation's answer", async () => {
    const { up, job } = await yieldedJob();
    expect(job).toMatchObject({ status: "running" });
    expect(job.summary).toBeUndefined();

    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job).toMatchObject({ summary: "the real answer", terminalReason: "live-final" });
  });

  it("stays running when the continuation yields again", async () => {
    const { up, job } = await yieldedJob();
    up.wake("run-2");
    up.delta("run-2", "Step one is done.");
    up.yields("run-2", "Step one is done. Waiting for step two.");
    await settle();
    expect(job.status).toBe("running");

    up.wake("run-3", "run-2");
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

    // A turn with no input on record says nothing about whose it is.
    up.start("next-run");
    up.final("next-run", "another unrelated answer");
    await settle(300);
    expect(job.status).toBe("running");

    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the real answer");
  });

  it("keeps other callers' activity out of its own log and artifacts", async () => {
    const { up, job } = await yieldedJob();
    up.prompt("other-run", "unrelated question");
    up.start("other-run");
    up.wrote("other-run", "Their progress", "theirs.txt");
    up.final("other-run", "unrelated answer");
    up.wake("run-2");
    // Written before anything says whose run this is, so held until that is known.
    up.wrote("run-2", "Our progress", "ours.txt");
    await settle();
    up.persist("run-2", "Our progress");
    up.tool("run-2", "exec", { command: "sleep 60" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
    up.wrote("other-run", "Their late progress", "theirs-late.txt");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    const log = job.logs.map((entry) => entry.text);
    expect(log).toContain("Our progress");
    expect(log.filter((line) => line.startsWith("Their"))).toEqual([]);
    expect(job.artifacts.filesChanged).toEqual(["ours.txt"]);
  });

  it("keeps other callers' activity out after a restart", async () => {
    const f = await yieldedJob();
    const stored = structuredClone(f.saved.at(-1)!);
    f.sessions.close();
    const reloaded = new SessionManager(f.gateway, "main", { load: () => stored, save: () => {} });
    cleanups.push(() => reloaded.close());
    await settle();
    f.up.wrote("other-run", "Their progress", "theirs.txt");
    f.up.wrote("run-1", "Our progress", "ours.txt");
    const job = reloaded.getJob(f.job.jobId)!;
    await vi.waitFor(() => expect(job.artifacts.filesChanged).toEqual(["ours.txt"]));
  });

  it("publishes a live-only completion once, for the real answer", async () => {
    const completed: string[] = [];
    const { up, job } = await yieldedJob({
      liveOnly: { onCompleted: ({ taskId }) => completed.push(taskId) },
    });
    expect(completed).toEqual([]);
    expect(job.status).toBe("running");

    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(completed).toEqual([job.jobId]));
    expect(job).toMatchObject({ status: "completed", summary: "the real answer" });
  });

  it("reports the continuation's failure as the task's error", async () => {
    const { up, job } = await yieldedJob();
    up.wake("run-2");
    up.persist("run-2", "");
    up.error("run-2", "model unavailable");
    await vi.waitFor(() => expect(job.status).toBe("error"));
    expect(job.error).toContain("model unavailable");
  });

  it("reports a continuation that failed before writing anything", async () => {
    const f = await yieldedJob();
    const { up, job } = f;
    up.wake("run-2");
    f.history.push({
      role: "custom",
      customType: "run-failed-before-reply",
      content: text("Your request couldn't be completed."),
      details: { runId: "run-2", error: "model unavailable" },
    });
    up.error("run-2", "model unavailable");
    await vi.waitFor(() => expect(job.status).toBe("error"));
    expect(job.error).toContain("model unavailable");
  });

  it("keeps the session busy, and cancels the run that is actually executing", async () => {
    const { up, job, sessions, aborts, sends } = await yieldedJob();
    const second = sessions.submitTask({ task: "another", sessionKey: job.sessionKey });
    expect(second.status).toBe("error");
    expect(sends()).toBe(1);

    up.wake("run-2");
    up.persist("run-2", "On it.");
    up.tool("run-2", "exec", { command: "sleep 60" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
    await sessions.requestCancel(job.jobId);
    expect(aborts).toMatchObject([{ runId: "run-2" }]);
    expect(job.status).toBe("cancelled");

    up.final("run-2", "too late");
    await settle();
    expect(job.status).toBe("cancelled");
  });

  it("accepts the wake of a child session it spawned, and no other child's", async () => {
    const f = await fixture();
    const { up } = f;
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    up.spawn("run-1", "child-1");
    up.persist("run-1", PROGRESS);
    up.yieldCall("run-1");
    up.yieldedFinal("run-1", PROGRESS);
    up.childWake("their-wake", "child-9");
    up.final("their-wake", "someone else's child");
    // Callers choose their run ids, and a child's result can be added to their turn.
    up.prompt("caller-child-1", "unrelated question");
    up.start("caller-child-1");
    up.childWake("caller-child-1", "child-1", true);
    up.final("caller-child-1", "unrelated answer");
    await settle(300);
    expect(job.status).toBe("running");

    up.childWake("our-wake", "child-1");
    up.final("our-wake", "the child's result");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the child's result");
  });

  it("publishes nothing for a run no wake explains, even with no prompt to show", async () => {
    const completed: string[] = [];
    const { up, job } = await yieldedJob({
      liveOnly: { onCompleted: ({ taskId }) => completed.push(taskId) },
    });
    up.start("other-ingress");
    up.final("other-ingress", "unrelated answer");
    up.input({ kind: "internal_system", sourceTool: "restart", runId: "run-1" });
    up.start("restarted");
    up.final("restarted", "an interrupted turn, resumed");
    up.error("refused-run", "attachment too large");
    await settle();
    expect(job.status).toBe("running");
    expect(completed).toEqual([]);

    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(completed).toEqual([job.jobId]));
    expect(job.summary).toBe("the real answer");
  });

  it("never takes the wake of a command another caller started", async () => {
    const { up, job } = await yieldedJob();
    // Left running by an earlier turn, it ends during the pause.
    up.wake("their-wake", "before-us");
    up.final("their-wake", "an earlier command's answer");
    // This one wakes the session without a reply, and a turn nobody accounts for follows.
    up.wake("silent", "before-us");
    up.wake("either's");
    up.final("either's", "whose command was this");
    await settle(300);
    expect(job.status).toBe("running");

    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the real answer");
  });

  it("still takes its own wake after another caller yields or tries to", async () => {
    const { up, job } = await yieldedJob();
    for (const status of ["yielded", "nothing_pending"]) {
      up.prompt(`other-${status}`, "wait for something");
      up.yieldCall(`other-${status}`, status);
      up.final(`other-${status}`, "Waiting on mine.");
    }
    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("the real answer");
  });

  it("is not paused again by a yield that had nothing to wait for", async () => {
    const { up, job } = await yieldedJob();
    up.wake("run-2");
    up.yieldCall("run-2", "nothing_pending");
    up.wake("later-wake");
    up.persist("later-wake", "not this task's answer");
    await settle(500);
    expect(job.status).toBe("running");
  });

  it("refuses input another session forwarded after a wake that left no reply", async () => {
    const { up, job } = await yieldedJob();
    up.wake("silent");
    up.input({ kind: "inter_session", sourceTool: "sessions_send" });
    up.start("forwarded");
    up.final("forwarded", "an answer for elsewhere");
    await settle(300);
    expect(job.status).toBe("running");
  });

  it("adopts a placed run when the yield before it is reported late", async () => {
    // Live-only: no watchdog to find the answer first.
    const { up, job, state } = await yieldedJob({ liveOnly: { onCompleted: () => {} } });
    let place: (() => void) | undefined;
    state.onLookup = (answer) => (place = answer);
    up.wake("run-2");
    up.tool("run-2", "exec", { command: "sleep 60" });
    await vi.waitFor(() => expect(place).toBeDefined());
    up.yieldCall("run-2");
    up.wake("run-3", "run-2");
    up.final("run-3", "both steps done");
    await settle();
    state.onLookup = undefined;
    place!();
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
    await settle();
    expect(job.status).toBe("running");

    up.yieldedFinal("run-2", "Waiting for step two.");
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.summary).toBe("both steps done");
  });

  it("delivers a continuation that ends before the yield is reported", async () => {
    const completed: string[] = [];
    const f = await fixture();
    const { up } = f;
    const job = f.sessions.submitTask(
      { task: "do the thing" },
      { liveOnly: { onCompleted: ({ taskId }) => completed.push(taskId) } },
    );
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    up.persist("run-1", PROGRESS);
    up.yieldCall("run-1");
    up.wake("run-2");
    up.final("run-2", "the real answer");
    await settle();
    expect(job.status).toBe("running");

    up.yieldedFinal("run-1", PROGRESS);
    await vi.waitFor(() => expect(completed).toEqual([job.jobId]));
    expect(job.summary).toBe("the real answer");
  });

  it("recovers past a run whose own yield was never reported", async () => {
    const { up, job } = await yieldedJob();
    up.wake("run-2");
    up.persist("run-2", "");
    up.tool("run-2", "exec", { command: "sleep 60" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
    up.pushed("run-2", { role: "toolResult", toolName: "exec" });
    up.persist("run-2", "Waiting for step two.");
    up.yieldCall("run-2");
    await settle(300);
    expect(job.status).toBe("running");

    up.wake("run-3", "run-2");
    up.persist("run-3", "both steps done");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 3_000);
    expect(job.summary).toBe("both steps done");
  });

  it("adopts a run once a failed lookup succeeds", async () => {
    // Live-only: no watchdog to find the answer first.
    const { up, job, state } = await yieldedJob({ liveOnly: { onCompleted: () => {} } });
    state.onLookup = (answer) => {
      state.onLookup = undefined;
      answer(false);
    };
    up.wake("run-2");
    up.final("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 2_000);
    expect(job).toMatchObject({ summary: "the real answer", terminalReason: "live-final" });
  });

  it("waits for a finished run's rows to land before placing it", async () => {
    // Live-only: no watchdog to find the answer first.
    const { up, job } = await yieldedJob({ liveOnly: { onCompleted: () => {} } });
    up.wake("run-2");
    up.liveFinal("run-2", "the real answer");
    await settle();
    expect(job.status).toBe("running");
    up.persist("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 2_000);
    expect(job).toMatchObject({ summary: "the real answer", terminalReason: "live-final" });
  });

  it("never falls back to the paused turn's text when its continuation has none", async () => {
    const f = await fixture();
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    f.up.delta("run-1", PROGRESS);
    f.up.yields("run-1", PROGRESS);
    f.up.wake("run-2");
    f.up.final("run-2", "");
    await vi.waitFor(() => expect(job.recovery?.reason).toBe("no_live_final_text"), 8_000);
    expect(job.status).toBe("running");
  }, 10_000);

  it("keeps a second continuation that finishes before the first is placed", async () => {
    // Live-only: the watchdog would find the answer in the transcript meanwhile.
    const { up, job, state } = await yieldedJob({ liveOnly: { onCompleted: () => {} } });
    const held: Array<() => void> = [];
    state.onLookup = (answer) => held.push(answer);
    up.wake("run-2");
    up.yields("run-2", "Waiting for step two.");
    up.wake("run-3", "run-2");
    up.final("run-3", "both steps done");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await settle();
    expect(job.status).toBe("running");

    state.onLookup = undefined;
    held[0]!();
    await vi.waitFor(() => expect(job.status).toBe("completed"));
    expect(job.yieldedRunIds).toEqual(["run-1", "run-2"]);
    expect(job).toMatchObject({ summary: "both steps done", terminalReason: "live-final" });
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

  it("follows the task to a run that is resuming it when the cancel arrives", async () => {
    const { up, job, sessions, aborts, state } = await yieldedJob();
    state.onAbort = (runId) => runId === "run-2";
    up.wake("run-2");
    const cancel = sessions.requestCancel(job.jobId);
    await settle();
    // Nothing places the new run yet, so the session must not be handed on.
    expect(job.status).toBe("running");
    expect(sessions.submitTask({ task: "x", sessionKey: job.sessionKey }).status).toBe("error");

    up.persist("run-2", "On it.");
    up.tool("run-2", "exec", { command: "sleep 60" });
    await cancel;
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "run-2"]);
    expect(job.status).toBe("cancelled");
  });

  it("follows a cancel to a child's wake that has only streamed text so far", async () => {
    const f = await fixture();
    const { up, aborts } = f;
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    up.spawn("run-1", "child-1");
    up.persist("run-1", PROGRESS);
    up.yieldCall("run-1");
    up.yieldedFinal("run-1", PROGRESS);
    await settle();
    f.state.onAbort = (runId) => runId === "our-wake";
    up.childWake("our-wake", "child-1");
    up.streamed("our-wake", "The child says");
    await f.sessions.requestCancel(job.jobId);
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "our-wake"]);
    expect(job.status).toBe("cancelled");
  });

  it("cancels the run resuming a task that was reloaded after a restart", async () => {
    const f = await yieldedJob();
    const { up, aborts, state, gateway, job } = f;
    const stored = structuredClone(f.saved.at(-1)!);
    f.sessions.close();
    const reloaded = new SessionManager(gateway, "main", { load: () => stored, save: () => {} });
    cleanups.push(() => reloaded.close());
    state.active = true;
    state.onAbort = (runId) => runId === "run-2";
    up.wake("run-2");
    up.persist("run-2", "On it.");
    expect(await reloaded.requestCancel(job.jobId)).toMatchObject({ status: "cancelled" });
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "run-2"]);
  });

  it("cancels the run resuming one whose own yield was never reported", async () => {
    const f = await fixture();
    const { up, sessions, aborts, state } = f;
    const job = sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    state.active = true;
    state.onAbort = (runId) => runId === "run-2";
    up.persist("run-1", PROGRESS);
    up.yieldCall("run-1");
    const cancel = sessions.requestCancel(job.jobId);
    // Still waiting for the background work, so the search has to outlast one look.
    await vi.waitFor(() => expect(job.yieldedRunIds).toEqual(["run-1"]));
    expect(job.status).toBe("running");
    up.wake("run-2");
    up.persist("run-2", "On it.");
    await cancel;
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "run-2"]);
    expect(job.status).toBe("cancelled");
  });

  it("does not take the end of leftover background work for the end of the task", async () => {
    const { up, job, sessions, aborts, state } = await yieldedJob();
    state.active = true;
    // One command woke the task. Aborting the paused run stops only the other.
    state.onAbort = () => true;
    const cancel = sessions.requestCancel(job.jobId);
    await vi.waitFor(() => expect(aborts).toHaveLength(1));
    up.wake("run-2");
    // Past the wait for a wake, but the wake itself is on record.
    await settle(3_800);
    expect(job.status).toBe("running");
    up.persist("run-2", "On it.");
    await cancel;
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "run-2"]);
    expect(job.status).toBe("cancelled");
  }, 10_000);

  it("confirms no stop while a run it cannot name yet is resuming the task", async () => {
    const { up, job, sessions, aborts, state, gateway } = await yieldedJob(NO_WATCHDOG);
    state.onAbort = () => true;
    up.wake("run-2");
    const followTask = gateway.followTask.bind(gateway);
    const now = Date.now;
    vi.spyOn(gateway, "followTask").mockImplementation(async (...args) => {
      const task = await followTask(...args);
      vi.spyOn(Date, "now").mockImplementation(() => now() + 11_000);
      return task;
    });
    cleanups.push(() => void vi.restoreAllMocks());
    await sessions.requestCancel(job.jobId);
    expect(aborts.map((a) => a.runId)).toEqual(["run-1"]);
    expect(job.terminalReason).toBe("cancellation-not-confirmed");
    expect(job.error).toContain("is resuming this task");
  });

  it("stops a run adopted while the abort of the one before it was out", async () => {
    const { up, job, sessions, aborts, state } = await yieldedJob();
    state.onAbort = async (runId) => {
      if (runId === "run-2") return true;
      up.wake("run-2");
      up.persist("run-2", "On it.");
      up.tool("run-2", "exec", { command: "sleep 60" });
      await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
      return true;
    };
    await sessions.requestCancel(job.jobId);
    expect(aborts.map((a) => a.runId)).toEqual(["run-1", "run-2"]);
    expect(job.status).toBe("cancelled");
  });

  it("stops no run it finds only after the cancel's deadline", async () => {
    const { up, job, sessions, aborts, state, gateway } = await yieldedJob(NO_WATCHDOG);
    state.onAbort = () => false;
    up.wake("run-2");
    up.persist("run-2", "On it.");
    const followTask = gateway.followTask.bind(gateway);
    const now = Date.now;
    vi.spyOn(gateway, "followTask").mockImplementation(async (...args) => {
      const task = await followTask(...args);
      // A reconnect can hold the lookup up for longer than its own timeout.
      vi.spyOn(Date, "now").mockImplementation(() => now() + 11_000);
      return task;
    });
    cleanups.push(() => void vi.restoreAllMocks());
    await sessions.requestCancel(job.jobId);
    expect(aborts.map((a) => a.runId)).toEqual(["run-1"]);
    expect(job.terminalReason).toBe("cancellation-not-confirmed");
    expect(job.error).toContain("resumed this task as run run-2");
  });

  it("does not follow a live adoption that lands after the cancel's deadline", async () => {
    const { up, job, sessions, aborts, state, gateway } = await yieldedJob(NO_WATCHDOG);
    state.onAbort = () => false;
    const followTask = gateway.followTask.bind(gateway);
    const now = Date.now;
    let held = false;
    vi.spyOn(gateway, "followTask").mockImplementation(async (...args) => {
      const task = await followTask(...args);
      // Only the cancel's own lookup, the first one, is held up.
      if (held) return task;
      held = true;
      up.wake("run-2");
      up.persist("run-2", "On it.");
      vi.spyOn(Date, "now").mockImplementation(() => now() + 11_000);
      up.tool("run-2", "exec", { command: "sleep 60" });
      await vi.waitFor(() => expect(job.parentRunId).toBe("run-2"));
      return task;
    });
    cleanups.push(() => void vi.restoreAllMocks());
    await sessions.requestCancel(job.jobId);
    expect(aborts.map((a) => a.runId)).toEqual(["run-1"]);
    expect(job.terminalReason).toBe("cancellation-not-confirmed");
    expect(job.error).toContain("resumed this task as run run-2");
  });

  it("reports a continuation's own failure during a cancel, not a confirmed stop", async () => {
    const { up, job, sessions, aborts, state } = await yieldedJob();
    state.onAbort = () => false;
    const cancel = sessions.requestCancel(job.jobId);
    await vi.waitFor(() => expect(aborts).toHaveLength(1));
    // Hold the cancel's search, so the live error is what ends the task.
    const answers: Array<() => void> = [];
    state.onLookup = (answer) => void answers.push(answer);
    up.wake("run-2");
    up.persist("run-2", "");
    up.error("run-2", "model unavailable");
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    state.onLookup = undefined;
    answers.forEach((answer) => answer());
    await cancel;
    expect(job).toMatchObject({ status: "error", terminalReason: "chat-error" });
    expect(job.error).toContain("model unavailable");
  });

  it("does not take another caller's answer when its own yield was never reported", async () => {
    const f = await fixture();
    const { up } = f;
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    up.persist("run-1", PROGRESS);
    up.yieldCall("run-1");
    // Another tool called alongside the yield reports after it.
    up.row("run-1", { role: "toolResult", toolName: "read", content: text("done") });
    up.prompt("other-run", "unrelated question");
    for (let i = 0; i < 25; i++) up.persist("other-run", "unrelated answer");
    await settle(500);
    expect(job.status).toBe("running");

    up.wake("run-2");
    up.persist("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 3_000);
    expect(job.summary).toBe("the real answer");
  });

  it("recovers only a finished continuation's text from the transcript", async () => {
    const f = await fixture();
    const { up, gateway, state } = f;
    // An older command's wake, from before this task.
    up.wake("old-wake", "old-run");
    up.persist("old-wake", "an older answer");
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    up.yields("run-1", PROGRESS);
    // Survives a restart: recovery is what a reloaded job runs.
    await vi.waitFor(() =>
      expect(f.saved.at(-1)).toMatchObject([{ parentRunId: "run-1", yieldedRunIds: ["run-1"] }]),
    );
    const recover = (runId = "run-1") =>
      gateway.pollTranscriptForFinalText(job.sessionKey, {
        attempts: 3,
        intervalMs: 5,
        stableThreshold: 2,
        runId,
        yieldedRunIds: job.yieldedRunIds,
      });
    expect(await recover()).toBe("");
    up.wake("run-2");
    up.persist("run-2", "the real answer");
    up.prompt("other-run", "unrelated question");
    up.persist("other-run", "unrelated answer");
    up.wake("later-wake");
    up.persist("later-wake", "a later command's answer");
    expect(await recover()).toBe("the real answer");
    expect(await recover("run-2")).toBe("the real answer");
    state.active = true;
    expect(await recover()).toBe("");

    // A long session can push the yield itself out of the page.
    state.active = false;
    f.history.splice(0, f.history.findIndex((row) => row.content[0]!.text === PROGRESS) + 2);
    expect(await recover()).toBe("");
    expect(await recover("run-2")).toBe("the real answer");
  });

  it("recovers the answer of a run that waited in place instead of ending", async () => {
    const f = await fixture();
    const { up } = f;
    const job = f.sessions.submitTask({ task: "do the thing" });
    await vi.waitFor(() => expect(job.parentRunId).toBe("run-1"));
    up.yieldCall("run-1");
    up.persist("run-1", "the real answer");
    up.prompt("other-run", "unrelated question");
    up.persist("other-run", "unrelated answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 3_000);
    expect(job.summary).toBe("the real answer");
  });

  it("finds the answer in the transcript when its live frames were lost", async () => {
    const { up, job } = await yieldedJob();
    up.wake("run-2");
    up.persist("run-2", "the real answer");
    await vi.waitFor(() => expect(job.status).toBe("completed"), 3_000);
    expect(job).toMatchObject({
      summary: "the real answer",
      terminalReason: "reconciled-transcript-match",
    });
  });

  it("keeps a held `message` reply when streamed text overflows the hold", async () => {
    const { up, job, state } = await yieldedJob();
    state.active = true;
    const held: Array<() => void> = [];
    state.onLookup = (answer) => held.push(answer);
    up.wake("run-2");
    up.persist("run-2", "");
    up.tool("run-2", "message", { action: "send", message: "the full report" });
    for (let i = 0; i < 520; i++) up.streamed("run-2", `Sent ${i}`);
    up.final("run-2", "Sent.");
    await vi.waitFor(() => expect(held).not.toHaveLength(0));
    await settle();
    state.onLookup = undefined;
    for (const answer of held) answer();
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
