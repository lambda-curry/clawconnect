import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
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
const { TaskEventsHub } = await import("./task-events.ts");
const { ReplayJournal, partitionDigest } = await import("./task-event-replay.ts");
const { startOpenClawFixture } = await import("../test/openclaw-fixture.ts");
const { CRASH_POINTS, ContinuationStore, Receiver, continuationPrompt } = await import(
  "../test/events-host.ts"
);
const { startMcpCaptureProxy, findViolations, countPolls, classifyHostWire } = await import("../test/zero-poll.ts");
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

/**
 * An agent host whose turns complete on their own with the nonce marker, and
 * which keeps a durable-looking history of every turn it started (thread,
 * client message id, exact text, status, output) for restart reconciliation.
 * `attempts` and `historyReads` count calls at the host boundary, whether or
 * not they answered.
 */
class FakeHost implements HostPort {
  idle = new Map<string, boolean>();
  turnStarts: Array<{ threadId: string; text: string; turnId: string; clientMessageId: string }> = [];
  done: Array<{ threadId: string; turnId: string; output: string; status: string }> = [];
  receivers = new Set<ReceiverT>();
  attempts = 0;
  historyReads = 0;
  /** Turns stay in progress until finish() is called. */
  holdTurns = false;
  /** Status a finished turn reports. */
  finishAs: "completed" | "failed" = "completed";
  /**
   * `misreport`: a running turn is listed WITH its user message but as
   * `interrupted` — what Codex app-server was seen doing while still busy.
   */
  history: "normal" | "fail" | "incomplete" | "duplicate" | "hang" | "misreport" = "normal";
  private readonly status = new Map<string, "inProgress" | "completed" | "failed">();
  private readonly handoffs = new Map<string, () => void>();
  isIdle(threadId: string) {
    return this.idle.get(threadId) === true;
  }
  async startTurn(threadId: string, text: string, clientMessageId: string) {
    this.attempts += 1;
    this.handoffs.get(clientMessageId)?.();
    if (!this.isIdle(threadId)) throw new Error("thread busy");
    this.idle.set(threadId, false);
    const turnId = `turn-${this.turnStarts.length + 1}`;
    this.turnStarts.push({ threadId, text, turnId, clientMessageId });
    this.status.set(turnId, "inProgress");
    if (!this.holdTurns) setImmediate(() => this.finish(turnId));
    return { turnId };
  }
  finish(turnId: string) {
    const turn = this.turnStarts.find((t) => t.turnId === turnId)!;
    const output = this.finishAs === "completed" ? (/CONTINUED-[\w-]+/.exec(turn.text)?.[0] ?? "") : "";
    this.status.set(turnId, this.finishAs);
    this.done.push({ threadId: turn.threadId, turnId, output, status: this.finishAs });
    this.idle.set(turn.threadId, true);
    for (const r of this.receivers) void r.onTurnCompleted(turnId, output, this.finishAs).catch(() => {});
  }
  handedOff(clientMessageId: string) {
    if (this.turnStarts.some((t) => t.clientMessageId === clientMessageId)) return Promise.resolve();
    return new Promise<void>((resolve) => this.handoffs.set(clientMessageId, resolve));
  }
  completedTurns() {
    return [...this.done];
  }
  async readHistory(threadId: string) {
    this.historyReads += 1;
    if (this.history === "fail") throw new Error("history store unreadable at /Users/someone/private");
    if (this.history === "hang") return new Promise<never>(() => {});
    const misreport = this.history === "misreport";
    const turns = this.turnStarts
      .filter((t) => t.threadId === threadId)
      .map((t) => {
        const running = this.status.get(t.turnId) === "inProgress";
        return {
          turnId: t.turnId,
          status: running && misreport ? ("interrupted" as const) : this.status.get(t.turnId)!,
          // As Codex app-server lists it: a running turn has no items yet.
          userMessages: running && !misreport ? [] : [{ clientId: t.clientMessageId, text: t.text }],
          output: this.done.find((d) => d.turnId === t.turnId)?.output ?? null,
        };
      });
    if (this.history === "duplicate") turns.push(...turns.map((t) => ({ ...t, turnId: `${t.turnId}-copy` })));
    return { turns, complete: this.history !== "incomplete" };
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
    historyTimeoutMs?: number;
    reconcileIdleWaitMs?: number;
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
    ...(opts.historyTimeoutMs ? { historyTimeoutMs: opts.historyTimeoutMs } : {}),
    ...(opts.reconcileIdleWaitMs ? { reconcileIdleWaitMs: opts.reconcileIdleWaitMs } : {}),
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
    host: {
      turnStarts: host.turnStarts.length,
      turnCompletions: host.done.length,
      expectedWakes,
      turnStartAttempts: host.attempts,
    },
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
    expect(dispatch!.clientMessageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(host.turnStarts).toEqual([
      {
        threadId: "thread-A",
        text: continuationPrompt(sub.nonce, dispatch!.clientMessageId!),
        turnId: "turn-1",
        clientMessageId: dispatch!.clientMessageId,
      },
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
  /** What durable host history lets a restart conclude, per crash point. */
  const expected: Record<string, { state: string; turns: number }> = {
    before_inbox_commit: { state: "completed", turns: 1 },
    after_inbox_commit: { state: "completed", turns: 1 },
    after_claim: { state: "uncertain", turns: 0 },
    turn_start_in_flight: { state: "completed", turns: 1 },
    after_turn_start: { state: "completed", turns: 1 },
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
    // Zero duplicate turn/start attempts at the host boundary, answered or not.
    expect(host.attempts).toBe(want.turns);
    expect(findViolations(captures(stack, host, want.turns))).toEqual([]);
  });
});

describe("task.completed push events — restart reconciliation against host history", () => {
  /** Crash at `point`, restart once against `host` as configured by `prepare`, and settle. */
  async function crashAndRestart(
    point: CrashPoint,
    prepare: (host: FakeHost) => void = () => {},
    opts: { historyTimeoutMs?: number; reconcileIdleWaitMs?: number; hold?: boolean; awaitStart?: boolean } = {},
  ) {
    const stack = await startStack();
    const host = new FakeHost();
    host.holdTurns = opts.hold ?? false;
    const dbPath = newDb();
    const first = await armedReceiver(stack, host, dbPath, { crashAt: point });
    await completeTask(stack, [first]).catch(() => {});
    await until(() => phases(first.trace, "receiver_crash").length === 1);
    await first.receiver.disconnect();
    host.receivers.delete(first.receiver);
    await settle(50);
    prepare(host);
    const readsBefore = host.historyReads;
    const second = receiverFor(stack, host, dbPath, {
      id: "r1",
      ...(opts.historyTimeoutMs ? { historyTimeoutMs: opts.historyTimeoutMs } : {}),
      ...(opts.reconcileIdleWaitMs ? { reconcileIdleWaitMs: opts.reconcileIdleWaitMs } : {}),
    });
    const started = second.receiver.start();
    if (opts.awaitStart !== false) await started;
    await settle();
    const reads = () => host.historyReads - readsBefore;
    return { stack, host, second, started, reads: reads(), readsNow: reads, row: () => second.store.dispatches("thread-A")[0]! };
  }

  it("in flight: reconciliation waits for the host's idle signal, then settles the turn from its one read", async () => {
    // The host lists a running turn without its items (as Codex does), so a
    // read taken now could not attribute it; nothing is read until it ends.
    const r = await crashAndRestart("turn_start_in_flight", () => {}, { hold: true, awaitStart: false });
    expect(r.readsNow()).toBe(0);
    expect(r.row().state).toBe("dispatching");
    r.host.finish("turn-1");
    await r.started;
    expect(r.row()).toMatchObject({ state: "completed", turnId: "turn-1" });
    expect(r.row().output).toMatch(/^CONTINUED-/);
    expect(r.readsNow()).toBe(1);
    expect(r.host.attempts).toBe(1);
    expect(phases(r.second.trace, "reconcile_waited_for_idle")[0]?.data).toMatchObject({ idle: true });
  });

  it("in flight past the idle bound: one read anyway, an unattributable running turn is uncertain (host_busy), never retried", async () => {
    const r = await crashAndRestart("after_turn_start", () => {}, { hold: true, reconcileIdleWaitMs: 100 });
    expect(r.row()).toMatchObject({ state: "uncertain", reason: "host_busy" });
    // The trace carries the durable verdict, not the pre-adjustment observation.
    expect(phases(r.second.trace, "dispatch_uncertain").map((t) => t.data?.reason)).toEqual(["host_busy"]);
    expect(r.reads).toBe(1);
    r.host.finish("turn-1");
    await settle();
    // The finished turn's notification cannot claim a row it was never tied to.
    expect(r.row().state).toBe("uncertain");
    expect(r.host.attempts).toBe(1);
    expect(r.readsNow()).toBe(1);
  });

  it.each([
    ["fail", "history_read_failed:Error"],
    ["incomplete", "history_incomplete"],
    ["duplicate", "multiple_matches"],
    ["hang", "history_timeout"],
  ] as const)("history %s: the claim is uncertain, with zero retries", async (mode, reason) => {
    const r = await crashAndRestart("after_turn_start", (host) => (host.history = mode), { historyTimeoutMs: 200 });
    await until(() => r.row().state === "uncertain");
    expect(r.row().reason).toBe(reason);
    expect(phases(r.second.trace, "dispatch_uncertain").map((t) => t.data?.reason)).toEqual([reason]);
    await r.host.setIdle("thread-A");
    await settle();
    expect(r.host.attempts).toBe(1);
    expect(r.reads).toBe(1);
    expect(JSON.stringify(r.second.trace)).not.toContain("/Users/");
  });

  it("a claim the host never received is uncertain (no host evidence), never retried", async () => {
    const r = await crashAndRestart("after_claim");
    expect(r.row()).toMatchObject({ state: "uncertain", reason: "no_host_evidence" });
    await r.host.setIdle("thread-A");
    await settle();
    expect(r.host.attempts).toBe(0);
  });

  it("a matching turn that failed is recorded failed, not retried", async () => {
    const r = await crashAndRestart("after_turn_start", (host) => {
      host.finishAs = "failed";
    }, { hold: true, awaitStart: false });
    r.host.finish("turn-1");
    await r.started;
    expect(r.row()).toMatchObject({ state: "failed", reason: "turn_failed" });
    expect(r.host.attempts).toBe(1);
    expect(r.readsNow()).toBe(1);
  });

  it("an accepted turn that finished while the receiver was gone is settled from history", async () => {
    // The turn finishes while no receiver is listening, so only history can tell.
    const r = await crashAndRestart("after_accept", (host) => host.finish("turn-1"), { hold: true });
    expect(r.row()).toMatchObject({ state: "completed", turnId: "turn-1" });
    expect(r.row().output).toMatch(/^CONTINUED-/);
    expect(r.reads).toBe(1);
    expect(r.host.attempts).toBe(1);
  });

  it("busy at the bound, an accepted turn that history misreports as interrupted stays accepted and completes", async () => {
    const r = await crashAndRestart("after_accept", (host) => (host.history = "misreport"), {
      hold: true,
      reconcileIdleWaitMs: 100,
    });
    expect(r.row()).toMatchObject({ state: "accepted", turnId: "turn-1", recoveryError: "host_busy" });
    expect(phases(r.second.trace, "dispatch_failed")).toHaveLength(0);
    expect(phases(r.second.trace, "reconcile_kept_accepted")[0]?.data).toMatchObject({ recoveryError: "host_busy", observedStatus: "interrupted" });
    r.host.finish("turn-1");
    await until(() => r.row().state === "completed");
    expect(r.row().output).toMatch(/^CONTINUED-/);
    expect(r.host.attempts).toBe(1);
    expect(r.reads).toBe(1);
  });

  it("busy at the bound, a dispatching claim matched to a turn misreported as interrupted is uncertain (host_busy) until that turn completes", async () => {
    const r = await crashAndRestart("after_turn_start", (host) => (host.history = "misreport"), {
      hold: true,
      reconcileIdleWaitMs: 100,
    });
    expect(r.row()).toMatchObject({ state: "uncertain", reason: "host_busy", turnId: "turn-1" });
    expect(phases(r.second.trace, "dispatch_failed")).toHaveLength(0);
    expect(phases(r.second.trace, "dispatch_uncertain")[0]?.data).toMatchObject({ reason: "host_busy", turnId: "turn-1" });
    // Still excludes the thread: an idle report starts nothing.
    await r.host.setIdle("thread-A");
    await settle();
    expect(r.host.attempts).toBe(1);
    // The turn's own completion, positively correlated by its id, settles it.
    r.host.idle.set("thread-A", false);
    r.host.finish("turn-1");
    await until(() => r.row().state === "completed");
    expect(r.row()).toMatchObject({ turnId: "turn-1", reason: null });
    expect(r.row().output).toMatch(/^CONTINUED-/);
    expect(r.host.attempts).toBe(1);
    expect(r.reads).toBe(1);
  });

  it("a row the live notification settles during the idle wait is traced as already settled, not completed twice", async () => {
    const r = await crashAndRestart("after_accept", () => {}, { hold: true, awaitStart: false });
    r.host.finish("turn-1");
    await r.started;
    expect(r.row()).toMatchObject({ state: "completed", turnId: "turn-1" });
    expect(phases(r.second.trace, "dispatch_completed")).toHaveLength(1);
    expect(phases(r.second.trace, "dispatch_completed")[0]?.data?.recovered).toBeUndefined();
    expect(phases(r.second.trace, "reconcile_already_settled")[0]?.data).toMatchObject({ applied: false, state: "completed" });
  });

  it("an accepted turn whose history cannot be read stays accepted with the recovery error recorded", async () => {
    // Still running at the idle bound, and the read fails: the accepted row keeps its turn id.
    const r = await crashAndRestart("after_accept", (host) => (host.history = "fail"), { hold: true, reconcileIdleWaitMs: 100 });
    expect(r.row()).toMatchObject({ state: "accepted", turnId: "turn-1", recoveryError: "history_read_failed:Error" });
    r.host.history = "normal";
    r.host.finish("turn-1");
    await until(() => r.row().state === "completed");
  });

  it("an unresolved uncertain claim keeps the thread busy: a later completion is not dispatched over it", async () => {
    const r = await crashAndRestart("after_claim");
    expect(r.row().state).toBe("uncertain");
    // A second task for the same thread, bound and idle.
    r.second.store.db.prepare("UPDATE subscriptions SET task_id = NULL WHERE key = ?").run("sub-1");
    await completeTask(r.stack, [r.second]);
    await until(() => r.second.store.dispatches("thread-A").some((d) => d.state === "ready"));
    await r.host.setIdle("thread-A");
    await settle();
    expect(r.host.attempts).toBe(0);
    expect(r.second.store.dispatches("thread-A").map((d) => d.state).sort()).toEqual(["ready", "uncertain"]);
  });

  it("reconciliation never overwrites a row another receiver has since settled", async () => {
    const r = await crashAndRestart("after_claim");
    const store = r.second.store;
    store.db.prepare("UPDATE dispatches SET state = 'completed', claimed_by = 'r2'").run();
    expect(
      store.recoverClaim(r.row(), "r1", { state: "accepted", turnId: "turn-x" }),
    ).toBe(false);
    expect(r.row()).toMatchObject({ state: "completed", claimedBy: "r2" });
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

describe("task.completed push events — completion overtaking acceptance", () => {
  /** A host whose turn ends — and says so — before its turn/start answer reaches the receiver. */
  class EarlyEndHost extends FakeHost {
    constructor(readonly endAs: "completed" | "failed") {
      super();
      this.holdTurns = true;
    }
    override async startTurn(threadId: string, text: string, clientMessageId: string) {
      const started = await super.startTurn(threadId, text, clientMessageId);
      this.finishAs = this.endAs;
      this.finish(started.turnId);
      return started;
    }
  }

  it.each([
    ["failed", { state: "failed", reason: "turn_failed", output: null }],
    ["completed", { state: "completed", reason: null }],
  ] as const)("a %s notification that beats startTurn()'s answer settles the row with that status", async (endAs, want) => {
    const stack = await startStack();
    const host = new EarlyEndHost(endAs);
    const r = await armedReceiver(stack, host);
    await completeTask(stack, [r]);
    await until(() => !["received", "ready", "dispatching", "accepted"].includes(r.store.dispatches("thread-A")[0]?.state ?? "received"));
    await settle();
    expect(r.store.dispatches("thread-A")[0]).toMatchObject({ ...want, turnId: "turn-1" });
    expect(phases(r.trace, endAs === "failed" ? "dispatch_failed" : "dispatch_completed")).toHaveLength(1);
    expect(phases(r.trace, endAs === "failed" ? "dispatch_completed" : "dispatch_failed")).toHaveLength(0);
    expect(host.attempts).toBe(1);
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
      this.attempts += 1;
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

  it.each([
    ["count", { maxEvents: 1 }, 0],
    ["age", { maxAgeMs: 1_500 }, 1_700],
  ] as const)(
    "%s eviction of an occurrence whose live emit failed: the next one is never delivered before a gap",
    async (_label, replay, pauseMs) => {
      const stack = await startStack({ taskEvents: { grants: [{ principal: "alice", agent: "alpha" }], replay } });
      const host = new FakeHost();
      const { store, trace } = await armedReceiver(stack, host);
      const partitions = (stack.app.taskEvents as unknown as { partitions: Map<string, { handle: { emit: (...a: unknown[]) => Promise<void> } }> }).partitions;
      const partition = [...partitions.values()][0]!;
      vi.spyOn(partition.handle, "emit").mockRejectedValueOnce(new Error("emit transport failed"));

      const run1 = stack.fixture.nextRun();
      const lost = await runTask(stack.base, TOKENS.alice);
      stack.fixture.releaseFinal(await run1, "one");
      await until(() => stack.app.taskEvents!.counters.publishFailed === 1);
      if (pauseMs) await settle(pauseMs);

      const run2 = stack.fixture.nextRun();
      const next = await runTask(stack.base, TOKENS.alice);
      stack.fixture.releaseFinal(await run2, "two");
      await until(() => stack.app.taskEvents!.counters.streamsEndedOnGap === 1);
      await until(() => phases(trace, "replay_gap").length === 1, 10_000);
      await until(() => store.inbox("sub-1").length === 1, 10_000);

      const order = trace.map((t) => t.phase);
      const gapAt = order.indexOf("replay_gap");
      const receivedAt = order.indexOf("event_received");
      expect(gapAt).toBeGreaterThanOrEqual(0);
      expect(receivedAt).toBeGreaterThan(gapAt);
      expect(phases(trace, "event_received").map((t) => t.data?.taskId)).toEqual([next]);
      expect(store.inbox("sub-1").map((row) => row.task_id)).toEqual([next]);
      expect(store.subscription("sub-1")!.gaps).toBe(1);
      expect(lost).not.toBe(next);
    },
    15_000,
  );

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

describe("task.completed push events — durable replay across a producer restart", () => {
  const durable = (dir: string, extra: Partial<import("./task-events.ts").TaskEventsOptions> = {}) => ({
    grants: [
      { principal: "alice", agent: "alpha" },
      { principal: "bob", agent: "alpha" },
    ],
    replayStoreDir: dir,
    ...extra,
  });
  const replayDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "clawconnect-replay-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it("a completion committed before the producer died is replayed to the persisted cursor: no gap, one wake", async () => {
    const dir = replayDir();
    const before = await startStack({ taskEvents: durable(dir) });
    const host = new FakeHost();
    const dbPath = newDb();
    const first = await armedReceiver(before, host, dbPath);
    const cursorBefore = first.store.subscription("sub-1")!.cursor;
    await first.receiver.disconnect();
    const emitted: string[] = [];
    const hub = before.app.taskEvents!;
    const publish = hub.publish.bind(hub);
    hub.publish = async (...args) => {
      await publish(...args);
      emitted.push(args[2]);
    };
    const taskId = await completeTask(before, [first]);
    await until(() => emitted.length === 1);
    before.app.pool.closeAll();

    const after = await startStack({ taskEvents: durable(dir) });
    const second = receiverFor(after, host, dbPath, { id: "r1" });
    await second.receiver.start();
    await until(() => second.store.dispatches("thread-A")[0]?.state === "completed");
    expect(phases(second.trace, "replay_gap")).toHaveLength(0);
    expect(phases(second.trace, "event_received").map((t) => t.data?.eventId)).toEqual([`task.completed/${taskId}`]);
    expect(host.turnStarts).toHaveLength(1);
    // The resumed cursor named the same incarnation the first producer issued.
    expect(cursorBefore?.split(".")[0]).toBe(second.store.subscription("sub-1")!.cursor?.split(".")[0]);
    expect(after.fixture.rpcs.filter((r) => r.method === "chat.send")).toHaveLength(0);
    expect(after.app.pool.forAgent("alpha").sessions.pathCounts()).toMatchObject({
      restartRecoveries: 0,
      transcriptRecoveries: 0,
      waitForJobCalls: 0,
    });
  });

  it("a revoked grant cannot reopen its history when it is granted again", async () => {
    const dir = replayDir();
    const first = await startStack({ taskEvents: durable(dir) });
    const host = new FakeHost();
    const receiver = await armedReceiver(first, host);
    await completeTask(first, [receiver]);
    await until(() => receiver.store.inbox("sub-1").length === 1);
    const cursor = receiver.store.subscription("sub-1")!.cursor!;
    await receiver.receiver.disconnect();
    await first.app.taskEvents!.revoke("alice", "alpha");
    first.app.pool.closeAll();

    const regranted = await startStack({ taskEvents: durable(dir) });
    const events = new EventsClientExtension();
    await mcpClient(`${regranted.base}?agent=alpha`, TOKENS.alice, events);
    const gaps: Array<string | null> = [];
    const sub = await events.subscribe({
      name: "task.completed",
      arguments: { agent: "alpha" },
      delivery: "push",
      cursor,
      onGap: (c) => gaps.push(c),
    });
    cleanups.push(() => sub.cancel().catch(() => {}));
    const next = sub[Symbol.asyncIterator]().next();
    expect(await Promise.race([next.then(() => "event"), settle(300).then(() => "quiet")])).toBe("quiet");
    expect(gaps).toHaveLength(1);
  });

  it("a revocation whose epoch replacement fails denies access at once, reports, and a retry makes it durable", async () => {
    const dir = replayDir();
    const stack = await startStack({ taskEvents: durable(dir) });
    const host = new FakeHost();
    const receiver = await armedReceiver(stack, host);
    const cursorBefore = receiver.store.subscription("sub-1")!.cursor!;
    const taskId = await completeTask(stack, [receiver]);
    await until(() => receiver.store.inbox("sub-1").length === 1);

    // A second stream, still open when the revocation lands.
    const events = new EventsClientExtension();
    await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice, events);
    const sub = await events.subscribe({ name: "task.completed", arguments: { agent: "alpha" }, delivery: "push" });
    const ended = sub[Symbol.asyncIterator]().next().then(
      () => "no error",
      (err: { code: number }) => err.code,
    );

    chmodSync(dir, 0o500);
    cleanups.push(() => chmodSync(dir, 0o700));
    await expect(stack.app.taskEvents!.revoke("alice", "alpha")).rejects.toMatchObject({ code: "EACCES" });
    expect(stack.app.pool.storeHealth().filter((d) => d.kind === "event-replay")).toHaveLength(1);
    // Live access is gone even though the durable replacement is not done.
    expect(await ended).toBe(-32024);
    expect(await subscribeCode(`${stack.base}?agent=alpha`, TOKENS.alice)).toBe(-32024);

    chmodSync(dir, 0o700);
    await stack.app.taskEvents!.revoke("alice", "alpha");
    // A third call has nothing left to do.
    await stack.app.taskEvents!.revoke("alice", "alpha");

    const reopened = new ReplayJournal(partitionDigest("alice", "alpha"), { maxEvents: 256, maxAgeMs: 15 * 60_000 }, { dir });
    const sel = reopened.select(cursorBefore, { nullStart: reopened.head });
    expect(sel.truncated).toBe(true);
    expect(sel.events.map((e) => e.taskId)).not.toContain(taskId);
    expect(sel.events).toEqual([]);
  });

  it("an unreadable snapshot is preserved aside and reported in get_connection_info's degradedStores", async () => {
    const dir = replayDir();
    const seed = await startStack({ taskEvents: durable(dir) });
    seed.app.pool.closeAll();
    const [file] = readdirSync(dir).filter((f) => f.endsWith(".json"));
    writeFileSync(join(dir, file!), "{torn");

    const stack = await startStack({ taskEvents: durable(dir) });
    const degraded = stack.app.pool.storeHealth().filter((d) => d.kind === "event-replay");
    expect(degraded).toHaveLength(1);
    expect(readFileSync(degraded[0]!.preservedAs!, "utf8")).toBe("{torn");
    const client = await mcpClient(`${stack.base}?agent=alpha`, TOKENS.alice);
    const info = await client.callTool({ name: "get_connection_info", arguments: {} });
    const sc = info.structuredContent as { degradedStores?: Array<{ kind: string }> };
    expect(sc.degradedStores?.map((d) => d.kind)).toContain("event-replay");
  });

  it("a failed durable commit fails publication visibly and delivers nothing live", async () => {
    const dir = replayDir();
    const stack = await startStack({ taskEvents: durable(dir) });
    const host = new FakeHost();
    const r = await armedReceiver(stack, host);
    chmodSync(dir, 0o500);
    cleanups.push(() => chmodSync(dir, 0o700));
    await completeTask(stack, [r]);
    await until(() => stack.app.taskEvents!.counters.publishFailed === 1);
    await settle();
    expect(stack.app.taskEvents!.counters.published).toBe(0);
    expect(phases(r.trace, "event_received")).toHaveLength(0);
    expect(host.turnStarts).toHaveLength(0);
  });
});

describe("task.completed push events — stream middleware ordering", () => {
  /**
   * The middleware against a stand-in for the SDK's `next`: the same
   * notification sequence the push stream writes, with completions committed
   * at exact points in it. The real-stream tests above prove the wiring;
   * these pin the interleavings a real stream can only hit by chance.
   */
  const SUB_META = { "io.modelcontextprotocol/subscriptionId": 7 };
  function harness(opts: { active?: () => boolean; replay?: { maxEvents?: number; maxAgeMs?: number } } = {}) {
    const registry = {
      default: "alpha",
      source: "env" as const,
      agents: [{ id: "alpha", url: "ws://unused", password: "pw", openclawAgentId: "main" }],
      groups: {},
      groupLabels: {},
    };
    const hub = new TaskEventsHub(registry, { grants: [{ principal: "alice", agent: "alpha" }], ...(opts.replay ? { replay: opts.replay } : {}) }, {
      isActive: () => opts.active?.() ?? true,
      hasAny: () => true,
    });
    const internals = hub as unknown as {
      partitions: Map<string, { journal: import("./task-event-replay.ts").ReplayJournal; handle: { emit: (...a: unknown[]) => Promise<void> } }>;
      stream: (p: unknown, req: unknown, ctx: unknown, next: (req: unknown, ctx: { mcpReq: { notify: (n: unknown) => Promise<void> } }) => Promise<unknown>) => Promise<unknown>;
    };
    const partition = [...internals.partitions.values()][0]!;
    // Live fan-out is simulated below, so the SDK's own emit is a no-op here.
    vi.spyOn(partition.handle, "emit").mockResolvedValue(undefined);
    const wire: Array<{ method: string; params: Record<string, unknown> }> = [];
    const request = new AbortController();
    const ctx = {
      http: { authInfo: { extra: { identity: { user: "alice" }, credentialId: "cred-a" } } },
      mcpReq: {
        signal: request.signal,
        notify: async (n: { method: string; params: Record<string, unknown> }) => void wire.push(n),
      },
    };
    const open = (cursor: string | null, body: (notify: (n: unknown) => Promise<void>) => Promise<void>) =>
      internals.stream(partition, { method: "events/stream", params: { name: "task.completed", cursor } }, ctx, async (_req, inner) => {
        await body(inner.mcpReq.notify);
        return {};
      });
    const live = (sequence: number, taskId: string) => ({
      method: "notifications/events/event",
      params: {
        eventId: `task.completed/${taskId}`,
        name: "task.completed",
        timestamp: new Date().toISOString(),
        data: { taskId, agent: "alpha", status: "completed" },
        cursor: null,
        _meta: { "clawconnect.internal/sequence": sequence, ...SUB_META },
      },
    });
    const active = { method: "notifications/events/active", params: { cursor: null, truncated: false, heartbeatMs: 30_000, _meta: SUB_META } };
    const delivered = () => wire.filter((n) => n.method === "notifications/events/event").map((n) => (n.params.data as { taskId: string }).taskId);
    const heartbeat = { method: "notifications/events/heartbeat", params: { cursor: null, _meta: SUB_META } };
    return { hub, journal: partition.journal, wire, open, live, active, heartbeat, delivered, request };
  }

  it("a completion committed while the stream activates is delivered exactly once, its late live copy dropped", async () => {
    const h = harness();
    await h.open(null, async (notify) => {
      await h.hub.publish("alice", "alpha", "during-activation");
      await notify(h.active);
      await notify(h.live(1, "during-activation"));
      await h.hub.publish("alice", "alpha", "after");
      await notify(h.live(2, "after"));
    });
    expect(h.delivered()).toEqual(["during-activation", "after"]);
    expect(h.wire[0]).toMatchObject({ method: "notifications/events/active", params: { cursor: h.journal.cursorOf(0), truncated: false } });
    const cursors = h.wire.slice(1).map((n) => n.params.cursor);
    expect(cursors).toEqual([h.journal.cursorOf(1), h.journal.cursorOf(2)]);
    for (const n of h.wire) {
      expect(n.params._meta).toEqual(SUB_META);
    }
  });

  it("a completion during backlog replay follows the backlog, in order, without loss or duplicate", async () => {
    const h = harness();
    await h.hub.publish("alice", "alpha", "b1");
    await h.hub.publish("alice", "alpha", "b2");
    const from = h.journal.cursorOf(0);
    await h.open(from, async (notify) => {
      const activating = notify(h.active);
      // Committed while the backlog is being written: not part of the replay snapshot.
      await h.hub.publish("alice", "alpha", "mid");
      await activating;
      await notify(h.live(3, "mid"));
    });
    expect(h.delivered()).toEqual(["b1", "b2", "mid"]);
  });

  it("a live event past a hole is preceded by the missing occurrence from the journal", async () => {
    const h = harness();
    await h.open(null, async (notify) => {
      await notify(h.active);
      await h.hub.publish("alice", "alpha", "lost-live");
      await h.hub.publish("alice", "alpha", "next");
      await notify(h.live(2, "next"));
      await notify(h.live(1, "lost-live"));
    });
    expect(h.delivered()).toEqual(["lost-live", "next"]);
  });

  it("heartbeats carry the last position actually delivered", async () => {
    const h = harness();
    await h.hub.publish("alice", "alpha", "t1");
    await h.open(h.journal.cursorOf(0), async (notify) => {
      await notify(h.active);
      await notify({ method: "notifications/events/heartbeat", params: { cursor: null, _meta: SUB_META } });
    });
    expect(h.wire.at(-1)).toMatchObject({ method: "notifications/events/heartbeat", params: { cursor: h.journal.cursorOf(1) } });
  });

  it.each([
    ["count", { maxEvents: 1 }, 0],
    ["age", { maxAgeMs: 30 }, 80],
  ] as const)("%s eviction past the last delivery ends the stream instead of skipping the hole", async (_label, replay, pauseMs) => {
    const h = harness({ replay });
    await expect(
      h.open(null, async (notify) => {
        await notify(h.active);
        // t1 commits but its live emit never reaches this stream.
        await h.hub.publish("alice", "alpha", "t1");
        if (pauseMs) await settle(pauseMs);
        await h.hub.publish("alice", "alpha", "t2");
        await notify(h.live(2, "t2"));
      }),
    ).rejects.toThrow(/evicted before delivery/);
    expect(h.delivered()).toEqual([]);
    expect(h.wire.map((n) => n.method)).toEqual(["notifications/events/active"]);
    expect(h.hub.counters.streamsEndedOnGap).toBe(1);

    // The client resumes from the last cursor it was given: a gap first, then t2.
    const resumeFrom = h.wire[0]!.params.cursor as string;
    h.wire.length = 0;
    await h.open(resumeFrom, async (notify) => {
      await notify(h.active);
    });
    expect(h.wire[0]).toMatchObject({ method: "notifications/events/active", params: { truncated: true } });
    expect(h.delivered()).toEqual(["t2"]);
  });

  it.each([
    ["rotated out", (_h: ReturnType<typeof harness>, flip: () => void) => flip()],
    ["revoked", (h: ReturnType<typeof harness>) => void h.hub.revoke("alice", "alpha")],
  ] as const)("a credential %s gets no heartbeat on an idle stream", async (_label, withdraw) => {
    let active = true;
    const h = harness({ active: () => active });
    await h.open(null, async (notify) => {
      await notify(h.active);
      await notify(h.heartbeat);
      withdraw(h, () => (active = false));
      await notify(h.heartbeat);
    });
    expect(h.wire.map((n) => n.method)).toEqual(["notifications/events/active", "notifications/events/heartbeat"]);
    expect(h.hub.counters.deliveriesRefused).toBe(1);
  });

  it("an aborted request stops the backlog before the next write", async () => {
    const h = harness();
    for (const t of ["t1", "t2", "t3"]) await h.hub.publish("alice", "alpha", t);
    const wire = h.wire;
    await h.open(h.journal.cursorOf(0), async (notify) => {
      const original = wire.push.bind(wire);
      wire.push = (...items) => {
        const n = original(...items);
        if (items.some((i) => i.method === "notifications/events/event")) h.request.abort();
        return n;
      };
      await notify(h.active);
      await notify(h.heartbeat);
    });
    expect(h.delivered()).toEqual(["t1"]);
    expect(h.wire.at(-1)?.method).toBe("notifications/events/event");
    // An abort is the client leaving, not a refusal.
    expect(h.hub.counters.deliveriesRefused).toBe(0);
  });

  it("a credential withdrawn mid-replay stops the replay before the next write", async () => {
    let active = true;
    const h = harness({ active: () => active });
    await h.hub.publish("alice", "alpha", "t1");
    await h.hub.publish("alice", "alpha", "t2");
    const wire = h.wire;
    await h.open(h.journal.cursorOf(0), async (notify) => {
      const original = wire.push.bind(wire);
      wire.push = (...items) => {
        const n = original(...items);
        if (items.some((i) => i.method === "notifications/events/event")) active = false;
        return n;
      };
      await notify(h.active);
      await notify(h.live(3, "never"));
    });
    expect(h.delivered()).toEqual(["t1"]);
    expect(h.hub.counters.deliveriesRefused).toBeGreaterThan(0);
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

  it("flags duplicate turn/start attempts and history reads outside one reconciliation pass per start", () => {
    const base = {
      mcp: [
        { at: 0, method: "tools/call", tool: "run_task" },
        { at: 0, method: "events/stream" },
      ],
      gateway: [{ at: 0, method: "chat.send" }],
      core: quietCore,
    };
    const allowed = findViolations({
      ...base,
      host: {
        turnStarts: 1,
        turnCompletions: 1,
        expectedWakes: 1,
        turnStartAttempts: 1,
        historyReads: [{ pass: "r1#2" }, { pass: "r1#2" }],
        receiverStarts: 2,
      },
    });
    expect(allowed).toEqual([]);
    const violations = findViolations({
      ...base,
      host: {
        turnStarts: 1,
        turnCompletions: 1,
        expectedWakes: 1,
        turnStartAttempts: 2,
        historyReads: [{ pass: "r1#1" }, { pass: "r1#2" }, {}],
        receiverStarts: 1,
      },
    });
    expect(violations.map((v) => `${v.boundary}:${v.detail}`)).toEqual([
      "host:turn/start attempted 2, expected 1",
      "hostHistory:1 history read(s) outside restart reconciliation",
      "hostHistory:2 reconciliation pass(es) for 1 receiver start(s)",
    ]);
    expect(countPolls(violations)).toBe(2);
  });

  it("judges the scenario's whole host-wire interval: untagged or foreign history reads and turn/starts are violations", () => {
    const base = {
      mcp: [
        { at: 0, method: "tools/call", tool: "run_task" },
        { at: 0, method: "events/stream" },
      ],
      gateway: [{ at: 0, method: "chat.send" }],
      core: quietCore,
    };
    const judge = (wire: Array<{ method: string; tag?: string }>) => {
      const w = classifyHostWire(wire, "s1");
      return findViolations({
        ...base,
        host: { turnStarts: 1, turnCompletions: 1, expectedWakes: 1, receiverStarts: 2, ...w },
      }).map((v) => `${v.boundary}:${v.detail}`);
    };
    const clean = [
      { method: "thread/start" },
      { method: "turn/start", tag: "turn|s1|initial" },
      { method: "turn/start", tag: "turn|s1|receiver" },
      { method: "thread/turns/list", tag: "history|s1|r1b|1" },
    ];
    expect(judge(clean)).toEqual([]);
    expect(
      judge([
        ...clean,
        { method: "thread/turns/list" },
        { method: "thread/read", tag: "history|s2|r1b|1" },
        { method: "turn/start" },
        { method: "turn/start", tag: "turn|s2|receiver" },
      ]),
    ).toEqual([
      "host:2 unattributed turn/start attempt(s)",
      "hostHistory:2 history read(s) outside restart reconciliation",
    ]);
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

describe("phase 2 sign-off regressions", () => {
  it("revoke() retains pending invalidation and reports degradation on post-rename dir fsync EIO, then recovers on retry", async () => {
    const replayDir = mkdtempSync(join(tmpdir(), "clawconnect-revoke-eio-"));
    cleanups.push(() => rmSync(replayDir, { recursive: true, force: true }));
    const stack = await startStack({
      taskEvents: { grants: [{ principal: "alice", agent: "alpha" }], replayStoreDir: replayDir },
    });
    const host = new FakeHost();
    const r = await armedReceiver(stack, host);
    const beforeCursor = r.store.subscription("sub-1")!.cursor!;
    await completeTask(stack, [r]);
    await until(() => r.store.dispatches("thread-A")[0]?.state === "completed");

    const partitions = (
      stack.app.taskEvents as unknown as {
        partitions: Map<string, { principal: string; agent: string; journal: { syncDir: (file: string) => Promise<void> } }>;
        pendingInvalidations: Map<string, unknown>;
      }
    );
    const partition = [...partitions.partitions.values()].find((p) => p.principal === "alice" && p.agent === "alpha")!;
    let failSync = true;
    const origSync = partition.journal.syncDir;
    partition.journal.syncDir = async (file: string) => {
      if (failSync) throw Object.assign(new Error("dir fsync EIO"), { code: "EIO" });
      return origSync(file);
    };

    await expect(stack.app.taskEvents!.revoke("alice", "alpha")).rejects.toThrow(/EIO/);
    expect(partitions.pendingInvalidations.size).toBe(1);
    expect(stack.app.pool.storeHealth()).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "event-replay", message: expect.stringContaining("EIO") })]),
    );

    failSync = false;
    await expect(stack.app.taskEvents!.revoke("alice", "alpha")).resolves.toBeUndefined();
    expect(partitions.pendingInvalidations.size).toBe(0);

    // Reopening on the same replayDir must treat the old cursor as truncated with zero revoked events.
    const stack2 = await startStack({
      taskEvents: { grants: [{ principal: "alice", agent: "alpha" }], replayStoreDir: replayDir },
    });
    const host2 = new FakeHost();
    const r2 = receiverFor(stack2, host2, newDb(), { id: "r2" });
    r2.store.registerContinuation({ key: "sub-1", agent: "alpha", threadId: "thread-A" });
    r2.store.db.prepare("UPDATE subscriptions SET cursor = ? WHERE key = ?").run(beforeCursor, "sub-1");
    await r2.receiver.start();
    await until(() => phases(r2.trace, "replay_gap").length === 1);
    await settle();
    expect(phases(r2.trace, "event_received")).toHaveLength(0);
  });

  it.each(["interrupted", "inProgress"] as const)(
    "completion arriving during an outstanding history read settles a dispatching claim (%s snapshot)",
    async (snapshotStatus) => {
      const stack = await startStack();
      const dbPath = newDb();
      const store = new ContinuationStore(dbPath);
      cleanups.push(() => store.close());
      const sub = store.registerContinuation({ key: "sub-1", agent: "alpha", threadId: "thread-A" });
      store.bindTask("sub-1", "task-race");
      store.commitOccurrence("sub-1", "r1", {
        eventId: "task.completed/task-race",
        taskId: "task-race",
        cursor: "e.1",
        timestamp: new Date().toISOString(),
      });
      store.matchPending("sub-1");
      store.markReady("thread-A");
      const clientMessageId = "11111111-1111-4111-8111-111111111111";
      expect(store.claim("thread-A", "task-race", "r1", clientMessageId)).toBe(true);

      let releaseRead!: () => void;
      const readEntered = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let finishRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        finishRead = resolve;
      });

      const done: Array<{ threadId: string; turnId: string; output: string; status: string }> = [];
      let receiverRef!: ReceiverT;
      const trace: Array<{ phase: string; data?: Record<string, unknown> }> = [];
      const host: HostPort = {
        isIdle: () => false,
        startTurn: async () => {
          throw new Error("must not retry");
        },
        completedTurns: () => [...done],
        readHistory: async () => {
          releaseRead();
          await readGate;
          return {
            complete: true,
            turns: [
              {
                turnId: "turn-race",
                status: snapshotStatus,
                output: null,
                userMessages: [{ clientId: clientMessageId, text: continuationPrompt(sub.nonce, clientMessageId) }],
              },
            ],
          };
        },
      };
      receiverRef = new Receiver({
        store,
        receiverId: "r1",
        key: "sub-1",
        url: `${stack.base}?agent=alpha`,
        token: TOKENS.alice,
        host,
        trace: (phase, data) => trace.push({ phase, data }),
        reconcileIdleWaitMs: 20,
      });
      cleanups.push(() => receiverRef.close());

      const starting = receiverRef.start();
      await readEntered;
      // Completion arrives while readHistory() is still in flight.
      done.push({ threadId: "thread-A", turnId: "turn-race", output: `CONTINUED-${sub.nonce}`, status: "completed" });
      await receiverRef.onTurnCompleted("turn-race", `CONTINUED-${sub.nonce}`, "completed");
      finishRead();
      await starting;

      const row = store.dispatches("thread-A")[0]!;
      expect(row.state).toBe("completed");
      expect(row.turnId).toBe("turn-race");
      expect(row.output).toBe(`CONTINUED-${sub.nonce}`);
      expect(phases(trace, "dispatch_completed")).toHaveLength(1);
    },
  );

  it("completion arriving during an outstanding history read for an accepted turn settles without emitting reconcile_kept_accepted", async () => {
    const stack = await startStack();
    const dbPath = newDb();
    const store = new ContinuationStore(dbPath);
    cleanups.push(() => store.close());
    const sub = store.registerContinuation({ key: "sub-1", agent: "alpha", threadId: "thread-A" });
    store.bindTask("sub-1", "task-acc-race");
    store.commitOccurrence("sub-1", "r1", {
      eventId: "task.completed/task-acc-race",
      taskId: "task-acc-race",
      cursor: "e.1",
      timestamp: new Date().toISOString(),
    });
    store.matchPending("sub-1");
    store.markReady("thread-A");
    const clientMessageId = "22222222-2222-4222-8222-222222222222";
    expect(store.claim("thread-A", "task-acc-race", "r1", clientMessageId)).toBe(true);
    store.accept("thread-A", "task-acc-race", "turn-acc");

    let releaseRead!: () => void;
    const readEntered = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let finishRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const done: Array<{ threadId: string; turnId: string; output: string; status: string }> = [];
    const trace: Array<{ phase: string; data?: Record<string, unknown> }> = [];
    const host: HostPort = {
      isIdle: () => false,
      startTurn: async () => {
        throw new Error("must not retry");
      },
      completedTurns: () => [...done],
      readHistory: async () => {
        releaseRead();
        await readGate;
        return {
          complete: true,
          turns: [{ turnId: "turn-acc", status: "interrupted", output: null, userMessages: [] }],
        };
      },
    };
    const receiver = new Receiver({
      store,
      receiverId: "r1",
      key: "sub-1",
      url: `${stack.base}?agent=alpha`,
      token: TOKENS.alice,
      host,
      trace: (phase, data) => trace.push({ phase, data }),
      reconcileIdleWaitMs: 20,
    });
    cleanups.push(() => receiver.close());

    const starting = receiver.start();
    await readEntered;
    done.push({ threadId: "thread-A", turnId: "turn-acc", output: `CONTINUED-${sub.nonce}`, status: "completed" });
    await receiver.onTurnCompleted("turn-acc", `CONTINUED-${sub.nonce}`, "completed");
    finishRead();
    await starting;

    const row = store.dispatches("thread-A")[0]!;
    expect(row.state).toBe("completed");
    expect(phases(trace, "reconcile_kept_accepted")).toHaveLength(0);
    expect(phases(trace, "reconcile_already_settled")).toHaveLength(1);
  });

  it("live gateway proxy rejects release() and finalArrived() promptly on rejected chat.send and socket close", async () => {
    const { WebSocketServer, default: WS } = await import("ws");
    const { startGatewayProxy } = await import("../test/openclaw-live.ts");
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => upstream.once("listening", () => r()));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    upstream.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const text = (Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).toString("utf8");
        const frame = JSON.parse(text) as { id?: string; method?: string };
        if (frame.method === "chat.send" && frame.id) {
          ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: "rejected" } }));
          ws.close();
        }
      });
    });
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = await startGatewayProxy(`ws://127.0.0.1:${upstreamPort}`);
    cleanups.push(() => proxy.close());

