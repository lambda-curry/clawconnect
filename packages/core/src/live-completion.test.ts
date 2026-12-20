import { mkdtempSync } from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WebSocketServer } from "ws";

/**
 * A live-only submission reads nothing but its own live stream.
 *
 * The SessionManager half uses a gateway that records EVERY method anyone
 * calls on it besides chat() — so a recovery path this file does not know
 * about still shows up, instead of only the ones it thought to stub. The
 * OpenClawGateway half runs the real class against a WebSocket fixture and
 * reads the RPCs off the wire.
 *
 * HOME moves before the import: the gateway writes its device identity there.
 */
process.env.HOME = mkdtempSync(join(tmpdir(), "clawconnect-live-only-"));
process.env.CLAWCONNECT_STREAM_CLOSE_GRACE_MS = "50";
const { SessionManager, RECONCILE_QUIET_MS } = await import("./session.ts");
const { OpenClawGateway } = await import("./gateway.ts");
const { NO_SUMMARY_SENTINEL, ParentObservationTimeoutError } = await import("./types.ts");
type PersistedJob = import("./job-store.ts").PersistedJob;
type JobStore = import("./job-store.ts").JobStore;

type ChatCall = {
  options?: { liveOnly?: boolean; signal?: AbortSignal };
  resolve: (v: string) => void;
  reject: (e: Error) => void;
};

/** chat() is scripted; every other member access that gets CALLED is recorded. */
function recordingGateway() {
  const chats: ChatCall[] = [];
  const otherCalls: string[] = [];
  const target = {
    chat(
      _sessionKey: string,
      _message: string,
      _timeoutMs: number,
      _onEvent?: unknown,
      onRunId?: (runId: string) => void,
      _onTranscriptState?: unknown,
      options?: { liveOnly?: boolean; signal?: AbortSignal },
    ) {
      onRunId?.("run-1");
      return new Promise<string>((resolve, reject) => chats.push({ options, resolve, reject }));
    },
  };
  // stopTranscriptWatch only tears down; it reads nothing, and setOutcome
  // calls it for every job. Everything else is a read we want to see.
  const allowed = new Set(["chat", "stopTranscriptWatch", "then"]);
  const gateway = new Proxy(target, {
    get(t, prop) {
      if (prop === "chat") return t.chat.bind(t);
      if (typeof prop !== "string" || allowed.has(prop)) return undefined;
      return (..._args: unknown[]) => {
        otherCalls.push(prop);
        return new Promise(() => {});
      };
    },
  }) as unknown as import("./gateway.ts").OpenClawGateway;
  return { gateway, chats, otherCalls };
}

function memoryStore(initial: PersistedJob[] = []): JobStore & { saves: PersistedJob[][] } {
  let current = initial;
  const saves: PersistedJob[][] = [];
  return {
    saves,
    load: () => current,
    save: (jobs) => {
      current = jobs;
      saves.push(jobs);
    },
  };
}

const zeroPaths = {
  watchdogArmed: 0,
  reconcileRounds: 0,
  transcriptRecoveries: 0,
  restartRecoveries: 0,
  terminalRechecks: 0,
  waitForJobCalls: 0,
};

const managers: Array<{ close(): void }> = [];
afterEach(() => {
  managers.splice(0).forEach((m) => m.close());
  vi.useRealTimers();
});

function manager(store?: JobStore) {
  const g = recordingGateway();
  const sessions = new SessionManager(g.gateway, "main", store);
  managers.push(sessions);
  return { ...g, sessions };
}

