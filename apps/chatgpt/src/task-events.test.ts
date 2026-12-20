import { mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

/**
 * The task-events pilot against the REAL stack: createApp's HTTP surface,
 * GatewayPool, SessionManager and OpenClawGateway, talking over a loopback
 * WebSocket to an in-process OpenClaw protocol fixture. Only the agent host
 * is faked here (events-pilot.ts drives a real one).
 *
 * The gateway writes its device identity under HOME at connect time, so HOME
 * moves to a scratch dir before anything imports core.
 */
process.env.HOME = mkdtempSync(join(tmpdir(), "clawconnect-task-events-"));
const { createApp } = await import("./app.ts");
const { startOpenClawFixture } = await import("../test/openclaw-fixture.ts");
const { CRASH_POINTS, ContinuationStore, Receiver, continuationPrompt } = await import(
  "../test/events-host.ts"
);
const { startMcpCaptureProxy, findViolations, countPolls } = await import("../test/zero-poll.ts");
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
const { z } = await import("zod");
const { EventsClientExtension } = await import("@modelcontextprotocol/client/ext/events");

type HostPort = import("../test/events-host.ts").HostPort;
type CrashPoint = import("../test/events-host.ts").CrashPoint;
type ReceiverT = InstanceType<typeof Receiver>;

const TOKENS = { alice: "tok-alice", bob: "tok-bob", carol: "tok-carol" };
const SHARED = "shared-pass";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  delete process.env.MCP_USER_TOKENS;
  delete process.env.PUBLIC_MCP_PASS;
  delete process.env.ENABLE_CHATGPT_UI_WIDGET;
  delete process.env.MCP_USER_TOKENS_FILE;
});

const until = async (cond: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function startStack(
  opts: {
    taskEvents?: false | import("./task-events.ts").TaskEventsOptions;
    widget?: boolean;
    /** No credential gate at all: every caller is anonymous. */
    open?: boolean;
    /** Personal tokens come from this JSON file instead of the env. */
    tokensFile?: string;
    /** Keep MCP_USER_TOKENS loaded alongside tokensFile. */
    envTokens?: boolean;
  } = {},
) {
  if (opts.tokensFile) process.env.MCP_USER_TOKENS_FILE = opts.tokensFile;
  if ((!opts.tokensFile || opts.envTokens) && !opts.open) {
    process.env.MCP_USER_TOKENS = Object.entries(TOKENS)
      .map(([name, tok]) => `${name}:${tok}`)
      .join(",");
  }
  if (!opts.open) process.env.PUBLIC_MCP_PASS = SHARED;
  if (opts.widget) process.env.ENABLE_CHATGPT_UI_WIDGET = "true";
  const fixture = await startOpenClawFixture();
  cleanups.push(() => fixture.close());
  const jobStoreDir = mkdtempSync(join(tmpdir(), "clawconnect-task-events-jobs-"));
  cleanups.push(() => rmSync(jobStoreDir, { recursive: true, force: true }));
  const registry = {
    default: "alpha",
    source: "env" as const,
    agents: [
      { id: "alpha", url: fixture.url, password: "pw", openclawAgentId: "main" },
      { id: "beta", url: fixture.url, password: "pw", openclawAgentId: "other" },
    ],
    groups: { team: ["alpha", "beta"] },
    groupLabels: {},
  };
  const app = createApp(registry, {
    jobStoreDir,
    widgetHtmlPath: join(jobStoreDir, "no-widget.html"),
    ...(opts.taskEvents === false
      ? {}
      : {
          taskEvents: opts.taskEvents ?? {
            grants: [
              { principal: "alice", agent: "alpha" },
              { principal: "bob", agent: "alpha" },
            ],
          },
        }),
  });
  cleanups.push(() => app.pool.closeAll());
  const server: Server = createServer(app.requestListener);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  const appPort = (server.address() as AddressInfo).port;
  const proxy = await startMcpCaptureProxy(appPort);
  cleanups.push(() => proxy.close());
  const base = `http://127.0.0.1:${proxy.port}/mcp`;
  return { app, fixture, proxy, base, jobStoreDir };
}

const MODERN = "2026-07-28";
const LEGACY = "legacy";

async function mcpClient(
  url: string,
  token?: string,
  events?: InstanceType<typeof EventsClientExtension>,
  version = MODERN,
) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  const client = new Client(
    { name: "task-events-test", version: "0.0.0" },
    {
      capabilities: {},
      versionNegotiation: version === LEGACY ? { mode: "legacy" } : { mode: { pin: version } },
      ...(events ? { extensions: [events] } : {}),
    },
  );
  await client.connect(transport);
  cleanups.push(() => client.close());
  return client;
}

/**
 * run_task from a client that declared the Events extension on a URL scoped
 * to `agent` — the only kind of request that may submit live-only. `query`
 * overrides the scope; `optIn: false` submits as an ordinary modern client.
 */
async function runTask(
  base: string,
  token: string,
  agent = "alpha",
  extra: Record<string, unknown> = {},
  version = MODERN,
  opts: { query?: string; optIn?: boolean } = {},
) {
  const client = await mcpClient(
    `${base}${opts.query ?? `?agent=${agent}`}`,
    token,
    opts.optIn === false ? undefined : new EventsClientExtension(),
    version,
  );
  const result = await client.callTool({
    name: "run_task",
    arguments: { task: "do it", agent, ...extra },
  });
  const sc = result.structuredContent as { taskId: string } | undefined;
  if (!sc?.taskId) throw new Error(`run_task failed: ${JSON.stringify(result.content)}`);
  return sc.taskId;
}

