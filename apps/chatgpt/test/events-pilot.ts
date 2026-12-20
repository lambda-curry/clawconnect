/**
 * The task-events pilot, end to end, with a REAL agent.
 *
 *   pnpm --filter chatgpt exec tsx test/events-pilot.ts
 *
 * One process plays everything that is not under test as itself:
 *   - the real createApp HTTP surface on 127.0.0.1 with the pilot enabled,
 *     behind a capture proxy that records every JSON-RPC method (boundary 1);
 *   - the real GatewayPool / SessionManager / OpenClawGateway, talking over a
 *     loopback WebSocket to the OpenClaw protocol fixture, which records every
 *     gateway RPC (boundary 2); core's own path counters are boundary 3;
 *   - a real `codex app-server` in a throwaway CODEX_HOME as the idle agent
 *     whose thread gets woken; every turn/start is counted (boundary 4).
 *
 * Receivers run as forked child processes so a crash is a real SIGKILL and a
 * restart is a new process reading the same SQLite file. Children reach the
 * agent only through this process (IPC), the way a host owns its agent.
 *
 * The wake scenarios first run a real model turn on the thread and record
 * `agent_idle` only once that turn completed, so what gets woken is an agent
 * that was active and went idle — not a fresh thread nobody ever used.
 *
 * Output (outside the repository): a sanitized, correlated trace.jsonl and a
 * summary.json under PILOT_OUT_DIR (default /tmp/clawconnect-events-pilot-<ts>).
 * Every process appends to trace.jsonl synchronously, so line order IS the
 * cross-process order of events; the strict-order checks read it that way.
 *
 * Environment:
 *   PILOT_MODEL            codex model (default gpt-6-luna), reasoning effort low
 *   PILOT_LOCAL_BASE_URL   an OpenAI-compatible endpoint instead of the account login
 *   PILOT_SCENARIOS        comma-separated subset of scenario names
 *   CODEX_HOME_SOURCE      where auth.json is copied FROM (default ~/.codex; read only)
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const IS_RECEIVER = process.argv.includes("--receiver");

// ── Sanitization ─────────────────────────────────────────────────────────────

/** Strings that must never reach the trace, plus any absolute local path. */
function makeSanitizer(secrets: string[]) {
  const live = secrets.filter((s) => s.length >= 4);
  const PATH_RE = /(?:\/(?:Users|Volumes|private|home|var\/folders|tmp)\/[^\s"',)]*)/g;
  const scrub = (text: string) => {
    let out = text;
    for (const s of live) out = out.split(s).join("[redacted]");
    return out.replace(PATH_RE, "[path]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrub(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  return walk;
}

// ── Receiver child ───────────────────────────────────────────────────────────

interface ChildInit {
  type: "init";
  name: string;
  scenario: string;
  dbPath: string;
  tracePath: string;
  receiverId: string;
  key: string;
  url: string;
  token: string;
  crashAt?: string;
  secrets: string[];
  idle: Record<string, boolean>;
  done: Array<{ threadId: string; turnId: string; output: string }>;
}

async function runReceiverChild(): Promise<void> {
  const { ContinuationStore, Receiver } = await import("./events-host.ts");
  type CrashPoint = import("./events-host.ts").CrashPoint;
  const send = (m: Record<string, unknown>) => process.send?.(m);
  let seq = 0;
  const pending = new Map<number, { resolve: (v: { turnId: string }) => void; reject: (e: Error) => void }>();
  const host = {
    idle: new Map<string, boolean>(),
    done: [] as Array<{ threadId: string; turnId: string; output: string }>,
    isIdle(threadId: string) {
      return this.idle.get(threadId) === true;
    },
    startTurn(threadId: string, text: string) {
      const id = ++seq;
      // The host flips the thread busy the moment it accepts a turn; mirror that now.
      this.idle.set(threadId, false);
      send({ type: "start_turn", id, threadId, text });
      return new Promise<{ turnId: string }>((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    completedTurns() {
      return [...this.done];
    },
  };
  let receiver: InstanceType<typeof Receiver> | undefined;
  let store: InstanceType<typeof ContinuationStore> | undefined;
  let init: ChildInit | undefined;
  const report = (err: unknown) => send({ type: "error", error: String(err) });

  process.on("message", (raw) => {
    const m = raw as Record<string, unknown> & { type: string };
    void (async () => {
      switch (m.type) {
        case "init": {
          init = m as unknown as ChildInit;
          const sanitize = makeSanitizer(init.secrets);
          const c = init;
          store = new ContinuationStore(c.dbPath);
          for (const [t, v] of Object.entries(c.idle)) host.idle.set(t, v);
          host.done.push(...c.done);
          receiver = new Receiver({
            store,
            receiverId: c.receiverId,
            key: c.key,
            url: c.url,
            token: c.token,
            host,
            crashAt: c.crashAt as CrashPoint | undefined,
            crash: () => {
              process.kill(process.pid, "SIGKILL");
              throw new Error("unreachable after SIGKILL");
            },
            trace: (phase, data) => {
              const line = sanitize({ at: Date.now(), scenario: c.scenario, process: c.name, phase, ...data });
              // Synchronous append: a line written here survives the SIGKILL that may follow.
              appendFileSync(c.tracePath, `${JSON.stringify(line)}\n`);
              send({ type: "trace", phase, data: sanitize(data ?? {}) });
            },
          });
          await receiver.start();
          send({ type: "ready" });
          break;
        }
        case "idle":
          host.idle.set(String(m.threadId), m.idle === true);
          if (m.idle === true) await receiver?.onIdle().catch(report);
          break;
        case "turn_completed":
          host.done.push({ threadId: String(m.threadId), turnId: String(m.turnId), output: String(m.output) });
          await receiver?.onTurnCompleted(String(m.turnId), String(m.output)).catch(report);
          break;
        case "turn_started":
          pending.get(Number(m.id))?.resolve({ turnId: String(m.turnId) });
          pending.delete(Number(m.id));
          break;
        case "turn_failed":
          pending.get(Number(m.id))?.reject(new Error(String(m.error)));
          pending.delete(Number(m.id));
          break;
        case "task_bound":
          await receiver?.onTaskBound().catch(report);
          send({ type: "ack", id: m.id });
          break;
        case "disconnect":
          await receiver?.disconnect();
          send({ type: "ack", id: m.id });
          break;
        case "reconnect":
          await receiver?.connect();
          send({ type: "ack", id: m.id });
          break;
        case "stop":
          await receiver?.close().catch(() => {});
          store?.close();
          process.exit(0);
      }
    })().catch(report);
  });
  send({ type: "hello" });
}

// ── Parent: the pilot ────────────────────────────────────────────────────────

type Signal =
  | { kind: "trace"; child: string; phase: string; data: Record<string, unknown>; at: number }
  | { kind: "exit"; child: string; signal: string | null; code: number | null; at: number }
  | { kind: "turn_completed"; threadId: string; turnId: string; at: number }
  | { kind: "published"; taskId: string; at: number };

/** Event-driven waiting: a waiter resolves when a matching signal arrives (or already has). */
class Signals {
  readonly history: Signal[] = [];
  private waiters: Array<{ pred: (s: Signal) => boolean; resolve: (s: Signal) => void }> = [];
  emit(s: Signal) {
    this.history.push(s);
    const matched = this.waiters.filter((w) => w.pred(s));
    this.waiters = this.waiters.filter((w) => !matched.includes(w));
    for (const w of matched) w.resolve(s);
  }
  wait(pred: (s: Signal) => boolean, label: string, ms = 120_000): Promise<Signal> {
    const seen = this.history.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (s: Signal) => {
          clearTimeout(timer);
          resolve(s);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timed out waiting for ${label}`));
      }, ms);
      this.waiters.push(waiter);
    });
  }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runPilot(): Promise<number> {
  // Read the operator's real locations BEFORE HOME moves; they are only ever read.
  const realHome = homedir();
  process.env.CODEX_HOME_SOURCE ??= join(realHome, ".codex");
  const pilotHome = mkdtempSync(join(tmpdir(), "events-pilot-home-"));
  process.env.HOME = pilotHome;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = process.env.PILOT_OUT_DIR ?? join("/tmp", `clawconnect-events-pilot-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  const tracePath = join(outDir, "trace.jsonl");
  const summaryPath = join(outDir, "summary.json");
  writeFileSync(tracePath, "");

  const token = `pilot-${randomBytes(18).toString("hex")}`;
  const secrets = [token, realHome, pilotHome, process.env.CODEX_HOME_SOURCE, tmpdir()].filter(
    (s): s is string => Boolean(s),
  );
  const sanitize = makeSanitizer(secrets);
  const trace = (scenario: string, phase: string, data: Record<string, unknown> = {}) => {
    const line = sanitize({ at: Date.now(), scenario, process: "parent", phase, ...data });
    appendFileSync(tracePath, `${JSON.stringify(line)}\n`);
  };

  const { createApp } = await import("../src/app.ts");
  const { startOpenClawFixture } = await import("./openclaw-fixture.ts");
  const { ContinuationStore } = await import("./events-host.ts");
  const { startMcpCaptureProxy, findViolations, countPolls } = await import("./zero-poll.ts");
  const { createIsolatedCodexHome, CodexAppServer } = await import("./codex-app-server.ts");
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const { EventsClientExtension } = await import("@modelcontextprotocol/client/ext/events");

  const model = process.env.PILOT_MODEL ?? "gpt-6-luna";
  const only = process.env.PILOT_SCENARIOS?.split(",").map((s) => s.trim());
  const signals = new Signals();
  const results: Array<Record<string, unknown>> = [];
  const cleanup: Array<() => unknown> = [];
  const liveChildren = new Set<ChildProcess>();

  const iso = createIsolatedCodexHome({
    model,
    reasoningEffort: "low",
    ...(process.env.PILOT_LOCAL_BASE_URL ? { baseUrl: process.env.PILOT_LOCAL_BASE_URL } : {}),
  });
  secrets.push(iso.home, iso.workdir);
  let authChanged: boolean | null = null;
  let codex: InstanceType<typeof CodexAppServer> | undefined;
  let fatal: string | undefined;

  try {
    codex = new CodexAppServer(iso);
    await codex.initialize();
    const cx = codex;

    // ── The agent host: owns codex threads, counts every turn/start ─────────
    type TurnSource = "receiver" | "warmup" | "initial";
    /** The marker each scenario's continuation must produce. */
    const expectedOutput = new Map<string, string>();
    const host = {
      busy: new Map<string, boolean>(),
      outputs: new Map<string, string>(),
      turns: [] as Array<{
        scenario: string;
        threadId: string;
        turnId: string;
        source: TurnSource;
        startedAt: number;
        completedAt?: number;
        output?: string;
        status?: string;
      }>,
      attached: new Map<string, Set<ChildProcess>>(),
      done(threadId: string) {
        return this.turns
          .filter((t) => t.threadId === threadId && t.completedAt !== undefined)
          .map((t) => ({ threadId, turnId: t.turnId, output: t.output ?? "" }));
      },
      async startTurn(scenario: string, threadId: string, text: string, source: TurnSource) {
        if (this.busy.get(threadId)) throw new Error("thread busy");
        this.busy.set(threadId, true);
        // Attempted and accepted are separate facts: a turn/start that never
        // answers must still be visible as attempted.
        trace(scenario, "turn_start_attempted", { threadId, source });
        try {
          const res = await cx.request<{ turn: { id: string } }>("turn/start", {
            threadId,
            input: [{ type: "text", text, text_elements: [] }],
            effort: "low",
          });
          this.turns.push({ scenario, threadId, turnId: res.turn.id, source, startedAt: Date.now() });
          trace(scenario, "turn_started", { threadId, turnId: res.turn.id, source });
          return res.turn.id;
        } catch (err) {
          this.busy.set(threadId, false);
          trace(scenario, "turn_start_failed", { threadId, source, error: (err as Error).message });
          throw err;
        }
      },
    };

    cx.onNotification((n) => {
      if (n.method === "item/completed") {
        const item = n.params.item as { type?: string; text?: string } | undefined;
        if (item?.type === "agentMessage" && typeof item.text === "string") {
          host.outputs.set(String(n.params.turnId), item.text.trim());
        }
      }
      if (n.method === "turn/completed") {
        const threadId = String(n.params.threadId);
        const completed = n.params.turn as { id: string; status?: string };
        const turnId = String(completed.id);
        const status = String(completed.status ?? "unknown");
        const turn = host.turns.find((t) => t.turnId === turnId);
        const output = host.outputs.get(turnId) ?? "";
        if (turn) {
          turn.completedAt = Date.now();
          turn.output = output;
          turn.status = status;
          const expected = turn.source === "receiver" ? expectedOutput.get(turn.scenario) : undefined;
          trace(turn.scenario, "assistant_output", {
            threadId,
            turnId,
            source: turn.source,
            observed: output,
            ...(expected ? { expected, matches: output === expected } : {}),
          });
          trace(turn.scenario, "turn_completed", { threadId, turnId, source: turn.source, status });
        }
        host.busy.set(threadId, false);
        signals.emit({ kind: "turn_completed", threadId, turnId, at: Date.now() });
        for (const child of host.attached.get(threadId) ?? []) {
          if (!child.connected) continue;
          child.send({ type: "turn_completed", threadId, turnId, output });
          child.send({ type: "idle", threadId, idle: true });
        }
      }
    });

    const newThread = async () =>
      (
        await cx.request<{ thread: { id: string } }>("thread/start", {
          cwd: iso.workdir,
          approvalPolicy: "never",
          sandbox: "read-only",
          ephemeral: true,
        })
      ).thread.id;

    // ── One fresh ClawConnect stack per scenario, so each boundary count is its own ──
    async function startStack(eventsOn: boolean) {
      process.env.MCP_USER_TOKENS = `pilot:${token}`;
      delete process.env.PUBLIC_MCP_PASS;
      const fixture = await startOpenClawFixture({
        onFinal: (run) => trace(current, "gateway_final", { upstreamRunId: run.runId }),
      });
      const jobStoreDir = mkdtempSync(join(pilotHome, "jobs-"));
      const app = createApp(
        {
          default: "pilot-agent",
          source: "env",
          agents: [{ id: "pilot-agent", url: fixture.url, password: "pw", openclawAgentId: "main" }],
          groups: {},
          groupLabels: {},
        },
        {
          jobStoreDir,
          widgetHtmlPath: join(jobStoreDir, "no-widget.html"),
          ...(eventsOn
            ? {
                taskEvents: {
                  grants: [{ principal: "pilot", agent: "pilot-agent" }],
                  onEmit: ({ eventId, taskId }) => trace(current, "event_emitted", { eventId, taskId }),
                },
              }
            : {}),
        },
      );
      const hub = app.taskEvents;
      if (hub) {
        const publish = hub.publish.bind(hub);
        // publish() is what core's live-only observer calls once the job is
        // completed, so entering it is the producer's task_completed.
        hub.publish = async (principal, agent, taskId) => {
          trace(current, "task_completed", { taskId });
          await publish(principal, agent, taskId);
          signals.emit({ kind: "published", taskId, at: Date.now() });
        };
      }
      const server: Server = createServer(app.requestListener);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const proxy = await startMcpCaptureProxy((server.address() as AddressInfo).port);
      const url = `http://127.0.0.1:${proxy.port}/mcp?agent=pilot-agent`;
      const clients: Array<InstanceType<typeof Client>> = [];
      const close = async () => {
        for (const c of clients) await c.close().catch(() => {});
        await proxy.close();
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        app.pool.closeAll();
        await fixture.close();
      };
      // A submitter on an events stack declares the Events extension, which
      // (with the single-agent scope) is what makes its run_task live-only.
      const submitter = async () => {
        const client = new Client(
          { name: "pilot-submitter", version: "0.0.0" },
          {
            capabilities: {},
            versionNegotiation: { mode: { pin: "2026-07-28" } },
            ...(eventsOn ? { extensions: [new EventsClientExtension()] } : {}),
          },
        );
        await client.connect(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        );
        clients.push(client);
        return client;
      };
      return { app, fixture, proxy, url, close, submitter };
    }
    type Stack = Awaited<ReturnType<typeof startStack>>;

    const runTask = async (stack: Stack) => {
      const client = await stack.submitter();
      const res = await client.callTool({
        name: "run_task",
        arguments: { task: "pilot task", agent: "pilot-agent" },
      });
      const taskId = (res.structuredContent as { taskId?: string } | undefined)?.taskId;
      if (!taskId) throw new Error("run_task returned no taskId");
      trace(current, "task_submitted", { taskId });
      return taskId;
    };

    // ── Receiver children ──────────────────────────────────────────────────
    let ackSeq = 0;
    async function startChild(
      scenario: string,
      name: string,
      o: { stack: Stack; dbPath: string; threadId: string; key: string; receiverId: string; crashAt?: string },
    ) {
      const key = `${scenario}/${name}`;
      const child = fork(SELF, ["--receiver"], {
        execArgv: process.execArgv,
        env: { PATH: process.env.PATH ?? "", HOME: pilotHome },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      liveChildren.add(child);
      const stderr: string[] = [];
      child.stderr?.on("data", (b: Buffer) => stderr.push(b.toString()));
      let attached = host.attached.get(o.threadId);
      if (!attached) host.attached.set(o.threadId, (attached = new Set()));
      attached.add(child);
      child.on("exit", (code, signal) => {
        liveChildren.delete(child);
        attached!.delete(child);
        trace(scenario, "child_exit", { child: name, code, signal });
        signals.emit({ kind: "exit", child: key, code, signal, at: Date.now() });
      });
      child.on("message", (raw) => {
        const m = raw as Record<string, unknown> & { type: string };
        if (m.type === "trace") {
          signals.emit({ kind: "trace", child: key, phase: String(m.phase), data: m.data as Record<string, unknown>, at: Date.now() });
        } else if (m.type === "ready") {
          signals.emit({ kind: "trace", child: key, phase: "__ready", data: {}, at: Date.now() });
        } else if (m.type === "hello") {
          signals.emit({ kind: "trace", child: key, phase: "__hello", data: {}, at: Date.now() });
        } else if (m.type === "ack") {
          signals.emit({ kind: "trace", child: key, phase: `__ack${String(m.id)}`, data: {}, at: Date.now() });
        } else if (m.type === "error") {
          trace(scenario, "child_error", { child: name, error: String(m.error) });
        } else if (m.type === "start_turn") {
          const id = m.id;
          host
            .startTurn(scenario, String(m.threadId), String(m.text), "receiver")
            .then((turnId) => child.connected && child.send({ type: "turn_started", id, turnId }))
            .catch((err: Error) => child.connected && child.send({ type: "turn_failed", id, error: err.message }));
        }
      });
      await signals.wait((s) => s.kind === "trace" && s.child === key && s.phase === "__hello", `${key} hello`, 30_000);
      const init: ChildInit = {
        type: "init",
        name,
        scenario,
        dbPath: o.dbPath,
        tracePath,
        receiverId: o.receiverId,
        key: o.key,
        url: o.stack.url,
        token,
        ...(o.crashAt ? { crashAt: o.crashAt } : {}),
        secrets,
        idle: { [o.threadId]: !host.busy.get(o.threadId) },
        done: host.done(o.threadId),
      };
      child.send(init);
      await signals.wait((s) => s.kind === "trace" && s.child === key && s.phase === "__ready", `${key} ready`, 30_000);
      const command = async (type: string) => {
        const id = ++ackSeq;
        child.send({ type, id });
        await signals.wait((s) => s.kind === "trace" && s.child === key && s.phase === `__ack${id}`, `${key} ${type}`, 30_000);
      };
      const stop = async () => {
        if (!child.connected) return;
        const exited = signals.wait((s) => s.kind === "exit" && s.child === key, `${key} exit`, 10_000);
        child.send({ type: "stop" });
        await exited.catch(() => child.kill("SIGKILL"));
      };
      return { child, name, command, stop, stderr };
    }
    type Child = Awaited<ReturnType<typeof startChild>>;

    // Child names repeat across scenarios; every lookup is scoped to the running one.
    let current = "";
    const scoped = (child: string) => `${current}/${child}`;
    const tracesOf = (child: string, phase: string) =>
      signals.history.filter((s) => s.kind === "trace" && s.child === scoped(child) && s.phase === phase);
    const waitTrace = (child: string, phase: string, ms?: number) =>
      signals.wait(
        (s) => s.kind === "trace" && s.child === scoped(child) && s.phase === phase,
        `${scoped(child)} ${phase}`,
        ms,
      );

    // ── Scenario scaffolding ────────────────────────────────────────────────
    interface Ctx {
      name: string;
      stack: Stack;
      store: InstanceType<typeof ContinuationStore>;
      dbPath: string;
      threadId: string;
      key: string;
      nonce: string;
      children: Child[];
      checks: Record<string, boolean>;
      notes: string[];
      timings: Record<string, number>;
      taskId?: string;
      /** The real turn that made the agent active before it went idle. */
      initialTurnId?: string;
    }

    async function scenario(
      name: string,
      expectedWakes: number,
      body: (ctx: Ctx) => Promise<void>,
      opts: { eventsOn?: boolean; withThread?: boolean; evidence?: { mcp: string[]; gateway: string[] } } = {},
    ) {
      if (only && !only.includes(name)) return;
      current = name;
      const started = Date.now();
      trace(name, "scenario_start", { expectedWakes });
      const stack = await startStack(opts.eventsOn !== false);
      const dbDir = mkdtempSync(join(pilotHome, "receiver-"));
      const dbPath = join(dbDir, "receiver.sqlite");
      const store = new ContinuationStore(dbPath);
      const threadId = opts.withThread === false ? "none" : await newThread();
      const key = `sub-${randomUUID().slice(0, 8)}`;
      const sub = store.registerContinuation({ key, agent: "pilot-agent", threadId });
      expectedOutput.set(name, `CONTINUED-${sub.nonce}`);
      const ctx: Ctx = {
        name,
        stack,
        store,
        dbPath,
        threadId,
        key,
        nonce: sub.nonce,
        children: [],
        checks: {},
        notes: [],
        timings: {},
      };
      let error: string | undefined;
      try {
        await body(ctx);
      } catch (err) {
        error = (err as Error).message;
        trace(name, "scenario_error", { error });
      }
      for (const c of ctx.children) await c.stop().catch(() => {});
      const receiverTurns = host.turns.filter((t) => t.scenario === name && t.source === "receiver");
      const captures = {
        mcp: stack.proxy.calls,
        gateway: stack.fixture.rpcs,
        core: stack.app.pool.forAgent("pilot-agent").sessions.pathCounts(),
        host: {
          turnStarts: receiverTurns.length,
          turnCompletions: receiverTurns.filter((t) => t.completedAt !== undefined).length,
          expectedWakes,
        },
        ...(opts.evidence ? { evidence: opts.evidence } : {}),
      };
      const violations = findViolations(captures);
      const dispatches = store.dispatches();
      const result = {
        scenario: name,
        expectedWakes,
        wakes: receiverTurns.length,
        polls: countPolls(violations),
        violations,
        dispatchStates: dispatches.map((d) => d.state),
        outputs: receiverTurns.map((t) => t.output ?? null),
        outputsMatchNonce: receiverTurns.every((t) => t.output === `CONTINUED-${ctx.nonce}`),
        inboxRows: store.inbox(key).length,
        gaps: store.subscription(key)?.gaps ?? 0,
        boundaryEvidence: {
          mcpMethods: countBy(stack.proxy.calls.map((c) => c.tool ?? c.method)),
          gatewayMethods: countBy(stack.fixture.rpcs.map((r) => r.method)),
          coreCounters: captures.core,
          hostTurnStarts: receiverTurns.length,
        },
        published: stack.app.taskEvents?.counters.published ?? 0,
        checks: ctx.checks,
        timingsMs: ctx.timings,
        notes: ctx.notes,
        durationMs: Date.now() - started,
        ...(error ? { error } : {}),
      };
      result.checks.noScenarioError = !error;
      if (opts.eventsOn !== false) {
        result.checks.zeroPollViolations = violations.length === 0;
        // Hard gates on the continuation itself, not just on the dispatch row.
        result.checks.turnCountExact = receiverTurns.length === expectedWakes;
        result.checks.outputsMatchNonce = result.outputsMatchNonce;
        result.checks.turnsCompletedSuccessfully = receiverTurns.every((t) => t.status === "completed");
        result.checks.continuationOnScenarioThread = receiverTurns.every((t) => t.threadId === threadId);
        const turnIds = new Set(receiverTurns.map((t) => t.turnId));
        result.checks.dispatchCorrelates = dispatches.every(
          (d) => d.taskId === ctx.taskId && d.threadId === threadId && (d.turnId === null || turnIds.has(d.turnId)),
        );
        const received = scenarioTrace(name).filter((r) => r.phase === "event_received");
        result.checks.eventsNameTheTask =
          received.length > 0 && received.every((r) => r.taskId === ctx.taskId);
        if (ctx.initialTurnId) Object.assign(result.checks, strictOrder(ctx, receiverTurns));
      }
      const pass = Object.values(result.checks).every(Boolean);
      results.push({ ...result, pass });
      trace(name, "scenario_end", { pass, wakes: result.wakes, polls: result.polls });
      store.close();
      await stack.close();
      rmSync(dbDir, { recursive: true, force: true });
    }

    const bindAndNotify = async (ctx: Ctx, taskId: string) => {
      ctx.store.bindTask(ctx.key, taskId);
      ctx.taskId = taskId;
      trace(ctx.name, "task_bound", { taskId, threadId: ctx.threadId, expectedNonce: ctx.nonce });
      for (const c of ctx.children) if (c.child.connected) await c.command("task_bound");
    };

    /**
     * Makes the thread a previously active agent: a real model turn starts
     * (the receivers are told the thread is busy), and only once its
     * turn/completed arrives successful is `agent_idle` recorded. The host's
     * turn/completed handler is also what tells the receivers it is idle.
     */
    const beginInitialTurn = async (ctx: Ctx) => {
      for (const c of ctx.children) {
        if (c.child.connected) c.child.send({ type: "idle", threadId: ctx.threadId, idle: false });
      }
      const turnId = await host.startTurn(ctx.name, ctx.threadId, "Reply with only the word READY.", "initial");
      ctx.initialTurnId = turnId;
      return {
        idle: async () => {
          await signals.wait((s) => s.kind === "turn_completed" && s.turnId === turnId, "initial turn");
          const turn = host.turns.find((t) => t.turnId === turnId)!;
          ctx.checks.initialTurnCompleted = turn.status === "completed";
          ctx.checks.initialTurnOnScenarioThread = turn.threadId === ctx.threadId;
          trace(ctx.name, "agent_idle", { threadId: ctx.threadId, turnId });
        },
      };
    };

    type TraceRow = Record<string, unknown> & { index: number; scenario: string; phase: string; process: string };
    const scenarioTrace = (name: string): TraceRow[] =>
      readFileSync(tracePath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line, index): TraceRow => ({ ...(JSON.parse(line) as TraceRow), index }))
        .filter((r) => r.scenario === name);

    /**
     * The proof that a previously active agent was woken by the event and by
     * nothing else: each step's first record comes strictly after the one
     * before it, in the one file every process appends to.
     */
    function strictOrder(ctx: Ctx, receiverTurns: Array<{ turnId: string }>): Record<string, boolean> {
      const rows = scenarioTrace(ctx.name);
      const parent = (phase: string, pred: (r: Record<string, unknown>) => boolean = () => true) =>
        rows.find((r) => r.process === "parent" && r.phase === phase && pred(r));
      const any = (phase: string, pred: (r: Record<string, unknown>) => boolean = () => true) =>
        rows.find((r) => r.phase === phase && pred(r));
      const cont = receiverTurns[0]?.turnId;
      const byTask = (r: Record<string, unknown>) => r.taskId === ctx.taskId;
      const finalRow = parent("gateway_final");
      const steps: Array<[string, { index: number } | undefined]> = [
        ["initial turn_completed", parent("turn_completed", (r) => r.turnId === ctx.initialTurnId && r.status === "completed")],
        ["agent_idle", parent("agent_idle", (r) => r.turnId === ctx.initialTurnId && r.threadId === ctx.threadId)],
        ["gateway_final", finalRow],
        ["task_completed", parent("task_completed", byTask)],
        ["event_emitted", parent("event_emitted", byTask)],
        ["event_received", any("event_received", byTask)],
        ["inbox_committed", any("inbox_committed", byTask)],
        ["dispatch_claimed", any("dispatch_claimed", (r) => byTask(r) && r.threadId === ctx.threadId)],
        ["turn_started", parent("turn_started", (r) => r.turnId === cont && r.threadId === ctx.threadId && r.source === "receiver")],
        ["assistant_output", parent("assistant_output", (r) => r.turnId === cont && r.matches === true)],
        ["turn_completed", parent("turn_completed", (r) => r.turnId === cont && r.status === "completed")],
      ];
      const missing = steps.filter(([, row]) => row === undefined).map(([label]) => label);
      const ordered = steps.every(([, row], i) => i === 0 || (row !== undefined && steps[i - 1]![1] !== undefined && row.index > steps[i - 1]![1]!.index));
      if (missing.length) ctx.notes.push(`strict order: missing ${missing.join(", ")}`);
      else if (!ordered) ctx.notes.push(`strict order violated: ${steps.map(([l, r]) => `${l}@${r!.index}`).join(" < ")}`);
      return {
        strictOrderComplete: missing.length === 0,
        strictOrder: missing.length === 0 && ordered,
        sameThreadInitialAndContinuation:
          parent("turn_started", (r) => r.turnId === ctx.initialTurnId)?.threadId === ctx.threadId &&
          parent("turn_started", (r) => r.turnId === cont)?.threadId === ctx.threadId,
      };
    }
    const releaseFinal = async (ctx: Ctx, runPromise: ReturnType<Stack["fixture"]["nextRun"]>) => {
      const run = await runPromise;
      ctx.timings.releasedAt = Date.now();
      ctx.stack.fixture.releaseFinal(run, "pilot task finished");
    };
    const waitCompleted = async (ctx: Ctx, child: string) => {
      const done = await waitTrace(child, "dispatch_completed");
      const turn = host.turns.find((t) => t.scenario === ctx.name && t.source === "receiver");
      if (turn && ctx.timings.releasedAt) {
        ctx.timings.releaseToTurnStart = turn.startedAt - ctx.timings.releasedAt;
        ctx.timings.releaseToCompleted = done.at - ctx.timings.releasedAt;
      }
    };
    const relTimings = (ctx: Ctx) => {
      if (!ctx.timings.releasedAt) return;
      const base = ctx.timings.releasedAt;
      delete ctx.timings.releasedAt;
      for (const [k, v] of Object.entries(ctx.timings)) if (v > 1e12) ctx.timings[k] = v - base;
    };

    // 1. happy ───────────────────────────────────────────────────────────────
    await scenario("happy", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      // The agent is mid-turn when it delegates, then goes idle; only then does the task finish.
      const initial = await beginInitialTurn(ctx);
      const runPromise = ctx.stack.fixture.nextRun();
      const taskId = await runTask(ctx.stack);
      await bindAndNotify(ctx, taskId);
      await initial.idle();
      await releaseFinal(ctx, runPromise);
      await waitCompleted(ctx, "r1");
      ctx.checks.oneDispatchCompleted =
        ctx.store.dispatches().length === 1 && ctx.store.dispatches()[0]!.state === "completed";
      relTimings(ctx);
    });

    // 2. duplicate_concurrent ───────────────────────────────────────────────
    await scenario("duplicate_concurrent", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      const r2 = await startChild(ctx.name, "r2", { ...ctx, receiverId: "r2", stack: ctx.stack });
      ctx.children.push(r1, r2);
      const initial = await beginInitialTurn(ctx);
      const runPromise = ctx.stack.fixture.nextRun();
      const taskId = await runTask(ctx.stack);
      await bindAndNotify(ctx, taskId);
      await initial.idle();
      await releaseFinal(ctx, runPromise);
      await Promise.all([waitTrace("r1", "event_received"), waitTrace("r2", "event_received")]);
      await signals.wait(
        (s) => s.kind === "trace" && s.phase === "dispatch_completed" && (s.child === scoped("r1") || s.child === scoped("r2")),
        "either receiver completes",
      );
      await delay(1_500);
      const committed = tracesOf("r1", "inbox_committed").length + tracesOf("r2", "inbox_committed").length;
      const duplicate = tracesOf("r1", "inbox_duplicate").length + tracesOf("r2", "inbox_duplicate").length;
      ctx.checks.bothReceived = tracesOf("r1", "event_received").length === 1 && tracesOf("r2", "event_received").length === 1;
      ctx.checks.oneCommitOneDuplicate = committed === 1 && duplicate === 1;
      ctx.checks.oneInboxRow = ctx.store.inbox(ctx.key).length === 1;
      ctx.notes.push(
        `claimed by ${tracesOf("r1", "dispatch_claimed").length ? "r1" : "r2"}; claim_lost seen ${
          tracesOf("r1", "claim_lost").length + tracesOf("r2", "claim_lost").length
        }x`,
      );
      relTimings(ctx);
    });

    // 3. disconnect_replay ──────────────────────────────────────────────────
    await scenario("disconnect_replay", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      await r1.command("disconnect");
      const initial = await beginInitialTurn(ctx);
      const runPromise = ctx.stack.fixture.nextRun();
      const taskId = await runTask(ctx.stack);
      await bindAndNotify(ctx, taskId);
      await initial.idle();
      await releaseFinal(ctx, runPromise);
      await signals.wait((s) => s.kind === "published" && s.taskId === taskId, "publication");
      ctx.checks.nothingReceivedWhileDisconnected = tracesOf("r1", "event_received").length === 0;
      await delay(500);
      await r1.command("reconnect");
      await waitCompleted(ctx, "r1");
      const resumed = signals.history.filter(
        (s) => s.kind === "trace" && s.child === scoped("r1") && s.phase === "stream_active" && s.data.resumed === true,
      );
      ctx.checks.resumedFromCursor = resumed.length === 1;
      ctx.checks.noGap = tracesOf("r1", "replay_gap").length === 0;
      relTimings(ctx);
    });

    // 4. fast_completion sub-races ──────────────────────────────────────────
    await scenario("fast_completion/final_before_ack", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      ctx.stack.fixture.planNextSend({ kind: "final-before-ack", text: "instant" });
      ctx.timings.releasedAt = Date.now();
      const taskId = await runTask(ctx.stack);
      await bindAndNotify(ctx, taskId);
      await waitCompleted(ctx, "r1");
      ctx.checks.publishedOnce = ctx.stack.app.taskEvents?.counters.published === 1;
      relTimings(ctx);
    });

    await scenario("fast_completion/before_bind", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      ctx.stack.fixture.planNextSend({ kind: "final-after-ack", text: "quick" });
      ctx.timings.releasedAt = Date.now();
      const taskId = await runTask(ctx.stack);
      await waitTrace("r1", "inbox_committed");
      ctx.checks.bufferedUnmatched =
        ctx.store.inbox(ctx.key)[0]?.state === "unmatched" && ctx.store.dispatches().length === 0;
      await bindAndNotify(ctx, taskId);
      await waitCompleted(ctx, "r1");
      relTimings(ctx);
    });

    await scenario("fast_completion/busy_thread", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      const runPromise = ctx.stack.fixture.nextRun();
      const taskId = await runTask(ctx.stack);
      await bindAndNotify(ctx, taskId);
      // A real turn makes the thread busy; the completion lands while it runs.
      r1.child.send({ type: "idle", threadId: ctx.threadId, idle: false });
      const warmup = await host.startTurn(ctx.name, ctx.threadId, "Reply with only the word WAITING.", "warmup");
      await releaseFinal(ctx, runPromise);
      const matched = await waitTrace("r1", "task_matched");
      const warmupDone = await signals.wait(
        (s) => s.kind === "turn_completed" && s.turnId === warmup,
        "warmup turn",
      );
      await waitCompleted(ctx, "r1");
      const receiverTurn = host.turns.find((t) => t.scenario === ctx.name && t.source === "receiver");
      ctx.checks.eventArrivedWhileBusy = matched.at < warmupDone.at;
      ctx.checks.wokeOnlyAfterIdle = receiverTurn !== undefined && receiverTurn.startedAt >= warmupDone.at;
      relTimings(ctx);
    });

    // 5. receiver_restart at every crash point ──────────────────────────────
    const restartExpect: Record<string, { state: string; turns: number; replay: boolean }> = {
      before_inbox_commit: { state: "completed", turns: 1, replay: true },
      after_inbox_commit: { state: "completed", turns: 1, replay: false },
      after_claim: { state: "uncertain", turns: 0, replay: false },
      after_turn_start: { state: "uncertain", turns: 1, replay: false },
      after_accept: { state: "completed", turns: 1, replay: false },
      after_complete: { state: "completed", turns: 1, replay: true },
    };
    for (const [point, want] of Object.entries(restartExpect)) {
      await scenario(`receiver_restart/${point}`, want.turns, async (ctx) => {
        const r1 = await startChild(ctx.name, "r1a", { ...ctx, receiverId: "r1", stack: ctx.stack, crashAt: point });
        ctx.children.push(r1);
        const initialCursor = ctx.store.subscription(ctx.key)!.cursor;
        const runPromise = ctx.stack.fixture.nextRun();
        const taskId = await runTask(ctx.stack);
        await bindAndNotify(ctx, taskId);
        const killed = signals.wait((s) => s.kind === "exit" && s.child === scoped("r1a"), "crash exit");
        await releaseFinal(ctx, runPromise);
        const exit = (await killed) as Extract<Signal, { kind: "exit" }>;
        ctx.checks.killedBySigkill = exit.signal === "SIGKILL";
        // Let any turn the dead receiver started finish on the host before restarting.
        const started = host.turns.find((t) => t.scenario === ctx.name && t.source === "receiver");
        if (started && started.completedAt === undefined) {
          await signals.wait((s) => s.kind === "turn_completed" && s.turnId === started.turnId, "orphaned turn");
        }
        const turnsAtCrash = host.turns.filter((t) => t.scenario === ctx.name && t.source === "receiver").length;
        if (point === "after_complete") {
          ctx.store.db.prepare("UPDATE subscriptions SET cursor = ? WHERE key = ?").run(initialCursor, ctx.key);
          ctx.notes.push("cursor rewound to the pre-event position to force a redelivery");
        }
        const r1b = await startChild(ctx.name, "r1b", { ...ctx, receiverId: "r1", stack: ctx.stack });
        ctx.children.push(r1b);
        if (want.replay) {
          await waitTrace("r1b", point === "after_complete" ? "inbox_duplicate" : "inbox_committed");
        }
        if (want.state === "completed" && point !== "after_complete") {
          await waitTrace("r1b", "dispatch_completed");
        }
        // Long enough for a wrongful retry to show up as a turn/start; nothing waits on it.
        await delay(3_000);
        const [row] = ctx.store.dispatches();
        const turns = host.turns.filter((t) => t.scenario === ctx.name && t.source === "receiver").length;
        ctx.checks.finalState = row?.state === want.state;
        ctx.checks.turnCount = turns === want.turns;
        ctx.checks.noRetryAfterRestart = turns - turnsAtCrash === (point.startsWith("before_inbox") || point === "after_inbox_commit" ? 1 : 0);
        if (want.state === "uncertain") ctx.checks.uncertainSurfaced = tracesOf("r1b", "dispatch_uncertain").length === 1;
        ctx.notes.push(`state after restart: ${row?.state}; turns before/after restart: ${turnsAtCrash}/${turns}`);
        relTimings(ctx);
      });
    }

    // 6. negative control: the ordinary polling path, same instrumentation ──
    await scenario(
      "negative_control/ordinary_polling",
      0,
      async (ctx) => {
        const runPromise = ctx.stack.fixture.nextRun();
        const jobId = await runTask(ctx.stack);
        await releaseFinal(ctx, runPromise);
        const client = await ctx.stack.submitter();
        let checks = 0;
        let last: { status?: string; isTerminal?: boolean; error?: unknown } = {};
        while (last.isTerminal !== true && checks < 20) {
          checks += 1;
          const res = await client.callTool({ name: "check_task", arguments: { jobId } });
          last = (res.structuredContent ?? {}) as typeof last;
          if (last.isTerminal !== true) await delay(250);
        }
        ctx.notes.push(`check_task called ${checks}x; last status ${String(last.status)}, terminal ${String(last.isTerminal)}`);
        // The control means something only if the poll actually found the job and saw it finish.
        ctx.checks.checkTaskRetrievedTerminalJob = last.isTerminal === true && last.status === "completed";
        const v = findViolations({
          mcp: ctx.stack.proxy.calls,
          gateway: ctx.stack.fixture.rpcs,
          core: ctx.stack.app.pool.forAgent("pilot-agent").sessions.pathCounts(),
          host: { turnStarts: 0, turnCompletions: 0, expectedWakes: 0 },
          evidence: { mcp: ["run_task"], gateway: ["chat.send"] },
        });
        const at = (boundary: string) => v.filter((x) => x.boundary === boundary).map((x) => x.detail);
        const core = ctx.stack.app.pool.forAgent("pilot-agent").sessions.pathCounts();
        ctx.checks.evidencePresent = at("evidence").length === 0;
        ctx.checks.mcpBoundaryFlagsCheckTask = at("mcp").includes("tools/call check_task");
        ctx.checks.gatewayBoundaryFlagsTranscriptReads = at("gateway").some(
          (d) => d === "chat.history" || d === "sessions.messages.subscribe",
        );
        ctx.checks.coreBoundaryFlagsWatchdogAndWait = core.watchdogArmed > 0 && core.waitForJobCalls > 0;
        ctx.checks.instrumentationDetectsPolling = countPolls(v) > 0;
        ctx.notes.push(`violations: ${v.map((x) => `${x.boundary}:${x.detail}`).join("; ")}`);
        relTimings(ctx);
      },
      { eventsOn: false, withThread: false, evidence: { mcp: ["run_task"], gateway: ["chat.send"] } },
    );
  } catch (err) {
    fatal = (err as Error).message;
    trace("pilot", "fatal", { error: fatal, codexStderr: codex?.stderrTail.slice(-5) ?? [] });
  } finally {
    for (const child of liveChildren) child.kill("SIGKILL");
    for (const fn of cleanup) await Promise.resolve(fn()).catch(() => {});
    await codex?.close().catch(() => {});
    authChanged = iso.authChanged();
    iso.close();
    rmSync(pilotHome, { recursive: true, force: true });
  }

  const summary = sanitize({
    startedAt: stamp,
    model,
    reasoningEffort: "low",
    provider: process.env.PILOT_LOCAL_BASE_URL ? "local-base-url" : "account-login (temp copy)",
    scenarios: results,
    allPassed: !fatal && results.length > 0 && results.every((r) => r.pass === true),
    ...(fatal ? { fatal } : {}),
    isolation: {
      copiedAuthChanged: authChanged,
      tempCodexHomeRemoved: !existsSync(iso.home),
      tempCodexWorkdirRemoved: !existsSync(iso.workdir),
      tempPilotHomeRemoved: !existsSync(pilotHome),
    },
  }) as Record<string, unknown>;
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

  // Prove the sanitizer acted: no secret or local path survives in either file.
  const written = readFileSync(tracePath, "utf8") + readFileSync(summaryPath, "utf8");
  const leaks = [
    ["token", written.includes(token)],
    ["bearer header", /Bearer\s+(?!\[redacted\])\S/.test(written)],
    ["operator home", written.includes(realHome)],
    ["user path", /\/Users\//.test(written)],
    ["volume path", /\/Volumes\//.test(written)],
  ].filter(([, hit]) => hit);
  summary.sanitization = { clean: leaks.length === 0, leaks: leaks.map(([l]) => l) };
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

  const rows = results.map((r) => ({
    scenario: r.scenario,
    expected: r.expectedWakes,
    wakes: r.wakes,
    polls: r.polls,
    states: (r.dispatchStates as string[]).join(",") || "-",
    output:
      (r.outputs as unknown[]).length === 0
        ? "-"
        : r.outputsMatchNonce
          ? "nonce ok"
          : (r.outputs as unknown[]).join("|"),
    pass: r.pass,
  }));
  console.table(rows);
  console.log(`trace:   ${tracePath}`);
  console.log(`summary: ${summaryPath}`);
  console.log(
    `isolation: authChanged=${authChanged} tempHomeRemoved=${!existsSync(iso.home)} sanitization=${
      leaks.length === 0 ? "clean" : leaks.map(([l]) => l).join(",")
    }`,
  );
  if (fatal) console.error(`fatal: ${String(sanitize(fatal))}`);
  return summary.allPassed === true && leaks.length === 0 ? 0 : 1;
}

function countBy(items: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[item] = (out[item] ?? 0) + 1;
  return out;
}

if (IS_RECEIVER) {
  await runReceiverChild();
} else {
  // Exit explicitly: a lingering keep-alive socket must not hold the pilot open.
  process.exit(await runPilot());
}