describe("SessionManager live-only submissions", () => {
  it("never arms the watchdog, even far past the quiet threshold, and completes exactly once", async () => {
    vi.useFakeTimers();
    const { sessions, chats, otherCalls } = manager();
    const completions: string[] = [];
    const job = sessions.submitTask(
      { task: "t" },
      { liveOnly: { onCompleted: (c) => completions.push(c.taskId) } },
    );
    expect(chats[0]?.options?.liveOnly).toBe(true);

    await vi.advanceTimersByTimeAsync(RECONCILE_QUIET_MS * 5);
    expect(job.status).toBe("running");
    expect(otherCalls).toEqual([]);

    chats[0]!.resolve("the answer");
    await vi.advanceTimersByTimeAsync(0);
    expect(job.status).toBe("completed");
    expect(completions).toEqual([job.jobId]);
    expect(sessions.pathCounts()).toEqual(zeroPaths);
    expect(otherCalls).toEqual([]);
  });

  it.each([
    ["an empty final", (c: ChatCall) => c.resolve(NO_SUMMARY_SENTINEL), "live-only-no-final"],
    ["a dropped connection's grace handoff", (c: ChatCall) => c.resolve(""), "live-only-no-final"],
    [
      "the observation window elapsing",
      (c: ChatCall) => c.reject(new ParentObservationTimeoutError(1_000)),
      "live-only-observation-timeout",
    ],
    ["an upstream error", (c: ChatCall) => c.reject(new Error("OpenClaw task error")), "chat-error"],
  ])("fails closed on %s — no recovery, no completion event", async (_label, settle, reason) => {
    const { sessions, chats, otherCalls } = manager();
    const completions: string[] = [];
    const job = sessions.submitTask(
      { task: "t" },
      { liveOnly: { onCompleted: (c) => completions.push(c.taskId) } },
    );
    settle(chats[0]!);
    await new Promise((r) => setImmediate(r));
    expect(job.status).toBe("error");
    expect(job.terminalReason).toBe(reason);
    expect(completions).toEqual([]);

    // A later status read must not turn into a transcript re-check either.
    await sessions.waitForJob(job.jobId);
    expect(sessions.pathCounts()).toEqual({ ...zeroPaths, waitForJobCalls: 1 });
    expect(otherCalls).toEqual([]);
  });

  it("is never written to the job store, so a restart has nothing to recover", async () => {
    const store = memoryStore();
    const { sessions, chats } = manager(store);
    sessions.submitTask({ task: "t" }, { liveOnly: { onCompleted: () => {} } });
    expect(store.saves.length).toBeGreaterThan(0);
    expect(store.saves.every((jobs) => jobs.length === 0)).toBe(true);
    chats[0]!.resolve("done");

    const restarted = manager(store);
    expect(restarted.sessions.pathCounts().restartRecoveries).toBe(0);
    expect(restarted.otherCalls).toEqual([]);
  });

  it("negative control: the same counters and recorder DO see an ordinary submission's recovery", async () => {
    vi.useFakeTimers();
    const store = memoryStore();
    const { sessions, chats, otherCalls } = manager(store);
    const job = sessions.submitTask({ task: "t" });
    expect(chats[0]?.options?.liveOnly).toBeUndefined();
    expect(sessions.pathCounts().watchdogArmed).toBe(1);
    expect(store.saves.at(-1)?.map((j) => j.jobId)).toEqual([job.jobId]);

    await vi.advanceTimersByTimeAsync(RECONCILE_QUIET_MS + 1_000);
    expect(sessions.pathCounts().reconcileRounds).toBe(1);
    expect(otherCalls).toContain("reconcileRun");

    chats[0]!.resolve(NO_SUMMARY_SENTINEL);
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.pathCounts().transcriptRecoveries).toBe(1);

    const restarted = manager(store);
    expect(restarted.sessions.pathCounts().restartRecoveries).toBe(1);
  });
});

/** The real OpenClawGateway against a socket that records every RPC. */
async function wireFixture(onSend: (send: (frame: object) => void, id: string) => void) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const rpcs: string[] = [];
  wss.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }));
    socket.on("message", (raw: Buffer) => {
      const frame = JSON.parse(raw.toString()) as { id: string; method: string };
      rpcs.push(frame.method);
      const send = (f: object) => socket.send(JSON.stringify(f));
      if (frame.method === "connect") return send({ type: "res", id: frame.id, ok: true, payload: {} });
      if (frame.method === "chat.send") return onSend(send, frame.id);
      if (frame.method === "chat.abort") {
        return send({ type: "res", id: frame.id, ok: true, payload: { ok: true, aborted: true } });
      }
      send({ type: "res", id: frame.id, ok: true, payload: { messages: [], hasMore: false } });
    });
  });
  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    rpcs,
    drop: () => wss.clients.forEach((c) => c.terminate()),
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