/** An agent host whose turns complete on their own with the nonce marker. */
class FakeHost implements HostPort {
  idle = new Map<string, boolean>();
  turnStarts: Array<{ threadId: string; text: string; turnId: string }> = [];
  done: Array<{ threadId: string; turnId: string; output: string }> = [];
  receivers = new Set<ReceiverT>();
  isIdle(threadId: string) {
    return this.idle.get(threadId) === true;
  }
  async startTurn(threadId: string, text: string) {
    if (!this.isIdle(threadId)) throw new Error("thread busy");
    this.idle.set(threadId, false);
    const turnId = `turn-${this.turnStarts.length + 1}`;
    this.turnStarts.push({ threadId, text, turnId });
    setImmediate(() => {
      const output = /CONTINUED-[\w-]+/.exec(text)?.[0] ?? "";
      this.done.push({ threadId, turnId, output });
      this.idle.set(threadId, true);
      for (const r of this.receivers) void r.onTurnCompleted(turnId, output).catch(() => {});
    });
    return { turnId };
  }
  completedTurns() {
    return [...this.done];
  }
  async setIdle(threadId: string) {
    this.idle.set(threadId, true);
    for (const r of this.receivers) await r.onIdle().catch(() => {});
  }
}

function newDb() {
  const dir = mkdtempSync(join(tmpdir(), "clawconnect-receiver-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "receiver.sqlite");
}

function receiverFor(
  stack: Awaited<ReturnType<typeof startStack>>,
  host: FakeHost,
  dbPath: string,
  opts: {
    id?: string;
    key?: string;
    token?: string;
    crashAt?: CrashPoint;
    agent?: string;
    startTurnTimeoutMs?: number;
  } = {},
) {
  const store = new ContinuationStore(dbPath);
  cleanups.push(() => store.close());
  const trace: Array<{ phase: string; data?: Record<string, unknown> }> = [];
  const receiver = new Receiver({
    store,
    receiverId: opts.id ?? "r1",
    key: opts.key ?? "sub-1",
    url: `${stack.base}?agent=${opts.agent ?? "alpha"}`,
    token: opts.token ?? TOKENS.alice,
    host,
    trace: (phase, data) => trace.push({ phase, data }),
    crashAt: opts.crashAt,
    ...(opts.startTurnTimeoutMs ? { startTurnTimeoutMs: opts.startTurnTimeoutMs } : {}),
  });
  host.receivers.add(receiver);
  cleanups.push(async () => {
    host.receivers.delete(receiver);
    await receiver.close();
  });
  return { receiver, store, trace };
}

function captures(stack: Awaited<ReturnType<typeof startStack>>, host: FakeHost, expectedWakes: number) {
  return {
    mcp: stack.proxy.calls,
    gateway: stack.fixture.rpcs,
    core: stack.app.pool.forAgent("alpha").sessions.pathCounts(),
    host: { turnStarts: host.turnStarts.length, turnCompletions: host.done.length, expectedWakes },
  };
}

type Stack = Awaited<ReturnType<typeof startStack>>;
type Trace = Array<{ phase: string; data?: Record<string, unknown> }>;

const phases = (trace: Trace, phase: string) => trace.filter((t) => t.phase === phase);
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

/** Registers the continuation (rule 1), marks the thread idle, and starts the receiver. */
async function armedReceiver(
  stack: Stack,
  host: FakeHost,
  dbPath = newDb(),
  opts: Parameters<typeof receiverFor>[3] & { threadId?: string; idle?: boolean } = {},
) {
  const r = receiverFor(stack, host, dbPath, opts);
  const key = opts.key ?? "sub-1";
  const threadId = opts.threadId ?? "thread-A";
  const sub = r.store.registerContinuation({ key, agent: opts.agent ?? "alpha", threadId });
  if (opts.idle !== false) host.idle.set(threadId, true);
  await r.receiver.start();
  return { ...r, sub, key, threadId, dbPath };
}

/** run_task, bind the answer, release the upstream final. */
async function completeTask(
  stack: Stack,
  bind: Array<{ store: InstanceType<typeof ContinuationStore>; receiver: ReceiverT; key?: string }>,
  token = TOKENS.alice,
  extra: Record<string, unknown> = {},
) {
  const runPromise = stack.fixture.nextRun();
  const taskId = await runTask(stack.base, token, "alpha", extra);
  for (const b of bind) {
    b.store.bindTask(b.key ?? "sub-1", taskId);
    await b.receiver.onTaskBound();
  }
  stack.fixture.releaseFinal(await runPromise, "all done");
  return taskId;
}

/** The SEP error code a subscribe attempt ends with, whether at subscribe() or on the first read. */
async function subscribeCode(
  url: string,
  token: string | undefined,
  args: Record<string, unknown> = { agent: "alpha" },
): Promise<number | "subscribed"> {
  const events = new EventsClientExtension();
  const client = await mcpClient(url, token, events);
  try {
    const sub = await events.subscribe({
      name: "task.completed",
      arguments: args,
      delivery: "push",
    });
    cleanups.push(() => sub.cancel().catch(() => {}));
    const first = sub[Symbol.asyncIterator]().next();
    const outcome = await Promise.race([first.then(() => "subscribed" as const), settle(400).then(() => "subscribed" as const)]);
    return outcome;
  } catch (err) {
    return (err as { code: number }).code;
  } finally {
    void client;
  }
}

async function rawCode(url: string, token: string, method: string, params: Record<string, unknown>, version = MODERN) {
  const client = await mcpClient(url, token, undefined, version);
  try {
    await client.request({ method, params } as never, z.looseObject({}));
    return "ok";
  } catch (err) {
    // A modern-era unknown method comes back as HTTP 404 carrying the JSON-RPC error body.
    const { code, data } = err as { code: number | string; data?: { status?: number; text?: string } };
    if (typeof code === "number") return code;
    const body = data?.text ? (JSON.parse(data.text) as { error?: { code?: number } }) : undefined;
    return body?.error?.code ?? code;
  }
}

describe("task.completed push events — delivery", () => {
  it("one completion wakes one idle thread once, with zero polls at all four boundaries", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const { receiver, store, sub } = await armedReceiver(stack, host);

    const taskId = await completeTask(stack, [{ store, receiver }]);

    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    const [dispatch] = store.dispatches("thread-A");
    expect(dispatch).toMatchObject({ taskId, state: "completed", output: `CONTINUED-${sub.nonce}` });
    expect(host.turnStarts).toEqual([
      { threadId: "thread-A", text: continuationPrompt(sub.nonce), turnId: "turn-1" },
    ]);
    expect(findViolations(captures(stack, host, 1))).toEqual([]);
    // The zero-poll verdict is only meaningful if each boundary saw the real traffic.
    const methods = stack.proxy.calls.map((c) => c.tool ?? c.method);
    expect(methods).toContain("events/stream");
    expect(methods).toContain("run_task");
    expect(stack.fixture.rpcs.map((r) => r.method)).toContain("chat.send");
    expect(stack.app.taskEvents?.counters.published).toBe(1);
  });

  it("the payload names the task and nothing else", async () => {
    const stack = await startStack();
    const events = new EventsClientExtension();
    await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice, events);
    const sub = await events.subscribe<Record<string, unknown>>({
      name: "task.completed",
      arguments: { agent: "alpha" },
      delivery: "push",
    });
    cleanups.push(() => sub.cancel().catch(() => {}));
    const next = sub[Symbol.asyncIterator]().next();
    const runPromise = stack.fixture.nextRun();
    const taskId = await runTask(stack.base, TOKENS.alice, "alpha", { context: "SECRET-CONTEXT" });
    stack.fixture.releaseFinal(await runPromise, "UPSTREAM-SUMMARY-TEXT");
    const { value } = await next;
    expect(value!.eventId).toBe(`task.completed/${taskId}`);
    expect(value!.data).toEqual({ taskId, agent: "alpha", status: "completed" });
    expect(JSON.stringify(value)).not.toMatch(/SECRET-CONTEXT|UPSTREAM-SUMMARY-TEXT|alice|sessionKey/);
  });

  it("two concurrent receivers both receive it; exactly one claims and one turn starts", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const dbPath = newDb();
    const a = await armedReceiver(stack, host, dbPath, { id: "r1" });
    const b = receiverFor(stack, host, dbPath, { id: "r2" });
    await b.receiver.start();

    await completeTask(stack, [a, b]);
    await until(() => a.store.dispatches("thread-A")[0]?.state === "completed");
    await until(() => phases(b.trace, "event_received").length === 1);
    await settle();

    expect(phases(a.trace, "event_received")).toHaveLength(1);
    expect(phases(b.trace, "event_received")).toHaveLength(1);
    const committed = [...phases(a.trace, "inbox_committed"), ...phases(b.trace, "inbox_committed")];
    const duplicate = [...phases(a.trace, "inbox_duplicate"), ...phases(b.trace, "inbox_duplicate")];
    expect(committed).toHaveLength(1);
    expect(duplicate).toHaveLength(1);
    expect(a.store.inbox("sub-1")).toHaveLength(1);
    expect(host.turnStarts).toHaveLength(1);
    expect(findViolations(captures(stack, host, 1))).toEqual([]);
  });

  it("a completion during a disconnect is replayed from the persisted cursor on reconnect", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const { receiver, store, trace } = await armedReceiver(stack, host);
    expect(store.subscription("sub-1")!.cursor).not.toBeNull();
    await receiver.disconnect();

    await completeTask(stack, [{ store, receiver }]);
    await settle();
    expect(store.inbox("sub-1")).toHaveLength(0);
    expect(stack.app.taskEvents?.counters.published).toBe(1);

    await receiver.connect();
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    expect(phases(trace, "stream_active").map((t) => t.data?.resumed)).toEqual([false, true]);
    expect(phases(trace, "replay_gap")).toHaveLength(0);
    expect(host.turnStarts).toHaveLength(1);
    expect(stack.proxy.calls.filter((c) => c.method === "events/stream")).toHaveLength(2);
    expect(findViolations(captures(stack, host, 1))).toEqual([]);
  });
});