    const runPromise = proxy.nextRun(2_000);
    const client = new WS(proxy.url);
    cleanups.push(() => client.close());
    await new Promise<void>((r) => client.once("open", () => r()));
    client.send(JSON.stringify({ type: "req", id: "1", method: "chat.send", params: { sessionKey: "s1" } }));

    const run = await runPromise;
    await expect(proxy.release(run, 2_000)).rejects.toThrow(/rejected|closed/);
    await expect(proxy.finalArrived(run, 2_000)).rejects.toThrow(/rejected|closed/);
  });

  it("live gateway proxy rejects nextRun() promptly when a socket closes before chat.send", async () => {
    const { WebSocketServer, default: WS } = await import("ws");
    const { startGatewayProxy } = await import("../test/openclaw-live.ts");
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => upstream.once("listening", () => r()));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    upstream.on("connection", (ws) => ws.close());
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = await startGatewayProxy(`ws://127.0.0.1:${upstreamPort}`);
    cleanups.push(() => proxy.close());

    const runPromise = proxy.nextRun(30_000);
    const client = new WS(proxy.url);
    cleanups.push(() => client.close());
    await expect(runPromise).rejects.toThrow(/closed/);
  });

  it("live gateway proxy rejects release() on a held final after socket or proxy closure", async () => {
    const { WebSocketServer, default: WS } = await import("ws");
    const { startGatewayProxy } = await import("../test/openclaw-live.ts");
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => upstream.once("listening", () => r()));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    upstream.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const text = (Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).toString("utf8");
        const frame = JSON.parse(text) as { id?: string; method?: string; params?: { sessionKey?: string } };
        if (frame.method === "chat.send" && frame.id) {
          ws.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: { runId: "run-held" } }));
          ws.send(
            JSON.stringify({
              type: "event",
              event: "chat",
              payload: {
                runId: "run-held",
                sessionKey: frame.params?.sessionKey ?? "s1",
                state: "final",
                message: { content: [{ type: "text", text: "held answer" }] },
              },
            }),
          );
        }
      });
    });
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = await startGatewayProxy(`ws://127.0.0.1:${upstreamPort}`, { holdFinals: true });
    cleanups.push(() => proxy.close());

    const runPromise = proxy.nextRun(2_000);
    const client = new WS(proxy.url);
    cleanups.push(() => client.close());
    await new Promise<void>((r) => client.once("open", () => r()));
    client.send(JSON.stringify({ type: "req", id: "1", method: "chat.send", params: { sessionKey: "s1" } }));

    const run = await runPromise;
    await proxy.finalArrived(run, 2_000);
    // Close client socket before release() — release() must reject rather than falsely claiming delivery.
    const closed = new Promise<void>((r) => client.once("close", () => r()));
    client.close();
    await closed;
    await settle(20);
    await expect(proxy.release(run, 2_000)).rejects.toThrow(/closed/);
  });
});
