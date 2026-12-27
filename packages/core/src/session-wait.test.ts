import { describe, expect, it, vi } from "vite-plus/test";
import { SessionManager, resolveWaitMs } from "./session.ts";
import type { OpenClawGateway } from "./gateway.ts";

/**
 * Fake gateway whose chat() never resolves on its own — lets tests control
 * job completion (or non-completion) explicitly instead of racing a real
 * WebSocket. Matches the wait/get_task fake-clock test matrix in
 * docs/architecture/2026-07-27-multi-client-compatibility.md §7.
 */
function fakeGateway(
  chatImpl: (sessionKey: string, message: string, timeoutMs: number) => Promise<string>,
) {
  return {
    chat: chatImpl,
    close: () => {},
    // Quiet-watchdog surface: "upstream is still advancing", so a job these
    // fixtures leave running stays running instead of being reconciled.
    reconcileRun: async () => ({
      ok: true,
      changed: true,
      trailingText: "",
      snapshotKey: "active",
    }),
  } as unknown as OpenClawGateway;
}

function neverResolvingGateway() {
  return fakeGateway(() => new Promise<string>(() => {}));
}

describe("SessionManager.waitForJob — check_task wait semantics", () => {
  it("defaults to a 45s wait window when waitMs is omitted", async () => {
    vi.useFakeTimers();
    try {
      const sessions = new SessionManager(neverResolvingGateway());
      const job = sessions.submitTask({ task: "do the thing" });

      const waitPromise = sessions.waitForJob(job.jobId, 0, undefined, "wait");
      await vi.advanceTimersByTimeAsync(44_999);
      // Still running just before the deadline — the promise must not have settled.
      let settled = false;
      waitPromise.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await waitPromise;
      expect(result?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors an explicit waitMs override, shorter than the default", async () => {
    vi.useFakeTimers();
    try {
      const sessions = new SessionManager(neverResolvingGateway());
      const job = sessions.submitTask({ task: "do the thing" });

      const waitPromise = sessions.waitForJob(job.jobId, 0, undefined, "wait", 3_000);
      await vi.advanceTimersByTimeAsync(3_000);
      const result = await waitPromise;
      expect(result?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("abandons an aborted wait without cancelling the delegated task", async () => {
    const sessions = new SessionManager(neverResolvingGateway());
    const job = sessions.submitTask({ task: "keep working after the caller disconnects" });
    const controller = new AbortController();
    const waitPromise = sessions.waitForJob(
      job.jobId,
      0,
      undefined,
      "wait",
      120_000,
      controller.signal,
    );

    controller.abort();
    const result = await waitPromise;
    expect(result?.status).toBe("running");
    expect(sessions.getJob(job.jobId)?.status).toBe("running");
  });

  it("clamps an invalid (negative/NaN/huge) waitMs instead of erroring", async () => {
    vi.useFakeTimers();
    try {
      const sessions = new SessionManager(neverResolvingGateway());

      // Negative clamps up to the 1s floor.
      const jobA = sessions.submitTask({ task: "a" });
      const waitA = sessions.waitForJob(jobA.jobId, 0, undefined, "wait", -50);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await waitA)?.status).toBe("running");

      // NaN falls back to the 45s default, not an error.
      const jobB = sessions.submitTask({ task: "b" });
      const waitB = sessions.waitForJob(jobB.jobId, 0, undefined, "wait", Number.NaN);
      await vi.advanceTimersByTimeAsync(45_000);
      expect((await waitB)?.status).toBe("running");

      // A huge request clamps down to the 120s ceiling, not held open forever.
      const jobC = sessions.submitTask({ task: "c" });
      const waitC = sessions.waitForJob(jobC.jobId, 0, undefined, "wait", 999_999_999);
      await vi.advanceTimersByTimeAsync(120_000);
      expect((await waitC)?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clamps omitted and NaN waits against CLAWCONNECT_CHECK_MAX_WAIT_MS and transport bounds", () => {
    const prevWait = process.env.CLAWCONNECT_CHECK_WAIT_MS;
    const prevMax = process.env.CLAWCONNECT_CHECK_MAX_WAIT_MS;
    try {
      delete process.env.CLAWCONNECT_CHECK_WAIT_MS;
      process.env.CLAWCONNECT_CHECK_MAX_WAIT_MS = "15000";

      expect(resolveWaitMs(undefined)).toBe(15_000);
      expect(resolveWaitMs(Number.NaN)).toBe(15_000);
      expect(resolveWaitMs(120_000)).toBe(15_000);
      expect(resolveWaitMs(5_000)).toBe(5_000);
      expect(resolveWaitMs(-50)).toBe(1_000);

      // Transport bounds compose strictly with env caps: whichever ceiling is lower wins.
      process.env.CLAWCONNECT_CHECK_MAX_WAIT_MS = "45000";
      expect(resolveWaitMs(undefined, { defaultWaitMs: 20_000, maxWaitMs: 20_000 })).toBe(20_000);
      expect(resolveWaitMs(45_000, { defaultWaitMs: 20_000, maxWaitMs: 20_000 })).toBe(20_000);
      expect(resolveWaitMs(5_000, { defaultWaitMs: 20_000, maxWaitMs: 20_000 })).toBe(5_000);

      process.env.CLAWCONNECT_CHECK_MAX_WAIT_MS = "10000";
      expect(resolveWaitMs(undefined, { defaultWaitMs: 20_000, maxWaitMs: 20_000 })).toBe(10_000);
      expect(resolveWaitMs(20_000, { defaultWaitMs: 20_000, maxWaitMs: 20_000 })).toBe(10_000);

      // Subsecond caps clamp up to the 1000ms supported floor.
      expect(resolveWaitMs(undefined, { maxWaitMs: 500 })).toBe(1_000);
      expect(resolveWaitMs(500, { maxWaitMs: 500 })).toBe(1_000);
    } finally {
      if (prevWait === undefined) delete process.env.CLAWCONNECT_CHECK_WAIT_MS;
      else process.env.CLAWCONNECT_CHECK_WAIT_MS = prevWait;
      if (prevMax === undefined) delete process.env.CLAWCONNECT_CHECK_MAX_WAIT_MS;
      else process.env.CLAWCONNECT_CHECK_MAX_WAIT_MS = prevMax;
    }
  });

  it("bounds terminal lazy recovery by effectiveWaitMs and abort signal while letting recovery finish independently", async () => {
    vi.useFakeTimers();
    try {
      let resolvePoll: ((value: string | undefined) => void) | undefined;
      const gateway = {
        chat: async () => {
          throw new Error("initial failure");
        },
        pollTranscriptForFinalText: async () =>
          await new Promise<string | undefined>((resolve) => {
            resolvePoll = resolve;
          }),
        close: () => {},
        reconcileRun: async () => ({
          ok: true,
          changed: true,
          trailingText: "",
          snapshotKey: "active",
        }),
      } as unknown as OpenClawGateway;

      const sessions = new SessionManager(gateway);
      const job = sessions.submitTask({ task: "slow recovery" });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions.getJob(job.jobId)?.status).toBe("error");

      // 1) Caller abort exits promptly even while pollTranscriptForFinalText is still pending.
      const abortController = new AbortController();
      let abortedSettled = false;
      const abortedWait = sessions
        .waitForJob(job.jobId, 0, undefined, "wait", 5_000, abortController.signal, {
          defaultWaitMs: 1_000,
          maxWaitMs: 1_000,
        })
        .then((res) => {
          abortedSettled = true;
          return res;
        });
      await vi.advanceTimersByTimeAsync(50);
      expect(abortedSettled).toBe(false);
      abortController.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(abortedSettled).toBe(true);
      expect((await abortedWait)?.status).toBe("error");

      // Let the first in-flight recovery finish with nothing so cooldown can expire for the deadline test.
      resolvePoll?.(undefined);
      await vi.advanceTimersByTimeAsync(21_000);

      // 2) Caller wait cap bounds a slow terminal recovery instead of overrunning past effectiveWaitMs.
      let deadlineSettled = false;
      const deadlineWait = sessions
        .waitForJob(job.jobId, 0, undefined, "wait", 120_000, undefined, {
          defaultWaitMs: 1_000,
          maxWaitMs: 1_000,
        })
        .then((res) => {
          deadlineSettled = true;
          return res;
        });
      await vi.advanceTimersByTimeAsync(999);
      expect(deadlineSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(deadlineSettled).toBe(true);
      expect((await deadlineWait)?.status).toBe("error");

      // 3) Background recovery still finishes independently and upgrades the job.
      resolvePoll?.("recovered final answer");
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions.getJob(job.jobId)?.status).toBe("completed");
      expect(sessions.getJob(job.jobId)?.summary).toBe("recovered final answer");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the final poll timer to remaining time so waitForJob does not overshoot the deadline", async () => {
    vi.useFakeTimers();
    try {
      const sessions = new SessionManager(neverResolvingGateway());
      const job = sessions.submitTask({ task: "do the thing" });

      let settled = false;
      const waitPromise = sessions
        .waitForJob(job.jobId, 0, undefined, "wait", 1_250)
        .then((result) => {
          settled = true;
          return result;
        });

      await vi.advanceTimersByTimeAsync(1_249);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect((await waitPromise)?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns immediately on a terminal status, regardless of waitMs", async () => {
    const sessions = new SessionManager(fakeGateway(async () => "the answer"));
    const job = sessions.submitTask({ task: "do the thing" });

    // Real timers: chat() above resolves on a normal microtask/macrotask,
    // no fake-clock advancing needed — proves this doesn't wait for the window.
    await new Promise((r) => setTimeout(r, 20));
    const result = await sessions.waitForJob(job.jobId, 0, undefined, "wait", 45_000);
    expect(result?.status).toBe("completed");
  });

  it("a timeout is non-terminal: continuePolling stays true and no duplicate job is created on re-poll", async () => {
    vi.useFakeTimers();
    try {
      const sessions = new SessionManager(neverResolvingGateway());
      const job = sessions.submitTask({ task: "do the thing" });

      const waitPromise = sessions.waitForJob(job.jobId, 0, undefined, "wait", 2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await waitPromise;
      expect(result?.status).toBe("running");

      const snapshot = sessions.buildSnapshot(result!);
      expect(snapshot.continuePolling).toBe(true);
      // A wait-mode call already blocked for its full window, so it's safe
      // to call again right away — no artificial backoff outside recovery.
      expect(snapshot.retryAfterMs).toBe(0);
      expect(snapshot.nextAction).toEqual({
        tool: "check_task",
        args: { jobId: job.jobId, sessionKey: job.sessionKey },
      });

      // Re-polling the same job is safe and does not spawn a second job —
      // submitting a new task on the same (still-running) session is refused.
      const resubmit = sessions.submitTask({
        task: "do the thing again",
        sessionKey: job.sessionKey,
      });
      expect(resubmit.jobId).not.toBe(job.jobId);
      expect(resubmit.status).toBe("error");
      expect(resubmit.errorInfo?.message).toBe("session busy");
    } finally {
      vi.useRealTimers();
    }
  });

  it("suggests a 10s retryAfterMs while late-recovery is watching the transcript (still status=running)", () => {
    const sessions = new SessionManager(neverResolvingGateway());
    const job = sessions.submitTask({ task: "do the thing" });
    const liveJob = sessions.getJob(job.jobId)!;

    // Simulate the state recoverLateFinalText puts a job into: still
    // "running" (the caller keeps polling normally) but internally watching
    // the transcript on its own ~10s server-side cadence — see
    // recoverLateFinalText in session.ts.
    liveJob.recovery = {
      reason: "no_live_final_text",
      startedAt: Date.now(),
      idleTimeoutMs: 300_000,
      hardCapMs: 5_400_000,
    };

    const snapshot = sessions.buildSnapshot(liveJob);
    expect(snapshot.status).toBe("running");
    expect(snapshot.continuePolling).toBe(true);
    expect(snapshot.retryAfterMs).toBe(10_000);
  });

  it("increments pollCount on every waitForJob call", async () => {
    const sessions = new SessionManager(fakeGateway(async () => "done"));
    const job = sessions.submitTask({ task: "do the thing" });
    await new Promise((r) => setTimeout(r, 20));

    // waitForJob mutates and returns the same underlying Job record, so the
    // pollCount snapshot must be captured immediately after each call —
    // reading `first.pollCount` after the second call would see the later
    // mutation via the shared reference.
    const first = await sessions.waitForJob(job.jobId, 0, undefined, "wait", 1_000);
    const firstPollCount = first?.pollCount;
    const second = await sessions.waitForJob(job.jobId, 0, undefined, "wait", 1_000);
    expect(firstPollCount).toBe(1);
    expect(second?.pollCount).toBe(2);
  });
});

describe("get_task-equivalent immediate reads never wait", () => {
  it("resolveJob + buildSnapshot (the getTask code path) returns instantly for a running job, no waiting", async () => {
    const sessions = new SessionManager(neverResolvingGateway());
    const job = sessions.submitTask({ task: "do the thing" });

    const start = performance.now();
    const resolved = sessions.resolveJob(job.jobId);
    const snapshot = sessions.buildSnapshot(resolved!);
    const elapsedMs = performance.now() - start;

    expect(snapshot.status).toBe("running");
    expect(elapsedMs).toBeLessThan(50);
    // Unlike waitForJob, a plain resolveJob() call must not bump pollCount —
    // get_task is a read, not a poll.
    expect(resolved?.pollCount).toBe(0);
  });
});

describe("prompt storage", () => {
  it("stores the original task/context/senderName on the job, retrievable but not part of the snapshot", async () => {
    const sessions = new SessionManager(neverResolvingGateway());
    const job = sessions.submitTask({
      task: "investigate the bug",
      context: "seen in prod",
      senderName: "Jake",
    });

    expect(job.prompt).toEqual({
      task: "investigate the bug",
      context: "seen in prod",
      senderName: "Jake",
    });

    const snapshot = sessions.buildSnapshot(job);
    expect(snapshot).not.toHaveProperty("prompt");
  });
});

describe('getJobHistory — backs get_session(mode:"tasks"), the UI\'s expandable task history', () => {
  it("returns every real job submitted under a session, newest first", async () => {
    const sessions = new SessionManager(fakeGateway(async () => "first answer"));
    const first = sessions.submitTask({ task: "first ask" });
    await new Promise((r) => setTimeout(r, 20));
    await sessions.waitForJob(first.jobId, 0, undefined, "wait", 1_000);
    expect(sessions.getJob(first.jobId)?.status).toBe("completed");

    // The session is terminal now, so a second submit on the same
    // sessionKey is allowed (not refused as busy).
    const second = sessions.submitTask({ task: "second ask", sessionKey: first.sessionKey });
    expect(second.status).toBe("running");

    const history = sessions.getJobHistory(first.sessionKey);
    expect(history.map((j) => j.jobId)).toEqual([second.jobId, first.jobId]);
  });

  it("returns an empty array for a session with no history", () => {
    const sessions = new SessionManager(neverResolvingGateway());
    expect(sessions.getJobHistory("no-such-session")).toEqual([]);
  });

  it("never includes a busy-rejected submission in the history — only real dispatched work", () => {
    const sessions = new SessionManager(neverResolvingGateway());
    const first = sessions.submitTask({ task: "first ask" });
    const rejected = sessions.submitTask({
      task: "second ask, while first still running",
      sessionKey: first.sessionKey,
    });
    expect(rejected.errorInfo?.message).toBe("session busy");

    const history = sessions.getJobHistory(first.sessionKey);
    expect(history.map((j) => j.jobId)).toEqual([first.jobId]);
  });
});