describe("task.completed push events — fast completion", () => {
  it("a final that beats the chat.send ack still publishes exactly once", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const { receiver, store } = await armedReceiver(stack, host);
    stack.fixture.planNextSend({ kind: "final-before-ack", text: "instant" });
    const taskId = await runTask(stack.base, TOKENS.alice);
    store.bindTask("sub-1", taskId);
    await receiver.onTaskBound();
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    expect(stack.app.taskEvents?.counters.published).toBe(1);
    expect(host.turnStarts).toHaveLength(1);
    expect(findViolations(captures(stack, host, 1))).toEqual([]);
  });

  it("an occurrence that arrives before run_task answers is buffered, then matched on bind", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const { receiver, store } = await armedReceiver(stack, host);
    stack.fixture.planNextSend({ kind: "final-after-ack", text: "quick" });
    const taskId = await runTask(stack.base, TOKENS.alice);
    await until(() => store.inbox("sub-1").length === 1);
    expect(store.inbox("sub-1")[0]).toMatchObject({ task_id: taskId, state: "unmatched" });
    expect(store.dispatches()).toEqual([]);

    store.bindTask("sub-1", taskId);
    await receiver.onTaskBound();
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    expect(host.turnStarts).toHaveLength(1);
  });

  it("a completion while the thread is busy waits for the idle report, then wakes once", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const { receiver, store } = await armedReceiver(stack, host, newDb(), { idle: false });
    await completeTask(stack, [{ store, receiver }]);
    await until(() => store.dispatches("thread-A")[0]?.state === "received");
    await settle();
    expect(host.turnStarts).toHaveLength(0);

    await host.setIdle("thread-A");
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    expect(host.turnStarts).toHaveLength(1);
  });
});