const chatFinal = (text: string) => ({
  type: "event",
  event: "chat",
  payload: { runId: "run-1", sessionKey: "s", state: "final", message: { content: text ? [{ type: "text", text }] : [] } },
});
const chatDelta = (text: string) => ({
  type: "event",
  event: "chat",
  payload: { runId: "run-1", sessionKey: "s", state: "delta", message: { content: [{ type: "text", text }] } },
});
const agentFrame = (stream: string, data: Record<string, unknown>) => ({
  type: "event",
  event: "agent",
  payload: { runId: "run-1", stream, data },
});

/** What a gateway still holds for a run after chat() settled — listeners that never let go. */
const listenersHeld = (gateway: InstanceType<typeof OpenClawGateway>) => {
  const g = gateway as unknown as { subscribers: Map<string, unknown>; streamCloseListeners: Set<unknown> };
  return { subscribers: g.subscribers.size, streamCloseListeners: g.streamCloseListeners.size };
};

/** The real gateway and SessionManager together, so the outcome and the wire are both observable. */
async function liveStack(script: (send: (frame: object) => void, id: string) => void) {
  const fx = await wireFixture(script);
  const gateway = new OpenClawGateway({ url: fx.url, token: "t" });
  const sessions = new SessionManager(gateway, "main");
  const completions: string[] = [];
  const job = sessions.submitTask(
    { task: "t" },
    { liveOnly: { onCompleted: (c) => completions.push(c.taskId) } },
  );
  return {
    fx,
    gateway,
    sessions,
    job,
    completions,
    close: async () => {
      sessions.close();
      gateway.close();
      await fx.close();
    },
  };
}

