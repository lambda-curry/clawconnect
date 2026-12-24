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
 * another caller submits is an ordinary turn; the turn OpenClaw starts itself
 * has its first transcript row marked with what woke it.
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
  const wokenBy = new Map<string, string>();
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
    socket?.send(JSON.stringify({ type: "event", event: name, payload: { sessionKey, ...payload } }));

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
        const answer = (ok = true) =>
          ok
            ? reply(true, { messages: history, sessionInfo: { hasActiveRun: state.active } })
            : reply(false, { message: "unavailable" });
        const intercept = f.params.maxChars === 1_000 ? state.onLookup : state.onRead;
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
    /** OpenClaw starts a run itself; `source` is what it says woke it. */
    wake: (runId: string, source = "exec") => {
      wokenBy.set(runId, source);
      up.start(runId);
    },
    start: (runId: string) =>
      event("agent", { runId, stream: "lifecycle", data: { phase: "start" } }),
    tool: (runId: string, name: string, args: Record<string, unknown>) =>
      event("agent", { runId, stream: "tool", data: { phase: "start", name, args } }),
    streamed: (runId: string, body: string) =>
      event("agent", { runId, stream: "assistant", data: { text: body } }),
    delta: (runId: string, body: string) =>
      event("chat", { runId, state: "delta", message: { content: text(body) } }),
    row: (runId: string, row: Row) => {
      const source = wokenBy.get(runId);
      wokenBy.delete(runId);
      history.push({ ...row, __openclaw: { runId, ...(source && { continuation: { source } }) } });
    },
    persist: (runId: string, body: string) =>
      up.row(runId, { role: "assistant", content: text(body) }),
    final: (runId: string, body: string) => {
      up.persist(runId, body);
      up.liveFinal(runId, body);
    },
    liveFinal: (runId: string, body: string) =>
      event("chat", { runId, state: "final", stopReason: "stop", message: { content: text(body) } }),
    yields: (runId: string, body: string) => {
      up.persist(runId, body);
      up.row(runId, { role: "toolResult", toolName: "sessions_yield", content: text("{}") });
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

    up.wake("run-3");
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

    up.wake("run-2");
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

  it("accepts a child session's wake", async () => {
    const { up, job } = await yieldedJob();
    up.wake("announce:child", "subagent");
    up.final("announce:child", "the child's result");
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
    up.wake("restarted", "restart");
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

  it("claims no wake once another caller is waiting on background work too", async () => {
    const { up, job } = await yieldedJob();
    up.prompt("other-run", "run something slow");
    up.start("other-run");
    up.yields("other-run", "Running yours too.");
    up.wake("someone's");
    up.final("someone's", "whose command was this");
    await settle();
    expect(job.status).toBe("running");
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
    const { up, job, state } = await yieldedJob();
    const held: Array<() => void> = [];
    state.onLookup = (answer) => held.push(answer);
    up.wake("run-2");
    up.yields("run-2", "Waiting for step two.");
    up.wake("run-3");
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

  it("recovers only a finished continuation's text from the transcript", async () => {
    const f = await fixture();
    const { up, gateway, state } = f;
    // An older command's wake, from before this task.
    up.wake("old-wake");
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
    let place: (() => void) | undefined;
    state.onLookup = (answer) => (place = answer);
    up.wake("run-2");
    up.persist("run-2", "");
    up.tool("run-2", "message", { action: "send", message: "the full report" });
    for (let i = 0; i < 520; i++) up.streamed("run-2", `Sent ${i}`);
    up.final("run-2", "Sent.");
    await vi.waitFor(() => expect(place).toBeDefined());
    await settle();
    state.onLookup = undefined;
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