describe("task.completed push events — receiver restart at every crash point", () => {
  const expected: Record<string, { state: string; turns: number }> = {
    before_inbox_commit: { state: "completed", turns: 1 },
    after_inbox_commit: { state: "completed", turns: 1 },
    after_claim: { state: "uncertain", turns: 0 },
    after_turn_start: { state: "uncertain", turns: 1 },
    after_accept: { state: "completed", turns: 1 },
    after_complete: { state: "completed", turns: 1 },
  };

  it.each([...CRASH_POINTS])("crash at %s", async (point) => {
    const stack = await startStack();
    const host = new FakeHost();
    const dbPath = newDb();
    const first = await armedReceiver(stack, host, dbPath, { crashAt: point });
    const initialCursor = first.store.subscription("sub-1")!.cursor;

    await completeTask(stack, [first]).catch(() => {});
    await until(() => phases(first.trace, "receiver_crash").length === 1);
    await first.receiver.disconnect();
    host.receivers.delete(first.receiver);
    await settle(50);
    const turnsAtCrash = host.turnStarts.length;

    if (point === "after_complete") {
      // Rewind the durable cursor so the restart is redelivered the same occurrence.
      first.store.db
        .prepare("UPDATE subscriptions SET cursor = ? WHERE key = ?")
        .run(initialCursor, "sub-1");
    }

    const second = receiverFor(stack, host, dbPath, { id: "r1" });
    await second.receiver.start();
    const want = expected[point]!;
    await until(() => second.store.dispatches("thread-A")[0]?.state === want.state);
    await settle();

    const [dispatch] = second.store.dispatches("thread-A");
    expect(dispatch!.state).toBe(want.state);
    expect(host.turnStarts).toHaveLength(want.turns);
    expect(host.turnStarts.length - turnsAtCrash).toBe(
      point === "before_inbox_commit" || point === "after_inbox_commit" ? 1 : 0,
    );
    expect(second.store.inbox("sub-1")).toHaveLength(1);
    if (want.state === "uncertain") {
      expect(phases(second.trace, "dispatch_uncertain")).toHaveLength(1);
    }
    if (point === "after_complete") {
      expect(phases(second.trace, "inbox_duplicate")).toHaveLength(1);
    }
    expect(findViolations(captures(stack, host, want.turns))).toEqual([]);
  });
});

describe("task.completed push events — durable cursor", () => {
  it("a late duplicate never rewinds the cursor: [A, B, late A] restarts from B", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const dbPath = newDb();
    const r1 = await armedReceiver(stack, host, dbPath, { id: "r1" });

    const deliver = async (n: number) => {
      const run = stack.fixture.nextRun();
      const taskId = await runTask(stack.base, TOKENS.alice);
      stack.fixture.releaseFinal(await run, `done ${n}`);
      await until(() => r1.store.inbox("sub-1").length === n);
      return taskId;
    };
    const a = await deliver(1);
    const b = await deliver(2);
    const cursorOf = (taskId: string) =>
      (
        r1.store.db
          .prepare("SELECT cursor FROM inbox WHERE subscription_key = ? AND task_id = ?")
          .get("sub-1", taskId) as { cursor: string }
      ).cursor;
    const [cursorA, cursorB] = [cursorOf(a), cursorOf(b)];
    expect(cursorA).not.toBe(cursorB);
    expect(r1.store.subscription("sub-1")!.cursor).toBe(cursorB);

    // A second receiver on the same durable store, whose stream ran behind,
    // now commits its copy of A — after r1 already committed B.
    const r2 = new ContinuationStore(dbPath);
    cleanups.push(() => r2.close());
    const late = { eventId: `task.completed/${a}`, cursor: cursorA, taskId: a, timestamp: new Date().toISOString() };
    expect(r2.commitOccurrence("sub-1", "r2", late)).toBe(false);
    expect(r1.store.subscription("sub-1")!.cursor).toBe(cursorB);

    // A restart resumes after B: nothing is redelivered and nothing is missing.
    await r1.receiver.disconnect();
    host.receivers.delete(r1.receiver);
    const r3 = receiverFor(stack, host, dbPath, { id: "r3" });
    await r3.receiver.start();
    await until(() => phases(r3.trace, "stream_active").length === 1);
    await settle(300);
    expect(phases(r3.trace, "stream_active")[0]!.data?.resumed).toBe(true);
    expect(phases(r3.trace, "event_received")).toHaveLength(0);
    expect(phases(r3.trace, "replay_gap")).toHaveLength(0);
  });
});

describe("task.completed push events — host startTurn failures", () => {
  /** A host that reports the thread idle but whose turn/start rejects or never answers. */
  class FailingHost extends FakeHost {
    calls = 0;
    constructor(readonly mode: "reject" | "hang") {
      super();
    }
    override startTurn(threadId: string): Promise<{ turnId: string }> {
      this.calls += 1;
      this.idle.set(threadId, false);
      if (this.mode === "reject") return Promise.reject(new Error("spawn failed at /Users/someone/private/path"));
      return new Promise(() => {});
    }
  }

  it.each(["reject", "hang"] as const)(
    "a startTurn that does %s is uncertain at once, never retried, and the stream keeps running",
    async (mode) => {
      const stack = await startStack();
      const host = new FailingHost(mode);
      const r = await armedReceiver(stack, host, newDb(), { startTurnTimeoutMs: 200 });

      await completeTask(stack, [r]);
      await until(() => r.store.dispatches("thread-A")[0]?.state === "uncertain");
      const [dispatch] = r.store.dispatches("thread-A");
      expect(dispatch!.reason).toBe(mode === "reject" ? "start_turn_rejected:Error" : "start_turn_timeout");
      expect(phases(r.trace, "dispatch_uncertain")).toHaveLength(1);
      expect(JSON.stringify(r.trace)).not.toContain("/Users/");

      // No blind retry, even when the thread reports idle again.
      await host.setIdle("thread-A");
      await settle();
      expect(host.calls).toBe(1);

      // The stream loop survived: the next completion is still received and committed.
      const run = stack.fixture.nextRun();
      await runTask(stack.base, TOKENS.alice);
      stack.fixture.releaseFinal(await run, "again");
      await until(() => r.store.inbox("sub-1").length === 2);
      expect(phases(r.trace, "stream_error")).toHaveLength(0);
      expect(host.calls).toBe(1);
    },
  );
});