const until = async (cond: () => boolean, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("live-only: an empty final never publishes held partial text", () => {
  it.each([
    ["delta text", chatDelta("unfinished part")],
    ["assistant stream text", agentFrame("assistant", { text: "unfinished part" })],
    [
      "captured message-tool content",
      agentFrame("tool", { phase: "start", name: "message", args: { message: "unfinished part" } }),
    ],
  ])("after %s — unsuccessful, no completion event, no transcript read", async (_label, held) => {
    const stack = await liveStack((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      setTimeout(() => {
        send(held);
        send(chatFinal(""));
      }, 30);
    });
    try {
      await until(() => stack.job.status !== "running");
      expect(stack.job.status).toBe("error");
      expect(stack.job.terminalReason).toBe("live-only-no-final");
      expect(stack.job.upstreamState).toBe("connected");
      expect(stack.sessions.getSessionState(stack.job.sessionKey)?.recommendedNextStep).toContain(
        "Inspect the session upstream before re-submitting",
      );
      expect(stack.job.summary ?? "").not.toContain("unfinished part");
      expect(stack.completions).toEqual([]);
      expect(stack.fx.rpcs).toEqual(["connect", "chat.send"]);
      expect(stack.sessions.pathCounts()).toEqual(zeroPaths);
    } finally {
      await stack.close();
    }
  });

  it("negative control: the same held text followed by a final WITH text completes and publishes", async () => {
    const stack = await liveStack((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      setTimeout(() => {
        send(chatDelta("unfinished part"));
        send(chatFinal("the whole answer"));
      }, 30);
    });
    try {
      await until(() => stack.job.status !== "running");
      expect(stack.job.status).toBe("completed");
      expect(stack.completions).toEqual([stack.job.jobId]);
    } finally {
      await stack.close();
    }
  });

  it("rejects a whitespace-only final frame without publishing or reading transcript", async () => {
    const stack = await liveStack((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      setTimeout(() => {
        send(chatDelta("partial"));
        send(chatFinal("   \n\t  "));
      }, 30);
    });
    try {
      await until(() => stack.job.status !== "running");
      expect(stack.job.status).toBe("error");
      expect(stack.job.terminalReason).toBe("live-only-no-final");
      expect(stack.job.upstreamState).toBe("connected");
      expect(stack.sessions.getSessionState(stack.job.sessionKey)?.recommendedNextStep).toContain(
        "Inspect the session upstream before re-submitting",
      );
      expect(stack.completions).toEqual([]);
      expect(stack.fx.rpcs).toEqual(["connect", "chat.send"]);
      expect(stack.sessions.pathCounts()).toEqual(zeroPaths);
    } finally {
      await stack.close();
    }
  });

  it("returns only the final frame's own text even when a message tool call was captured", async () => {
    const stack = await liveStack((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      setTimeout(() => {
        send(agentFrame("tool", { phase: "start", name: "message", args: { message: "tool reply body" } }));
        send(chatFinal("final frame text"));
      }, 30);
    });
    try {
      await until(() => stack.job.status !== "running");
      expect(stack.job.status).toBe("completed");
      expect(stack.job.summary).toBe("final frame text");
      expect(stack.completions).toEqual([stack.job.jobId]);
      expect(stack.fx.rpcs).toEqual(["connect", "chat.send"]);
      expect(stack.sessions.pathCounts()).toEqual(zeroPaths);
    } finally {
      await stack.close();
    }
  });
});

describe("live-only: a confirmed cancellation releases the observation at once", () => {
  it("leaves no gateway subscriber or stream-close listener behind, with no terminal frame", async () => {
    // chat.abort is confirmed, and the fixture never sends the run's terminal frame.
    const stack = await liveStack((send, id) => send({ type: "res", id, ok: true, payload: { runId: "run-1" } }));
    try {
      await until(() => stack.job.parentRunId === "run-1");
      expect(listenersHeld(stack.gateway)).toEqual({ subscribers: 2, streamCloseListeners: 1 });

      await stack.sessions.requestCancel(stack.job.jobId);
      expect(stack.job.status).toBe("cancelled");
      expect(listenersHeld(stack.gateway)).toEqual({ subscribers: 0, streamCloseListeners: 0 });
      expect(stack.completions).toEqual([]);
      expect(stack.fx.rpcs).toEqual(["connect", "chat.send", "chat.abort"]);
    } finally {
      await stack.close();
    }
  });
});

describe("OpenClawGateway.chat liveOnly", () => {
  it("subscribes to no transcript and resolves a final that raced ahead of the send ack", async () => {
    const fx = await wireFixture((send, id) => {
      send(chatFinal("early"));
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
    });
    const gateway = new OpenClawGateway({ url: fx.url, token: "t" });
    try {
      await expect(
        gateway.chat("s", "m", 5_000, undefined, undefined, undefined, { liveOnly: true }),
      ).resolves.toBe("early");
      expect(fx.rpcs).toEqual(["connect", "chat.send"]);
    } finally {
      gateway.close();
      await fx.close();
    }
  });

  it("resolves the sentinel for an empty final without reading chat.history", async () => {
    const fx = await wireFixture((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      send(chatFinal(""));
    });
    const gateway = new OpenClawGateway({ url: fx.url, token: "t" });
    try {
      await expect(
        gateway.chat("s", "m", 5_000, undefined, undefined, undefined, { liveOnly: true }),
      ).resolves.toBe(NO_SUMMARY_SENTINEL);
      expect(fx.rpcs).toEqual(["connect", "chat.send"]);
    } finally {
      gateway.close();
      await fx.close();
    }
  });

  it("hands a dropped socket to the caller as the sentinel, with no read on the way", async () => {
    let drop!: () => void;
    const fx = await wireFixture((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      setImmediate(() => drop());
    });
    drop = fx.drop;
    const gateway = new OpenClawGateway({ url: fx.url, token: "t" });
    try {
      await expect(
        gateway.chat("s", "m", 5_000, undefined, undefined, undefined, { liveOnly: true }),
      ).resolves.toBe(NO_SUMMARY_SENTINEL);
      expect(fx.rpcs.filter((m) => m !== "connect")).toEqual(["chat.send"]);
    } finally {
      gateway.close();
      await fx.close();
    }
  });

  it("negative control: without liveOnly the same empty final DOES read chat.history", async () => {
    const fx = await wireFixture((send, id) => {
      send({ type: "res", id, ok: true, payload: { runId: "run-1" } });
      setTimeout(() => send(chatFinal("")), 50);
    });
    const gateway = new OpenClawGateway({ url: fx.url, token: "t" });
    try {
      await gateway.chat("s", "m", 5_000);
      expect(fx.rpcs).toContain("chat.history");
    } finally {
      gateway.close();
      await fx.close();
    }
  });
});
