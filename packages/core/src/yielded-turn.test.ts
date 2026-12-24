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
 * `yielded: true` with progress text, the continuation is a new run whose
 * prompt is not in `chat.history`, and a run another caller starts has its
 * prompt there under `<runId>:user`.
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
  const state = { historyReadable: true };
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
        return state.historyReadable
          ? reply(true, { messages: history, hasMore: false })
          : reply(false, { message: "unavailable" });
      }
      if (f.method === "chat.abort") {
        aborts.push(f.params);
        return reply(true, { ok: true, aborted: true });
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
    start: (runId: string) =>
      event("agent", { runId, stream: "lifecycle", data: { phase: "start" } }),
    delta: (runId: string, body: string) =>
      event("chat", { runId, state: "delta", message: { content: text(body) } }),
    final: (runId: string, body: string) => {
      history.push({ role: "assistant", content: text(body), __openclaw: { runId } });
      event("chat", { runId, state: "final", stopReason: "stop", message: { content: text(body) } });
    },
    yields: (runId: string, body: string) => {
      history.push(
        { role: "assistant", content: text(body), __openclaw: { runId } },
        { role: "toolResult", content: text('{"status":"yielded"}'), __openclaw: { runId } },
      );
      event("agent", { runId, stream: "lifecycle", data: { phase: "end", yielded: true } });
      event("chat", {
        runId,
        state: "final",
        stopReason: "end_turn",
        yielded: true,
        message: { content: text(body) },
      });
    },
    error: (runId: string, errorMessage: string) =>
      event("chat", { runId, state: "error", errorMessage }),
  };

  const gateway = new OpenClawGateway({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    token: "t",
  });
  const sessions = new SessionManager(gateway, "main");
  cleanups.push(async () => {
    sessions.close();
    gateway.close();
    wss.clients.forEach((c) => c.terminate());
    await new Promise<void>((r) => wss.close(() => r()));
  });
  return { gateway, sessions, up, aborts, state, sends: () => sends };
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

  it("does not adopt a run it cannot place", async () => {
    const { up, job, state } = await yieldedJob();
    state.historyReadable = false;
    up.start("run-2");
    up.final("run-2", "whose answer is this");
    await vi.waitFor(() => expect(job.recovery?.reason).toBe("no_live_final_text"));
    expect(job.status).toBe("running");
  });

  it("is still bounded by the observation window when nothing resumes it", async () => {
    const { gateway, up } = await fixture();
    const reply = gateway.chat("agent:main:main:thread:t", "hi", 300, undefined, () =>
      setTimeout(() => up.yields("run-1", PROGRESS), 0),
    );
    await expect(reply).rejects.toBeInstanceOf(ParentObservationTimeoutError);
  });
});