describe("task.completed push events — scope and authorization", () => {
  it("two principals on the same agent never see each other's completions", async () => {
    const stack = await startStack();
    const aliceHost = new FakeHost();
    const bobHost = new FakeHost();
    const alice = await armedReceiver(stack, aliceHost);
    const bob = await armedReceiver(stack, bobHost, newDb(), { id: "rb", token: TOKENS.bob });

    // alice also claims to be bob; the server stamps the authenticated identity.
    await completeTask(stack, [alice], TOKENS.alice, { senderName: "bob" });
    await until(() => alice.store.dispatches("thread-A")[0]?.state === "completed");
    await settle();
    expect(phases(bob.trace, "event_received")).toHaveLength(0);

    await completeTask(stack, [bob], TOKENS.bob);
    await until(() => bob.store.dispatches("thread-A")[0]?.state === "completed");
    await settle();
    expect(phases(alice.trace, "event_received")).toHaveLength(1);
    expect(phases(bob.trace, "event_received")).toHaveLength(1);
    expect(aliceHost.turnStarts).toHaveLength(1);
    expect(bobHost.turnStarts).toHaveLength(1);
  });

  it.each([
    ["an ungranted agent in the URL", "?agent=beta", TOKENS.alice, { agent: "beta" }, -32024],
    ["a granted URL but another agent's arguments", "?agent=alpha", TOKENS.alice, { agent: "beta" }, -32024],
    ["a principal with no grant", "?agent=alpha", TOKENS.carol, { agent: "alpha" }, -32024],
    ["the shared pass", "?agent=alpha", SHARED, { agent: "alpha" }, -32024],
    ["no scope at all", "", TOKENS.alice, { agent: "alpha" }, -32602],
    ["an empty scope", "?agent=", TOKENS.alice, { agent: "alpha" }, -32602],
    ["an unknown agent", "?agent=nope", TOKENS.alice, { agent: "alpha" }, -32602],
    ["an unknown group", "?group=nope", TOKENS.alice, { agent: "alpha" }, -32602],
  ])("refuses %s", async (_label, query, token, args, code) => {
    const stack = await startStack();
    expect(await subscribeCode(`${stack.base}${query}`, token, args)).toBe(code);
  });

  it("a group scope is intersected with the grants, and must resolve to exactly one agent", async () => {
    const stack = await startStack({
      taskEvents: {
        grants: [
          { principal: "alice", agent: "alpha" },
          { principal: "alice", agent: "beta" },
          { principal: "bob", agent: "alpha" },
        ],
      },
    });
    expect(await subscribeCode(`${stack.base}?group=team`, TOKENS.alice)).toBe(-32602);
    expect(await subscribeCode(`${stack.base}?group=team`, TOKENS.bob)).toBe("subscribed");
    expect(await subscribeCode(`${stack.base}?agent=beta`, TOKENS.alice, { agent: "beta" })).toBe(
      "subscribed",
    );
  });

  it("refuses an anonymous caller on an open server", async () => {
    const stack = await startStack({ open: true });
    expect(await subscribeCode(`${stack.base}?agent=alpha`, undefined)).toBe(-32024);
  });

  it("a cursor from another principal's partition is a gap, not a window into it", async () => {
    const stack = await startStack();
    const host = new FakeHost();
    const alice = await armedReceiver(stack, host);
    await completeTask(stack, [alice]);
    await until(() => alice.store.dispatches("thread-A")[0]?.state === "completed");

    const bobHost = new FakeHost();
    const bob = receiverFor(stack, bobHost, newDb(), { id: "rb", token: TOKENS.bob });
    bob.store.registerContinuation({ key: "sub-1", agent: "alpha", threadId: "thread-B" });
    bob.store.db
      .prepare("UPDATE subscriptions SET cursor = ? WHERE key = ?")
      .run(alice.store.subscription("sub-1")!.cursor, "sub-1");
    await bob.receiver.start();
    await until(() => phases(bob.trace, "replay_gap").length === 1);
    await settle();
    expect(phases(bob.trace, "event_received")).toHaveLength(0);
    expect(bob.store.subscription("sub-1")!.gaps).toBe(1);
  });

  it("revoking a grant terminates its open streams with forbidden and stops publication", async () => {
    const stack = await startStack();
    const events = new EventsClientExtension();
    await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice, events);
    const sub = await events.subscribe({ name: "task.completed", arguments: { agent: "alpha" }, delivery: "push" });
    const ended = sub[Symbol.asyncIterator]()
      .next()
      .then(
        () => "no error",
        (err: { code: number }) => err.code,
      );
    await stack.app.taskEvents!.revoke("alice", "alpha");
    expect(await ended).toBe(-32024);
    expect(await subscribeCode(`${stack.base}?agent=alpha`, TOKENS.alice)).toBe(-32024);

    // A later submission by the revoked pair is an ordinary job, not a live-only one.
    const runPromise = stack.fixture.nextRun();
    await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await runPromise, "done");
    await settle();
    expect(stack.app.taskEvents!.counters.published).toBe(0);
    expect(stack.app.pool.forAgent("alpha").sessions.pathCounts().watchdogArmed).toBe(1);
  });

  it("withdrawing a principal's token ends its streams at the next completion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawconnect-tokens-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "tokens.json");
    writeFileSync(file, JSON.stringify({ alice: TOKENS.alice, bob: TOKENS.bob }));
    const stack = await startStack({ tokensFile: file });
    const events = new EventsClientExtension();
    await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice, events);
    const sub = await events.subscribe({ name: "task.completed", arguments: { agent: "alpha" }, delivery: "push" });
    const ended = sub[Symbol.asyncIterator]()
      .next()
      .then(
        () => "delivered",
        (err: { code: number }) => err.code,
      );

    const runPromise = stack.fixture.nextRun();
    await runTask(stack.base, TOKENS.alice);
    writeFileSync(file, JSON.stringify({ bob: TOKENS.bob }));
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    stack.fixture.releaseFinal(await runPromise, "done");

    expect(await ended).toBe(-32024);
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 0, publishRefused: 1 });
  });
});

describe("task.completed push events — credential binding", () => {
  function tokensFile(contents: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "clawconnect-tokens-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "tokens.json");
    writeFileSync(file, JSON.stringify(contents));
    return {
      file,
      replace(next: unknown) {
        writeFileSync(file, JSON.stringify(next));
        // A distinct mtime, so the reload cannot be skipped as unchanged.
        utimesSync(file, new Date(), new Date(Date.now() + 5_000));
      },
    };
  }

  /** A push stream opened with `token`; `first` settles with its first event or its terminal error code. */
  async function openStream(stack: Stack, token: string) {
    const events = new EventsClientExtension();
    await mcpClient(`${stack.base}?agent=alpha`, token, events);
    const sub = await events.subscribe<{ taskId: string }>({
      name: "task.completed",
      arguments: { agent: "alpha" },
      delivery: "push",
    });
    cleanups.push(() => sub.cancel().catch(() => {}));
    const first = sub[Symbol.asyncIterator]()
      .next()
      .then(
        (r) => ({ taskId: r.value?.data.taskId }),
        (err: { code: number }) => ({ code: err.code }),
      );
    return { first };
  }

  it("rotating a token under the same name ends the old token's stream at once", async () => {
    const tokens = tokensFile({ alice: "tok-alice-1" });
    const stack = await startStack({ tokensFile: tokens.file });
    const old = await openStream(stack, "tok-alice-1");

    tokens.replace({ alice: "tok-alice-2" });
    // The next credential read sees the rotation; the old stream ends before any publication.
    const fresh = await openStream(stack, "tok-alice-2");
    expect(await old.first).toEqual({ code: -32024 });
    expect(stack.app.taskEvents!.counters.published).toBe(0);

    const runPromise = stack.fixture.nextRun();
    const taskId = await runTask(stack.base, "tok-alice-2");
    stack.fixture.releaseFinal(await runPromise, "done");
    expect(await fresh.first).toEqual({ taskId });
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 1, subscriptionsTerminated: 1 });
  });

  it("withdrawing one of a principal's two credentials ends only that credential's stream", async () => {
    const tokens = tokensFile([
      { name: "alice", token: "tok-alice-a" },
      { name: "alice", token: "tok-alice-b" },
    ]);
    const stack = await startStack({ tokensFile: tokens.file });
    const a = await openStream(stack, "tok-alice-a");
    const b = await openStream(stack, "tok-alice-b");

    tokens.replace([{ name: "alice", token: "tok-alice-b" }]);
    const runPromise = stack.fixture.nextRun();
    const taskId = await runTask(stack.base, "tok-alice-b");
    expect(await a.first).toEqual({ code: -32024 });
    stack.fixture.releaseFinal(await runPromise, "done");
    expect(await b.first).toEqual({ taskId });
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 1, subscriptionsTerminated: 1 });
  });

  it("an absent token file with an env-authenticated stream does not loop revalidation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawconnect-tokens-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const missingFile = join(dir, "does-not-exist.json");
    const stack = await startStack({ tokensFile: missingFile, envTokens: true });
    const spy = vi.spyOn(stack.app.taskEvents!, "revalidate");

    const stream = await openStream(stack, TOKENS.alice);
    await settle(60);
    expect(spy).toHaveBeenCalledTimes(0);

    const runPromise = stack.fixture.nextRun();
    const taskId = await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await runPromise, "done");
    expect(await stream.first).toEqual({ taskId });
    expect(spy).toHaveBeenCalledTimes(0);
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 1, publishFailed: 0 });
  });

  it("removing a loaded token file revalidates once, keeping env-authenticated streams alive", async () => {
    const tokens = tokensFile({ bob: "tok-bob-file" });
    const stack = await startStack({
      tokensFile: tokens.file,
      envTokens: true,
      taskEvents: {
        grants: [
          { principal: "alice", agent: "alpha" },
          { principal: "bob", agent: "alpha" },
        ],
      },
    });
    const envStream = await openStream(stack, TOKENS.alice);
    const fileStream = await openStream(stack, "tok-bob-file");
    const spy = vi.spyOn(stack.app.taskEvents!, "revalidate");

    unlinkSync(tokens.file);
    // The next request sees the transition to missing-file once and revokes only the file stream.
    const runPromise = stack.fixture.nextRun();
    const taskId = await runTask(stack.base, TOKENS.alice);
    expect(await fileStream.first).toEqual({ code: -32024 });
    await settle(60);
    expect(spy).toHaveBeenCalledTimes(1);

    stack.fixture.releaseFinal(await runPromise, "done");
    expect(await envStream.first).toEqual({ taskId });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(stack.app.taskEvents!.counters).toMatchObject({
      published: 1,
      subscriptionsTerminated: 1,
    });
  });
});

describe("task.completed push events — publication resilience", () => {
  it("isolates a throwing onEmit callback so delivery still succeeds without unhandledRejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    cleanups.push(() => process.off("unhandledRejection", onRejection));

    const stack = await startStack({
      taskEvents: {
        grants: [{ principal: "alice", agent: "alpha" }],
        onEmit: () => {
          throw new Error("instrumentation boom");
        },
      },
    });
    const host = new FakeHost();
    const { receiver, store } = await armedReceiver(stack, host);
    await completeTask(stack, [{ store, receiver }]);
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    await settle();

    expect(rejections).toHaveLength(0);
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 1, publishFailed: 0 });
  });

  it("isolates an async rejecting onEmit callback so delivery still succeeds without unhandledRejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    cleanups.push(() => process.off("unhandledRejection", onRejection));

    const stack = await startStack({
      taskEvents: {
        grants: [{ principal: "alice", agent: "alpha" }],
        onEmit: async () => {
          throw new Error("async instrumentation boom");
        },
      },
    });
    const host = new FakeHost();
    const { receiver, store } = await armedReceiver(stack, host);
    await completeTask(stack, [{ store, receiver }]);
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    await settle();

    expect(rejections).toHaveLength(0);
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 1, publishFailed: 0 });
  });

  it("contains a rejected SDK emit in the completion observer and counts publishFailed", async () => {
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    cleanups.push(() => process.off("unhandledRejection", onRejection));

    const stack = await startStack();
    const partitions = (
      stack.app.taskEvents as unknown as {
        partitions: Map<
          string,
          { principal: string; agent: string; handle: { emit: (...args: unknown[]) => Promise<void> } }
        >;
      }
    ).partitions;
    const partition = [...partitions.values()].find(
      (p) => p.principal === "alice" && p.agent === "alpha",
    )!;
    vi.spyOn(partition.handle, "emit").mockRejectedValueOnce(new Error("emit transport failed"));

    const runPromise = stack.fixture.nextRun();
    await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await runPromise, "done");
    await until(() => stack.app.taskEvents!.counters.publishFailed === 1);
    await settle();

    expect(rejections).toHaveLength(0);
    expect(stack.app.taskEvents!.counters).toMatchObject({ published: 0, publishFailed: 1 });
  });
});

describe("task.completed push events — protocol errors", () => {
  it("answers each events/* misuse with its SEP code", async () => {
    const stack = await startStack();
    const url = `${stack.base}?agent=alpha`;
    const alpha = { agent: "alpha" };
    expect(await rawCode(url, TOKENS.alice, "events/list", {})).toBe("ok");
    expect(await rawCode(url, TOKENS.alice, "events/stream", { name: "nope", arguments: alpha })).toBe(-32023);
    expect(await rawCode(url, TOKENS.alice, "events/poll", { name: "task.completed", arguments: alpha })).toBe(-32026);
    expect(
      await rawCode(url, TOKENS.alice, "events/subscribe", {
        name: "task.completed",
        arguments: alpha,
        delivery: {
          mode: "webhook",
          url: "https://127.0.0.1/hook",
          secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
        },
      }),
    ).toBe(-32026);
    expect(await rawCode(url, TOKENS.alice, "events/stream", { name: "task.completed", arguments: { agent: 5 } })).toBe(-32602);
    expect(
      await rawCode(url, TOKENS.alice, "events/stream", { name: "task.completed", arguments: { agent: "alpha", x: 1 } }),
    ).toBe(-32602);
  });

  it("advertises push only", async () => {
    const stack = await startStack();
    const client = await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice);
    const listed = (await client.request({ method: "events/list", params: {} } as never, z.looseObject({}))) as {
      events: Array<{ name: string; delivery: string[] }>;
    };
    expect(listed.events).toEqual([
      expect.objectContaining({ name: "task.completed", delivery: ["push"] }),
    ]);
  });
});

describe("task.completed push events — replay gaps", () => {
  it("an evicted occurrence surfaces as a gap and the newest is still delivered", async () => {
    const stack = await startStack({
      taskEvents: { grants: [{ principal: "alice", agent: "alpha" }], replay: { maxEvents: 1 } },
    });
    const host = new FakeHost();
    const { receiver, store, trace } = await armedReceiver(stack, host);
    await receiver.disconnect();

    const run1 = stack.fixture.nextRun();
    const first = await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await run1, "one");
    const run2 = stack.fixture.nextRun();
    const second = await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await run2, "two");
    await until(() => stack.app.taskEvents!.counters.published === 2);

    await receiver.connect();
    await until(() => store.inbox("sub-1").length === 1);
    expect(phases(trace, "replay_gap")).toHaveLength(1);
    expect(store.subscription("sub-1")!.gaps).toBe(1);
    expect(store.inbox("sub-1").map((r) => r.task_id)).toEqual([second]);
    expect(first).not.toBe(second);
  });

  it("a producer restart invalidates the cursor and surfaces as a gap", async () => {
    const before = await startStack();
    const host = new FakeHost();
    const dbPath = newDb();
    const first = await armedReceiver(before, host, dbPath);
    await first.receiver.disconnect();

    const after = await startStack();
    const second = receiverFor(after, host, dbPath, { id: "r1" });
    await second.receiver.start();
    await until(() => phases(second.trace, "replay_gap").length === 1);
    expect(second.store.subscription("sub-1")!.gaps).toBe(1);
  });
});

describe("task.completed push events — compatibility", () => {
  it("off by default: events/* is method-not-found and run_task keeps transcript recovery", async () => {
    const stack = await startStack({ taskEvents: false });
    expect(stack.app.taskEvents).toBeUndefined();
    expect(await rawCode(`${stack.base}?agent=alpha`, TOKENS.alice, "events/list", {})).toBe(-32601);
    await runTask(stack.base, TOKENS.alice);
    expect(stack.app.pool.forAgent("alpha").sessions.pathCounts().watchdogArmed).toBe(1);
  });

  it("legacy-era requests see no events surface and submit ordinary jobs", async () => {
    const stack = await startStack();
    expect(await rawCode(`${stack.base}?agent=alpha`, TOKENS.alice, "events/list", {}, LEGACY)).toBe(-32601);
    const runPromise = stack.fixture.nextRun();
    await runTask(stack.base, TOKENS.alice, "alpha", {}, LEGACY);
    stack.fixture.releaseFinal(await runPromise, "done");
    await settle();
    expect(stack.app.taskEvents!.counters.published).toBe(0);
    expect(stack.app.pool.forAgent("alpha").sessions.pathCounts().watchdogArmed).toBe(1);
  });

  it("an ungranted pair's submission is an ordinary job even with the pilot on", async () => {
    const stack = await startStack();
    await runTask(stack.base, TOKENS.carol);
    expect(stack.app.pool.forAgent("alpha").sessions.pathCounts().watchdogArmed).toBe(1);
  });

  /**
   * A granted identity alone never submits live-only: the request must also
   * resolve through the strict events scope to exactly the agent it submits
   * to, and the client must have declared Events on that request. Each of
   * these keeps the watchdog, the job-store record, and transcript recovery,
   * and publishes nothing when the task finishes.
   */
  it.each([
    ["an unscoped URL", "", true],
    ["an empty scope", "?agent=", true],
    ["an unknown agent in the scope", "?agent=alpha,nope", true],
    ["an unknown group", "?group=nope&agent=alpha", true],
    ["an ambiguous scope (two granted agents)", "?group=team", true],
    ["a scoped URL from a client that never declared Events", "?agent=alpha", false],
  ])("a granted caller keeps ordinary recovery on %s", async (_label, query, optIn) => {
    const stack = await startStack({
      taskEvents: {
        grants: [
          { principal: "alice", agent: "alpha" },
          { principal: "alice", agent: "beta" },
        ],
      },
    });
    const runPromise = stack.fixture.nextRun();
    const taskId = await runTask(stack.base, TOKENS.alice, "alpha", {}, MODERN, { query, optIn });
    const sessions = stack.app.pool.forAgent("alpha").sessions;
    expect(sessions.pathCounts().watchdogArmed).toBe(1);
    // Written where restart recovery would adopt it.
    expect(readFileSync(join(stack.jobStoreDir, "alpha.json"), "utf8")).toContain(taskId);
    stack.fixture.releaseFinal(await runPromise, "done");
    await until(() => sessions.getJob(taskId)?.status === "completed");
    await settle();
    expect(stack.app.taskEvents!.counters.published).toBe(0);
    // The transcript subscription is the recovery path's own gateway traffic.
    expect(stack.fixture.rpcs.map((r) => r.method)).toContain("sessions.messages.subscribe");
  });

  it("positive control: the same caller, scoped and opted in, submits live-only", async () => {
    const stack = await startStack();
    const runPromise = stack.fixture.nextRun();
    await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await runPromise, "done");
    await until(() => stack.app.taskEvents!.counters.published === 1);
    expect(stack.app.pool.forAgent("alpha").sessions.pathCounts().watchdogArmed).toBe(0);
    expect(stack.fixture.rpcs.map((r) => r.method)).not.toContain("sessions.messages.subscribe");
  });

  it.each([false, true])("tools/list is identical with the pilot on or off (widget %s)", async (widget) => {
    const listTools = async (taskEvents: false | undefined) => {
      const stack = await startStack({ widget, ...(taskEvents === false ? { taskEvents } : {}) });
      const client = await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice);
      const { tools } = await client.listTools();
      const legacy = await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice, undefined, LEGACY);
      return { modern: tools, legacy: (await legacy.listTools()).tools };
    };
    const on = await listTools(undefined);
    for (const fn of cleanups.splice(0).reverse()) await fn();
    const off = await listTools(false);
    expect(on).toEqual(off);
    expect(on.modern.map((t) => t.name)).toContain("run_task");
  });

  it("delivers with the widget enabled", async () => {
    const stack = await startStack({ widget: true });
    const host = new FakeHost();
    const { receiver, store } = await armedReceiver(stack, host);
    await completeTask(stack, [{ store, receiver }]);
    await until(() => store.dispatches("thread-A")[0]?.state === "completed");
    expect(host.turnStarts).toHaveLength(1);
  });
});

describe("zero-poll instrumentation — negative control", () => {
  const quietCore = {
    watchdogArmed: 0,
    reconcileRounds: 0,
    transcriptRecoveries: 0,
    restartRecoveries: 0,
    terminalRechecks: 0,
    waitForJobCalls: 0,
  };

  it("flags every boundary when each is violated", () => {
    const violations = findViolations({
      mcp: [
        { at: 0, method: "events/stream" },
        { at: 0, method: "events/poll" },
        { at: 0, method: "tools/call", tool: "check_task" },
        { at: 0, method: "tools/call", tool: "run_task" },
        { at: 0, method: "<unparseable>" },
      ],
      gateway: [
        { at: 0, method: "connect" },
        { at: 0, method: "chat.send" },
        { at: 0, method: "chat.history" },
      ],
      core: { ...quietCore, watchdogArmed: 1 },
      host: { turnStarts: 2, turnCompletions: 2, expectedWakes: 1 },
    });
    expect(violations.map((v) => `${v.boundary}:${v.detail}`)).toEqual([
      "mcp:events/poll",
      "mcp:tools/call check_task",
      "mcp:unparseable request body",
      "gateway:chat.history",
      "core:watchdogArmed=1",
      "host:turn/start 2, expected 1",
    ]);
    expect(countPolls(violations)).toBe(5);
  });

  it("an empty or disconnected capture fails on evidence instead of passing silently", () => {
    const violations = findViolations({
      mcp: [],
      gateway: [],
      core: undefined,
      host: { turnStarts: 1, turnCompletions: 0, expectedWakes: 1 },
    });
    expect(violations.map((v) => `${v.boundary}:${v.detail}`)).toEqual([
      "evidence:mcp never saw run_task",
      "evidence:mcp never saw events/stream",
      "evidence:gateway never saw chat.send",
      "evidence:core counters not attached",
      "evidence:host saw 1 turn/start but 0 turn/completed",
    ]);
    expect(countPolls(violations)).toBe(0);
  });

  it("catches the ordinary polling path on the same live stack, at each boundary independently", async () => {
    const stack = await startStack({ taskEvents: false });
    const runPromise = stack.fixture.nextRun();
    const jobId = await runTask(stack.base, TOKENS.alice);
    stack.fixture.releaseFinal(await runPromise, "done");
    const client = await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice);
    const res = await client.callTool({ name: "check_task", arguments: { jobId } });
    const sc = res.structuredContent as { status?: string; isTerminal?: boolean };
    // The control is only meaningful if check_task actually found the job and saw it finish.
    expect(sc).toMatchObject({ status: "completed", isTerminal: true });

    const violations = findViolations({
      mcp: stack.proxy.calls,
      gateway: stack.fixture.rpcs,
      core: stack.app.pool.forAgent("alpha").sessions.pathCounts(),
      host: { turnStarts: 0, turnCompletions: 0, expectedWakes: 0 },
      evidence: { mcp: ["run_task"], gateway: ["chat.send"] },
    });
    const at = (boundary: string) => violations.filter((v) => v.boundary === boundary).map((v) => v.detail);
    expect(at("evidence")).toEqual([]);
    expect(at("mcp")).toContain("tools/call check_task");
    expect(at("gateway")).toContain("sessions.messages.subscribe");
    expect(at("core")).toEqual(expect.arrayContaining(["watchdogArmed=1", "waitForJobCalls=1"]));
  });
});
