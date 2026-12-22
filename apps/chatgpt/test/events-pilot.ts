/**
 * The task-events pilot, end to end, with a REAL agent.
 *
 *   pnpm --filter chatgpt exec tsx test/events-pilot.ts          # fixture gateway
 *   pnpm --filter chatgpt exec tsx test/events-pilot.ts --live   # real OpenClaw gateway
 *
 * One parent process orchestrates; everything under test runs as itself:
 *   - the producer: the real createApp HTTP surface (GatewayPool,
 *     SessionManager, OpenClawGateway, the task-events hub and its durable
 *     replay store) in its OWN subprocess with a minimal environment, so it
 *     can be terminated and started again on the same replay store;
 *   - an MCP capture proxy in front of it that records every JSON-RPC method
 *     and survives producer restarts (boundary 1);
 *   - the gateway: in fixture mode the in-process OpenClaw protocol fixture,
 *     in live mode a REAL authorized OpenClaw gateway behind a transparent
 *     WebSocket proxy (openclaw-live.ts); either records every gateway RPC
 *     (boundary 2); core's own path counters, read off the producer, are
 *     boundary 3;
 *   - a real `codex app-server` in a throwaway CODEX_HOME as the idle agent,
 *     with persisted (non-ephemeral) threads; every turn/start and history
 *     read attempted on its wire is counted (boundary 4).
 *
 * Receivers are forked children so a crash is a real SIGKILL and a restart
 * is a new process reading the same SQLite file. They reach the agent only
 * through this process (IPC), the way a host owns its agent.
 *
 * Output (outside the repository): a sanitized, correlated trace.jsonl and a
 * summary.json under PILOT_OUT_DIR (default /tmp/clawconnect-events-{pilot,live}-<ts>).
 * Every process appends to trace.jsonl synchronously, so line order IS the
 * cross-process order of events; the strict-order checks read it that way.
 *
 * Environment:
 *   PILOT_MODEL            codex model (default gpt-6-luna), reasoning effort low
 *   PILOT_LOCAL_BASE_URL   an OpenAI-compatible endpoint instead of the account login
 *   PILOT_SCENARIOS        comma-separated subset of scenario names
 *   CODEX_HOME_SOURCE      where auth.json is copied FROM (default ~/.codex; read only)
 *   PILOT_MODE=live        same as --live; then see openclaw-live.ts for the
 *                          PILOT_GATEWAY_* inputs, all required, none printed
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostMirror, routeHostMessage } from "./receiver-host-mirror.ts";

const SELF = fileURLToPath(import.meta.url);
const IS_RECEIVER = process.argv.includes("--receiver");
const IS_PRODUCER = process.argv.includes("--producer");
const LIVE = process.argv.includes("--live") || process.env.PILOT_MODE === "live";

// ── Sanitization ─────────────────────────────────────────────────────────────

/**
 * Strings that must never reach the trace, plus any absolute local path.
 * `secrets` is read on every call, so a value added after creation (a
 * prompt, a temp directory) is redacted from then on.
 */
function makeSanitizer(secrets: string[]) {
  let seen = -1;
  let live: string[] = [];
  const PATH_RE = /(?:\/(?:Users|Volumes|private|home|var\/folders|tmp)\/[^\s"',)]*)/g;
  const scrub = (text: string) => {
    if (secrets.length !== seen) {
      seen = secrets.length;
      live = [...new Set(secrets.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
    }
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

function appendTrace(
  tracePath: string,
  sanitize: (v: unknown) => unknown,
  line: Record<string, unknown>,
) {
  // Synchronous: a line written here survives a SIGKILL that may follow, and
  // file order is the cross-process order.
  appendFileSync(tracePath, `${JSON.stringify(sanitize(line))}\n`);
}

// ── Receiver child ───────────────────────────────────────────────────────────

interface ReceiverInit {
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
  /**
   * Redaction inputs the receiver may hold: its own ephemeral MCP token and
   * nothing else. Values local to the child (its HOME, temp dir, host and
   * user names) it reads itself; gateway credentials, URLs, device identity,
   * and upstream prompts never cross this IPC boundary (see assertReceiverInit).
   */
  receiverSecrets: string[];
  idle: Record<string, boolean>;
  done: Array<{ threadId: string; turnId: string; output: string; status: string }>;
}

/**
 * The pilot's continuation text: deterministic in the claim's id and the
 * continuation key, so a restarted receiver can find it in host history, and
 * asking for a reply that names the key, so the turn's output proves which
 * continuation woke it.
 */
const continuationPrompt = (input: { key: string; clientMessageId: string }) =>
  `[dispatch ${input.clientMessageId}] Reply with exactly CONTINUED-${input.key} and nothing else.`;

async function runReceiverChild(): Promise<void> {
  const { ContinuationStore, Receiver } = await import("@clawconnect/task-events-receiver");
  type CrashPoint = import("@clawconnect/task-events-receiver").CrashPoint;
  type HostHistory = import("@clawconnect/task-events-receiver").HostHistory;
  const send = (m: Record<string, unknown>) => process.send?.(m);
  let seq = 0;
  const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  const handoffs = new Map<string, () => void>();
  const handedOff = new Set<string>();
  const request = <T>(m: Record<string, unknown>) => {
    const id = ++seq;
    send({ ...m, id });
    return new Promise<T>((resolve, reject) =>
      pending.set(id, { resolve: resolve as (v: never) => void, reject }),
    );
  };
  let historyRequests = 0;
  const mirror = new HostMirror();
  const host = {
    pass: "",
    isIdle(threadId: string) {
      return mirror.isIdle(threadId);
    },
    startTurn(threadId: string, text: string, clientMessageId: string) {
      // The host flips the thread busy the moment it accepts a turn; mirror that now.
      mirror.setIdle(threadId, false);
      return request<{ turnId: string }>({ type: "start_turn", threadId, text, clientMessageId });
    },
    handedOff(clientMessageId: string) {
      if (handedOff.has(clientMessageId)) return Promise.resolve();
      return new Promise<void>((resolve) => handoffs.set(clientMessageId, resolve));
    },
    readHistory(threadId: string) {
      historyRequests += 1;
      return request<HostHistory>({
        type: "read_history",
        threadId,
        pass: this.pass,
        request: historyRequests,
      });
    },
    completedTurns() {
      return [...mirror.done];
    },
  };
  let receiver: InstanceType<typeof Receiver> | undefined;
  let store: InstanceType<typeof ContinuationStore> | undefined;
  const report = (err: unknown) => send({ type: "error", error: String(err) });

  /** Builds and starts the receiver; the host snapshot in `c` is already applied. */
  const startReceiver = async (c: ReceiverInit) => {
    let user = "";
    try {
      user = userInfo().username;
    } catch {}
    const sanitize = makeSanitizer(
      [...c.receiverSecrets, homedir(), tmpdir(), hostname(), user, process.env.HOME ?? ""].filter(
        Boolean,
      ),
    );
    store = new ContinuationStore(c.dbPath);
    host.pass = c.name;
    receiver = new Receiver({
      store,
      receiverId: c.receiverId,
      key: c.key,
      url: c.url,
      token: c.token,
      host,
      prompt: continuationPrompt,
      crashAt: c.crashAt as CrashPoint | undefined,
      crash: () => {
        process.kill(process.pid, "SIGKILL");
        throw new Error("unreachable after SIGKILL");
      },
      trace: (phase, data) => {
        appendTrace(c.tracePath, sanitize, {
          at: Date.now(),
          scenario: c.scenario,
          process: c.name,
          phase,
          ...data,
        });
        send({ type: "trace", phase, data: sanitize(data ?? {}) });
      },
    });
    await receiver.start();
    send({ type: "ready" });
  };

  process.on("message", (raw) => {
    const m = raw as Record<string, unknown> & { type: string };
    // Host state (init's snapshot, idle, turn ends) is applied right here,
    // synchronously and in IPC order; only the follow-up work is async.
    const hostWork = routeHostMessage(mirror, m, {
      init: () => startReceiver(m as unknown as ReceiverInit),
      idle: async () => {
        await receiver?.onIdle().catch(report);
      },
      completed: async (turn) => {
        await receiver?.onTurnCompleted(turn.turnId, turn.output, turn.status).catch(report);
      },
    });
    if (hostWork) {
      void hostWork.catch(report);
      return;
    }
    void (async () => {
      switch (m.type) {
        case "turn_handoff": {
          const id = String(m.clientMessageId);
          handedOff.add(id);
          handoffs.get(id)?.();
          break;
        }
        case "reply":
          if (m.error !== undefined)
            pending
              .get(Number(m.id))
              ?.reject(new Error(typeof m.error === "string" ? m.error : JSON.stringify(m.error)));
          else pending.get(Number(m.id))?.resolve(m.result as never);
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

// ── Producer child ───────────────────────────────────────────────────────────

interface ProducerInit {
  type: "init";
  scenario: string;
  generation: string;
  tracePath: string;
  secrets: string[];
  token: string;
  eventsOn: boolean;
  jobStoreDir: string;
  replayStoreDir: string;
  agent: { url: string; password: string; openclawAgentId: string };
}

/**
 * The isolated producer: createApp in a process whose environment holds
 * nothing but PATH and an isolated HOME. The gateway credential and the
 * personal MCP token arrive over IPC and live only in this process.
 */
async function runProducerChild(): Promise<void> {
  const send = (m: Record<string, unknown>) => process.send?.(m);
  let app: Awaited<ReturnType<typeof import("../src/app.ts").createApp>> | undefined;
  let server: Server | undefined;
  process.on("message", (raw) => {
    const m = raw as Record<string, unknown> & { type: string };
    void (async () => {
      if (m.type === "init") {
        const c = m as unknown as ProducerInit;
        const sanitize = makeSanitizer(c.secrets);
        const trace = (phase: string, data: Record<string, unknown> = {}) =>
          appendTrace(c.tracePath, sanitize, {
            at: Date.now(),
            scenario: c.scenario,
            process: "producer",
            generation: c.generation,
            phase,
            ...data,
          });
        process.env.MCP_USER_TOKENS = `pilot:${c.token}`;
        const { createApp } = await import("../src/app.ts");
        app = createApp(
          {
            default: "pilot-agent",
            source: "env",
            agents: [{ id: "pilot-agent", ...c.agent }],
            groups: {},
            groupLabels: {},
          },
          {
            jobStoreDir: c.jobStoreDir,
            widgetHtmlPath: join(c.jobStoreDir, "no-widget.html"),
            taskEvents: c.eventsOn
              ? {
                  replayStoreDir: c.replayStoreDir,
                  onEmit: ({ eventId, taskId }) => trace("event_emitted", { eventId, taskId }),
                }
              : false,
          },
        );
        const hub = app.taskEvents;
        if (hub) {
          const publish = hub.publish.bind(hub);
          // publish() is what core's live-only observer calls once the job is
          // completed, so entering it is the producer's task_completed.
          hub.publish = async (...args) => {
            const taskId = args[2];
            trace("task_completed", { taskId });
            try {
              await publish(...args);
              send({ type: "published", taskId });
            } catch (err) {
              trace("publish_failed", {
                taskId,
                error: err instanceof Error ? err.name : "unknown",
              });
              send({ type: "publish_failed", taskId });
              throw err;
            }
          };
        }
        server = createServer(app.requestListener);
        await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
        trace("producer_listening", { degradedStores: app.pool.storeHealth().length });
        send({ type: "listening", port: (server.address() as AddressInfo).port });
      } else if (m.type === "counters") {
        send({
          type: "counters",
          id: m.id,
          core: app?.pool.forAgent("pilot-agent").sessions.pathCounts(),
          events: app?.taskEvents?.counters ?? null,
          degradedStores: app?.pool.storeHealth().length ?? 0,
        });
      } else if (m.type === "stop") {
        server?.closeAllConnections();
        await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
        app?.pool.closeAll();
        process.exit(0);
      }
    })().catch((err) =>
      send({ type: "error", error: err instanceof Error ? err.name : "unknown" }),
    );
  });
  send({ type: "hello" });
}

// ── Parent: the pilot ────────────────────────────────────────────────────────

type Signal =
  | { kind: "trace"; child: string; phase: string; data: Record<string, unknown>; at: number }
  | { kind: "exit"; child: string; signal: string | null; code: number | null; at: number }
  | { kind: "turn_completed"; threadId: string; turnId: string; at: number }
  | {
      kind: "producer";
      generation: string;
      type: string;
      data: Record<string, unknown>;
      at: number;
    };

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
  wait(pred: (s: Signal) => boolean, label: string, ms = 180_000): Promise<Signal> {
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

/** What a restart at each crash point must end in, and whether the restart is redelivered the event. */
const RESTART_EXPECT: Record<
  string,
  { state: string; turns: number; replay: boolean; reconciles: boolean }
> = {
  before_inbox_commit: { state: "completed", turns: 1, replay: true, reconciles: false },
  after_inbox_commit: { state: "completed", turns: 1, replay: false, reconciles: false },
  after_claim: { state: "uncertain", turns: 0, replay: false, reconciles: true },
  turn_start_in_flight: { state: "completed", turns: 1, replay: false, reconciles: true },
  after_turn_start: { state: "completed", turns: 1, replay: false, reconciles: true },
  after_accept: { state: "completed", turns: 1, replay: false, reconciles: true },
  after_complete: { state: "completed", turns: 1, replay: true, reconciles: false },
};

async function runPilot(): Promise<number> {
  // Read the operator's real locations BEFORE HOME moves; they are only ever read.
  const realHome = homedir();
  process.env.CODEX_HOME_SOURCE ??= join(realHome, ".codex");
  const live = LIVE ? (await import("./openclaw-live.ts")).requireLiveConfig() : undefined;
  const pilotHome = mkdtempSync(join(tmpdir(), "events-pilot-home-"));
  process.env.HOME = pilotHome;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir =
    process.env.PILOT_OUT_DIR ??
    join("/tmp", `clawconnect-events-${LIVE ? "live" : "pilot"}-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  const tracePath = join(outDir, "trace.jsonl");
  const summaryPath = join(outDir, "summary.json");
  writeFileSync(tracePath, "");

  const token = `pilot-${randomBytes(18).toString("hex")}`;
  let username = "";
  try {
    username = userInfo().username;
  } catch {}
  /**
   * Every redaction input, for the parent and the producer only (the producer
   * holds the gateway credential regardless). Receivers get `[token]`.
   */
  const secrets = [
    token,
    realHome,
    pilotHome,
    process.env.CODEX_HOME_SOURCE,
    tmpdir(),
    hostname(),
    username,
  ].filter((s): s is string => Boolean(s));
  /** Values that must never reach a receiver child, checked on every receiver init before it is sent. */
  const parentOnly: Array<[string, string]> = [];
  /** Values whose appearance anywhere in the output is a leak, whatever their length. */
  const leakProbes: Array<[string, string]> = [
    ["token", token],
    ["operator home", realHome],
  ];
  if (hostname().length >= 4) leakProbes.push(["hostname", hostname()]);
  if (live) {
    secrets.push(live.credential, live.url, live.deviceFile);
    leakProbes.push(
      ["gateway credential", live.credential],
      ["gateway url", live.url],
      ["device file path", live.deviceFile],
    );
    parentOnly.push(
      ["gateway credential", live.credential],
      ["gateway url", live.url],
      ["device file path", live.deviceFile],
    );
    const device = JSON.parse(readFileSync(live.deviceFile, "utf8")) as { deviceId?: string };
    if (device.deviceId) {
      secrets.push(device.deviceId);
      leakProbes.push(["device id", device.deviceId]);
      parentOnly.push(["device id", device.deviceId]);
    }
  }
  const sanitize = makeSanitizer(secrets);
  const trace = (scenario: string, phase: string, data: Record<string, unknown> = {}) =>
    appendTrace(tracePath, sanitize, {
      at: Date.now(),
      scenario,
      process: "parent",
      phase,
      ...data,
    });
  /** Every upstream task prompt submitted so far (parent-only). */
  const upstreamPrompts: string[] = [];
  /** Receiver init payloads checked, and any parent-only value found in one (which is then never sent). */
  const receiverIpc = { checked: 0, leaks: [] as string[] };
  const assertReceiverInit = (
    scenario: string,
    init: ReceiverInit,
    upstream: { url: string; password: string },
  ) => {
    const bytes = JSON.stringify(init);
    const probes: Array<[string, string]> = [
      ...parentOnly,
      ["gateway url", upstream.url],
      ["gateway credential", upstream.password],
      ...upstreamPrompts.map((p): [string, string] => ["upstream prompt", p]),
    ];
    // A value too short to be distinctive (the fixture's "pw") could match by chance in random path bytes.
    const found = [
      ...new Set(
        probes.filter(([, v]) => v.length >= 4 && bytes.includes(v)).map(([label]) => label),
      ),
    ];
    receiverIpc.checked += 1;
    if (found.length === 0) return;
    receiverIpc.leaks.push(...found.map((l) => `${scenario}: ${l}`));
    throw new Error(`receiver init payload would carry ${found.join(", ")}; not sent`);
  };

  const { startOpenClawFixture } = await import("./openclaw-fixture.ts");
  const liveMod = live ? await import("./openclaw-live.ts") : undefined;
  const {
    ContinuationStore,
    CodexAppServer,
    CodexHost,
    createIsolatedCodexHome,
    EVENT_BINDING_HEADER,
  } = await import("@clawconnect/task-events-receiver");
  const {
    startMcpCaptureProxy,
    findViolations,
    countPolls,
    classifyHistoryReads,
    classifyHostWire,
  } = await import("./zero-poll.ts");
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const { EventsClientExtension } = await import("@modelcontextprotocol/client/ext/events");

  const model = process.env.PILOT_MODEL ?? "gpt-6-luna";
  const only = process.env.PILOT_SCENARIOS?.split(",").map((s) => s.trim());
  const signals = new Signals();
  const results: Array<Record<string, unknown>> = [];
  const liveChildren = new Set<ChildProcess>();

  // The producer's isolated HOME. Live: the existing authorized device
  // identity, staged read-only so it can be neither regenerated nor rewritten.
  const producerHome = mkdtempSync(join(pilotHome, "producer-home-"));
  const staged = live ? liveMod!.stageDeviceIdentity(live.deviceFile, producerHome) : undefined;

  const iso = createIsolatedCodexHome({
    model,
    reasoningEffort: "low",
    authSource: process.env.CODEX_HOME_SOURCE,
    ...(process.env.PILOT_LOCAL_BASE_URL ? { baseUrl: process.env.PILOT_LOCAL_BASE_URL } : {}),
  });
  secrets.push(iso.home, iso.workdir);
  let authChanged: boolean | null = null;
  let codex: InstanceType<typeof CodexAppServer> | undefined;
  let fatal: string | undefined;
  let qualified = !LIVE;

  try {
    codex = CodexAppServer.spawn(iso);
    await codex.initialize({ clientName: "events-pilot" });
    const cx = codex;

    // ── The agent host: owns codex threads, counts every turn/start ─────────
    type TurnSource = "receiver" | "warmup" | "initial";
    type TurnMeta = { scenario: string; source: TurnSource };
    /** The marker each scenario's continuation must produce. */
    const expectedOutput = new Map<string, string>();
    /** Receiver children attached to each thread, told of its turn ends and idleness. */
    const attached = new Map<string, Set<ChildProcess>>();
    const codexHost = new CodexHost<TurnMeta>(cx, {
      // Attempted and accepted are separate facts: a turn/start that never
      // answers is still counted on the wire (codex.wire) and traced here.
      onTurnAttempted: (threadId, meta) =>
        trace(meta.scenario, "turn_start_attempted", { threadId, source: meta.source }),
      onTurnStarted: (turn) =>
        trace(turn.meta.scenario, "turn_started", {
          threadId: turn.threadId,
          turnId: turn.turnId,
          source: turn.meta.source,
        }),
      onTurnStartFailed: (threadId, meta, err) =>
        trace(meta.scenario, "turn_start_failed", {
          threadId,
          source: meta.source,
          error: err.name,
        }),
      onTurnCompleted: (turn, { threadId, turnId, output, status }) => {
        if (turn) {
          const expected =
            turn.meta.source === "receiver" ? expectedOutput.get(turn.meta.scenario) : undefined;
          trace(turn.meta.scenario, "assistant_output", {
            threadId,
            turnId,
            source: turn.meta.source,
            observed: output,
            ...(expected ? { expected, matches: output === expected } : {}),
          });
          trace(turn.meta.scenario, "turn_completed", {
            threadId,
            turnId,
            source: turn.meta.source,
            status,
          });
        }
        signals.emit({ kind: "turn_completed", threadId, turnId, at: Date.now() });
        for (const child of attached.get(threadId) ?? []) {
          if (!child.connected) continue;
          child.send({ type: "turn_completed", threadId, turnId, output, status });
          // A stale completion for an earlier turn leaves a running turn's thread busy.
          child.send({ type: "idle", threadId, idle: codexHost.isIdle(threadId) });
        }
      },
    });
    const host = {
      busy: codexHost.busy,
      attached,
      /** Every turn this host started, flattened with the scenario and source it was started for. */
      get turns() {
        return codexHost.turns.map((t) => ({
          ...t,
          scenario: t.meta.scenario,
          source: t.meta.source,
        }));
      },
      done: (threadId: string) => codexHost.completedTurns(threadId),
      startTurn: (
        scenario: string,
        threadId: string,
        text: string,
        source: TurnSource,
        clientMessageId?: string,
      ) =>
        codexHost.start(threadId, text, {
          meta: { scenario, source },
          tag: `turn|${scenario}|${source}`,
          ...(clientMessageId ? { clientMessageId } : {}),
        }),
    };

    // Persisted threads: the host's own durable history is what a restarted
    // receiver reconciles against.
    const newThread = () => codexHost.newThread({ cwd: iso.workdir, ephemeral: false });

    // ── The gateway boundary: fixture or real gateway behind the proxy ─────
    async function startUpstream() {
      if (live) {
        const proxy = await liveMod!.startGatewayProxy(live.url, {
          holdFinals: true,
          onFinal: (run) =>
            trace(current, "gateway_final", {
              upstreamRun: run.runTag,
              held: run.heldAt !== undefined,
            }),
        });
        type Run = Awaited<ReturnType<typeof proxy.nextRun>>;
        return {
          url: proxy.url,
          password: live.credential,
          agentId: live.agentId,
          rpcs: proxy.rpcs,
          nextRun: () => {
            // Attach a no-op handler so if runTask() throws before runPromise is awaited,
            // closing the proxy in teardown cannot surface an unhandledRejection.
            const p = proxy.nextRun();
            p.catch(() => {});
            return p;
          },
          finalArrived: (run: Run) => proxy.finalArrived(run),
          release: (run: Run) => proxy.release(run),
          /** Live finals arrive when the agent is done; release() lets them straight through. */
          releaseNow: (run: Run) => proxy.release(run),
          planInstant: undefined as
            | undefined
            | ((kind: "final-before-ack" | "final-after-ack") => void),
          evidence: () => ({
            generations: proxy.generations.length,
            generationMethods: proxy.generations.map((g) => g.methods),
            runs: proxy.runs.map(({ runTag, sessionTag, generation, acked, ackOk, final }) => ({
              runTag,
              sessionTag,
              generation,
              acked,
              ackOk,
              final,
            })),
            interventions: proxy.interventions,
            anomalies: proxy.anomalies,
          }),
          close: () => proxy.close(),
        };
      }
      const fixture = await startOpenClawFixture({
        onFinal: (run) => trace(current, "gateway_final", { upstreamRun: run.runId }),
      });
      type Run = Awaited<ReturnType<typeof fixture.nextRun>>;
      return {
        url: fixture.url,
        password: "pw",
        agentId: "main",
        rpcs: fixture.rpcs,
        nextRun: () => fixture.nextRun(),
        /** The fixture holds every final until it is released: it is always ready. */
        finalArrived: async (_run: Run) => {},
        release: async (run: Run) => fixture.releaseFinal(run, "pilot task finished"),
        releaseNow: async (run: Run) => fixture.releaseFinal(run, "pilot task finished"),
        planInstant: (kind: "final-before-ack" | "final-after-ack") =>
          fixture.planNextSend({ kind, text: "instant" }),
        evidence: () => ({ runs: fixture.runs.length }),
        close: () => fixture.close(),
      };
    }

    // ── The producer subprocess ─────────────────────────────────────────────
    interface ProducerCounters {
      core: import("@clawconnect/core").SessionPathCounts;
      events: { published: number; publishFailed: number } | null;
      degradedStores: number;
    }
    let counterSeq = 0;
    async function startProducer(
      scenario: string,
      o: {
        eventsOn: boolean;
        jobStoreDir: string;
        replayStoreDir: string;
        upstream: Awaited<ReturnType<typeof startUpstream>>;
      },
    ) {
      const generation = randomBytes(6).toString("hex");
      const child = fork(SELF, ["--producer"], {
        execArgv: process.execArgv,
        // Nothing inherited: no token files, gateway headers, runtime modules.
        env: { PATH: process.env.PATH ?? "", HOME: producerHome },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      liveChildren.add(child);
      child.on("error", (err) =>
        trace(scenario, "producer_ipc_error", { generation, error: err.name }),
      );
      const stderr: string[] = [];
      child.stderr?.on("data", (b: Buffer) => {
        stderr.push(b.toString());
        if (stderr.length > 50) stderr.shift();
      });
      child.on("exit", (code, sig) => {
        liveChildren.delete(child);
        trace(scenario, "producer_exit", { generation, code, signal: sig });
        signals.emit({
          kind: "producer",
          generation,
          type: "exit",
          data: { code, signal: sig },
          at: Date.now(),
        });
      });
      child.on("message", (raw) => {
        const m = raw as Record<string, unknown> & { type: string };
        signals.emit({ kind: "producer", generation, type: m.type, data: m, at: Date.now() });
      });
      const wait = (
        type: string,
        pred: (d: Record<string, unknown>) => boolean = () => true,
        ms?: number,
      ) =>
        signals.wait(
          (s) =>
            s.kind === "producer" && s.generation === generation && s.type === type && pred(s.data),
          `producer ${generation} ${type}`,
          ms,
        ) as Promise<Extract<Signal, { kind: "producer" }>>;
      await wait("hello", undefined, 30_000);
      let final: ProducerCounters | undefined;
      const init: ProducerInit = {
        type: "init",
        scenario,
        generation,
        tracePath,
        secrets,
        token,
        eventsOn: o.eventsOn,
        jobStoreDir: o.jobStoreDir,
        replayStoreDir: o.replayStoreDir,
        agent: {
          url: o.upstream.url,
          password: o.upstream.password,
          openclawAgentId: o.upstream.agentId,
        },
      };
      child.send(init);
      const listening = await wait("listening", undefined, 60_000);
      trace(scenario, "producer_started", { generation });
      return {
        generation,
        port: Number(listening.data.port),
        stderr,
        async counters(): Promise<ProducerCounters> {
          // A stopped generation answers with what it reported just before it stopped.
          if (!child.connected) {
            if (final) return final;
            throw new Error(`producer ${generation} exited without reporting counters`);
          }
          const id = ++counterSeq;
          child.send({ type: "counters", id });
          const reply = await wait("counters", (d) => d.id === id, 30_000);
          return reply.data as unknown as ProducerCounters;
        },
        published: (taskId: string, ms?: number) =>
          wait("published", (d) => d.taskId === taskId, ms),
        /** A crash, not a shutdown: nothing gets the chance to flush. Counters are read just before. */
        async kill() {
          if (!child.connected) return;
          final = await this.counters();
          const exited = wait("exit", undefined, 15_000);
          child.kill("SIGKILL");
          await exited;
        },
        async stop() {
          if (!child.connected) return;
          final = await this.counters();
          const exited = wait("exit", undefined, 15_000);
          child.send({ type: "stop" });
          await exited.catch(() => child.kill("SIGKILL"));
        },
      };
    }
    type Producer = Awaited<ReturnType<typeof startProducer>>;

    // ── One fresh stack per scenario, so each boundary count is its own ─────
    async function startStack(scenario: string, eventsOn: boolean) {
      const upstream = await startUpstream();
      const jobStoreDir = mkdtempSync(join(pilotHome, "jobs-"));
      const replayStoreDir = mkdtempSync(join(pilotHome, "replay-"));
      const producers: Producer[] = [];
      producers.push(
        await startProducer(scenario, { eventsOn, jobStoreDir, replayStoreDir, upstream }),
      );
      const proxy = await startMcpCaptureProxy(producers[0]!.port);
      const url = `http://127.0.0.1:${proxy.port}/mcp?agent=pilot-agent`;
      const clients: Array<InstanceType<typeof Client>> = [];
      const close = async () => {
        for (const c of clients) await c.close().catch(() => {});
        await proxy.close();
        for (const p of producers) await p.stop();
        await upstream.close();
      };
      // A submitter on an events stack declares the Events extension and
      // carries the workflow's binding: with the single-agent scope and a
      // confirmed stream on that binding, that is what makes run_task live-only.
      const submitter = async (binding?: string) => {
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
            requestInit: {
              headers: {
                Authorization: `Bearer ${token}`,
                ...(binding ? { [EVENT_BINDING_HEADER]: binding } : {}),
              },
            },
          }),
        );
        clients.push(client);
        return client;
      };
      /** A bare push listener for a binding, for a scenario with no receiver to vouch for its stream. */
      const listen = async (binding: string) => {
        const events = new EventsClientExtension();
        const client = new Client(
          { name: "pilot-listener", version: "0.0.0" },
          {
            capabilities: {},
            versionNegotiation: { mode: { pin: "2026-07-28" } },
            extensions: [events],
          },
        );
        const transport = new StreamableHTTPClientTransport(new URL(url), {
          requestInit: {
            headers: { Authorization: `Bearer ${token}`, [EVENT_BINDING_HEADER]: binding },
          },
        });
        let markActive!: () => void;
        const active = new Promise<void>((resolve) => {
          markActive = resolve;
        });
        await client.connect(transport);
        const upstreamOnMessage = transport.onmessage;
        transport.onmessage = (message) => {
          if (
            message &&
            typeof message === "object" &&
            "method" in message &&
            message.method === "notifications/events/active"
          ) {
            markActive();
          }
          upstreamOnMessage?.(message);
        };
        clients.push(client);
        await events.subscribe({
          name: "task.completed",
          arguments: { agent: "pilot-agent" },
          delivery: "push",
          cursor: null,
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            active,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("pilot listener did not receive notifications/events/active")),
                15_000,
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      return {
        upstream,
        producers,
        get producer() {
          return producers.at(-1)!;
        },
        /** SIGKILLs the current producer and starts a fresh one on the same stores, behind the same proxy. */
        async restartProducer() {
          await producers.at(-1)!.kill();
          const next = await startProducer(scenario, {
            eventsOn,
            jobStoreDir,
            replayStoreDir,
            upstream,
          });
          producers.push(next);
          proxy.setTarget(next.port);
          return next;
        },
        proxy,
        url,
        close,
        submitter,
        listen,
      };
    }
    type Stack = Awaited<ReturnType<typeof startStack>>;

    /** The harmless upstream task: one unique short echo, no tools, nothing sent anywhere. */
    const taskText = () =>
      LIVE
        ? `Reply with exactly PILOT-ECHO-${randomBytes(4).toString("hex")} and nothing else. Do not call any tools and do not send any messages.`
        : "pilot task";
    /**
     * Submits the scenario's task. With a continuation, the submission is
     * marked durably before the request leaves and carries that
     * continuation's binding, exactly as a receiver's own submitTask() does.
     */
    const runTask = async (stack: Stack, ctx?: Ctx) => {
      const binding = ctx ? ctx.store.subscription(ctx.key)!.binding : undefined;
      const client = await stack.submitter(binding);
      const task = taskText();
      secrets.push(task);
      upstreamPrompts.push(task);
      if (ctx) ctx.store.beginSubmission(ctx.key, "pilot-submitter");
      const res = await client.callTool({
        name: "run_task",
        arguments: { task, agent: "pilot-agent" },
      });
      const taskId = (res.structuredContent as { taskId?: string } | undefined)?.taskId;
      if (!taskId) throw new Error("run_task returned no taskId");
      trace(current, "task_submitted", { taskId });
      return taskId;
    };

    // ── Receiver children ──────────────────────────────────────────────────
    let ackSeq = 0;
    const historyRequests: Array<{ scenario: string; pass: string; request: number }> = [];
    async function startChild(
      scenario: string,
      name: string,
      o: {
        stack: Stack;
        dbPath: string;
        threadId: string;
        key: string;
        receiverId: string;
        crashAt?: string;
      },
    ) {
      const key = `${scenario}/${name}`;
      const child = fork(SELF, ["--receiver"], {
        execArgv: process.execArgv,
        env: { PATH: process.env.PATH ?? "", HOME: pilotHome },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      liveChildren.add(child);
      child.on("error", (err) =>
        trace(scenario, "child_ipc_error", { child: name, error: err.name }),
      );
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
      const reply = (id: unknown, result: unknown, error?: string) =>
        child.connected &&
        child.send({ type: "reply", id, ...(error !== undefined ? { error } : { result }) });
      child.on("message", (raw) => {
        const m = raw as Record<string, unknown> & { type: string };
        if (m.type === "trace") {
          signals.emit({
            kind: "trace",
            child: key,
            phase: String(m.phase),
            data: m.data as Record<string, unknown>,
            at: Date.now(),
          });
        } else if (m.type === "ready" || m.type === "hello") {
          signals.emit({
            kind: "trace",
            child: key,
            phase: `__${m.type}`,
            data: {},
            at: Date.now(),
          });
        } else if (m.type === "ack") {
          signals.emit({
            kind: "trace",
            child: key,
            phase: `__ack${String(m.id)}`,
            data: {},
            at: Date.now(),
          });
        } else if (m.type === "error") {
          trace(scenario, "child_error", { child: name, error: String(m.error) });
        } else if (m.type === "start_turn") {
          // Acknowledge receipt at once: from here the RPC is the host's,
          // whatever happens to the receiver that asked for it.
          if (child.connected)
            child.send({ type: "turn_handoff", clientMessageId: m.clientMessageId });
          host
            .startTurn(
              scenario,
              String(m.threadId),
              String(m.text),
              "receiver",
              String(m.clientMessageId),
            )
            .then((turnId) => reply(m.id, { turnId }))
            .catch((err: Error) => reply(m.id, undefined, err.name));
        } else if (m.type === "read_history") {
          const pass = String(m.pass);
          const request = Number(m.request);
          historyRequests.push({ scenario, pass, request });
          trace(scenario, "history_read", { child: name, pass, request });
          cx.readHistory(String(m.threadId), `history|${scenario}|${pass}|${request}`)
            .then((history) => reply(m.id, history))
            .catch((err: Error) => reply(m.id, undefined, err.name));
        }
      });
      await signals.wait(
        (s) => s.kind === "trace" && s.child === key && s.phase === "__hello",
        `${key} hello`,
        30_000,
      );
      const init: ReceiverInit = {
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
        receiverSecrets: [token],
        idle: { [o.threadId]: !host.busy.get(o.threadId) },
        done: host.done(o.threadId),
      };
      assertReceiverInit(scenario, init, o.stack.upstream);
      child.send(init);
      await signals.wait(
        (s) => s.kind === "trace" && s.child === key && s.phase === "__ready",
        `${key} ready`,
        300_000,
      );
      const command = async (type: string) => {
        const id = ++ackSeq;
        child.send({ type, id });
        await signals.wait(
          (s) => s.kind === "trace" && s.child === key && s.phase === `__ack${id}`,
          `${key} ${type}`,
          30_000,
        );
      };
      const stop = async () => {
        if (!child.connected) return;
        const exited = signals.wait(
          (s) => s.kind === "exit" && s.child === key,
          `${key} exit`,
          10_000,
        );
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
      signals.history.filter(
        (s) => s.kind === "trace" && s.child === scoped(child) && s.phase === phase,
      );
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
      children: Child[];
      checks: Record<string, boolean>;
      notes: string[];
      timings: Record<string, number>;
      taskId?: string;
      /** The real turn that made the agent active before it went idle. */
      initialTurnId?: string;
    }

    const sumCounts = (counts: Array<Record<string, number> | undefined>) => {
      if (counts.some((c) => !c)) return undefined;
      const out: Record<string, number> = {};
      for (const c of counts) for (const [k, v] of Object.entries(c!)) out[k] = (out[k] ?? 0) + v;
      return out as unknown as import("@clawconnect/core").SessionPathCounts;
    };

    async function scenario(
      name: string,
      expectedWakes: number,
      body: (ctx: Ctx) => Promise<void>,
      opts: {
        eventsOn?: boolean;
        withThread?: boolean;
        evidence?: { mcp: string[]; gateway: string[] };
        fixtureOnly?: boolean;
        /** One-shot get_task reconciliation reads the scenario may make (see zero-poll.ts). */
        reconcileReads?: number;
      } = {},
    ) {
      if (only && !only.includes(name) && !(LIVE && name === "live_qualification")) return;
      if (opts.fixtureOnly && LIVE) {
        results.push({
          scenario: name,
          skipped: "fixture-only: a real gateway cannot be made to answer out of order",
          pass: true,
        });
        return;
      }
      if (!qualified && name !== "live_qualification") {
        results.push({
          scenario: name,
          skipped: "live protocol qualification did not pass",
          pass: false,
        });
        return;
      }
      current = name;
      const started = Date.now();
      // Everything the host wire records from here to the judgment belongs to this scenario's window.
      const wireStart = cx.wire.length;
      trace(name, "scenario_start", { expectedWakes, mode: LIVE ? "live" : "fixture" });
      const stack = await startStack(name, opts.eventsOn !== false);
      const dbDir = mkdtempSync(join(pilotHome, "receiver-"));
      const dbPath = join(dbDir, "receiver.sqlite");
      const store = new ContinuationStore(dbPath);
      const threadId = opts.withThread === false ? "none" : await newThread();
      const key = `sub-${randomUUID().slice(0, 8)}`;
      store.registerContinuation({ key, agent: "pilot-agent", threadId });
      expectedOutput.set(name, `CONTINUED-${key}`);
      const ctx: Ctx = {
        name,
        stack,
        store,
        dbPath,
        threadId,
        key,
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
      const receiverTurns = host.turns.filter(
        (t) => t.scenario === name && t.source === "receiver",
      );
      // The complete interval, untagged requests included: attribution happens inside the judge.
      const wire = cx.wire.slice(wireStart);
      const hostWire = classifyHostWire(wire, name);
      const counters = await Promise.all(
        stack.producers.map((p) => p.counters().catch(() => undefined)),
      );
      const hostCapture = {
        turnStarts: receiverTurns.length,
        turnCompletions: receiverTurns.filter((t) => t.completedAt !== undefined).length,
        expectedWakes,
        turnStartAttempts: hostWire.turnStartAttempts,
        historyReads: hostWire.historyReads,
        unattributedTurnStarts: hostWire.unattributedTurnStarts,
        receiverStarts: ctx.children.length,
      };
      const captures = {
        mcp: stack.proxy.calls,
        gateway: stack.upstream.rpcs,
        core: sumCounts(
          counters.map((c) => c?.core as unknown as Record<string, number> | undefined),
        ),
        host: hostCapture,
        ...(opts.evidence ? { evidence: opts.evidence } : {}),
        reconcileReads: opts.reconcileReads ?? 0,
        ...(opts.reconcileReads ? { reconcileTaskIds: ctx.taskId ? [ctx.taskId] : [] } : {}),
      };
      const violations = findViolations(captures);
      const dispatches = store.dispatches();
      const result = {
        scenario: name,
        mode: LIVE ? "live" : "fixture",
        expectedWakes,
        wakes: receiverTurns.length,
        turnStartAttempts: hostCapture.turnStartAttempts,
        polls: countPolls(violations),
        violations,
        dispatchStates: dispatches.map((d) => d.state),
        dispatchReasons: dispatches.map((d) => d.reason),
        outputs: receiverTurns.map((t) => t.output ?? null),
        outputsMatchKey: receiverTurns.every((t) => t.output === `CONTINUED-${ctx.key}`),
        reconciliations: store
          .reconciliations(key)
          .map((r) => `${r.outcome}${r.detail ? `:${r.detail}` : ""}`),
        inboxRows: store.inbox(key).length,
        gaps: store.subscription(key)?.gaps ?? 0,
        reconciliation: classifyHistoryReads(hostCapture),
        producerGenerations: stack.producers.map((p) => p.generation),
        boundaryEvidence: {
          mcpMethods: countBy(stack.proxy.calls.map((c) => c.tool ?? c.method)),
          gatewayMethods: countBy(stack.upstream.rpcs.map((r) => r.method)),
          coreCounters: captures.core,
          hostWire: countBy(
            wire.map((w) => `${w.method}${w.tag ? ` (${w.tag.split("|")[0]})` : ""}`),
          ),
          upstream: stack.upstream.evidence(),
        },
        published: counters.reduce((n, c) => n + (c?.events?.published ?? 0), 0),
        publishFailed: counters.reduce((n, c) => n + (c?.events?.publishFailed ?? 0), 0),
        checks: ctx.checks,
        timingsMs: ctx.timings,
        notes: ctx.notes,
        durationMs: Date.now() - started,
        ...(error ? { error } : {}),
      };
      result.checks.noScenarioError = !error;
      result.checks.receiverIpcIsolated = !receiverIpc.leaks.some((l) => l.startsWith(`${name}: `));
      result.checks.zeroPollViolations = violations.length === 0;
      if (opts.eventsOn !== false && opts.withThread !== false) {
        // Hard gates on the continuation itself, not just on the dispatch row.
        result.checks.turnCountExact = receiverTurns.length === expectedWakes;
        result.checks.turnStartAttemptsExact = hostCapture.turnStartAttempts === expectedWakes;
        result.checks.outputsMatchKey = result.outputsMatchKey;
        result.checks.turnsCompletedSuccessfully = receiverTurns.every(
          (t) => t.status === "completed",
        );
        result.checks.continuationOnScenarioThread = receiverTurns.every(
          (t) => t.threadId === threadId,
        );
        const turnIds = new Set(receiverTurns.map((t) => t.turnId));
        result.checks.dispatchCorrelates = dispatches.every(
          (d) =>
            d.taskId === ctx.taskId &&
            d.threadId === threadId &&
            (d.turnId === null || turnIds.has(d.turnId)),
        );
        const received = scenarioTrace(name).filter((r) => r.phase === "event_received");
        result.checks.eventsNameTheTask =
          received.length > 0 && received.every((r) => r.taskId === ctx.taskId);
        if (ctx.initialTurnId) Object.assign(result.checks, strictOrder(ctx, receiverTurns));
      }
      if (LIVE) {
        const ev = stack.upstream.evidence() as {
          anomalies?: string[];
          runs?: Array<{
            ackOk: boolean | null;
            final: { hasText: boolean; runMatches: boolean; sessionMatches: boolean } | null;
          }>;
        };
        result.checks.liveProxyNoAnomalies = (ev.anomalies ?? []).length === 0;
        result.checks.liveRunsAckedWithAuthenticFinal = (ev.runs ?? []).every(
          (r) =>
            r.ackOk === true &&
            r.final?.hasText === true &&
            r.final.runMatches &&
            r.final.sessionMatches,
        );
      }
      if (name === "negative_control/ordinary_polling") {
        // The negative control is judged on its own checks: by design it is full of violations.
        delete result.checks.zeroPollViolations;
      }
      const pass = Object.values(result.checks).every(Boolean);
      results.push({ ...result, pass });
      trace(name, "scenario_end", { pass, wakes: result.wakes, polls: result.polls });
      store.close();
      await stack.close();
      rmSync(dbDir, { recursive: true, force: true });
      return pass;
    }

    const bindAndNotify = async (ctx: Ctx, taskId: string) => {
      ctx.store.bindTask(ctx.key, taskId);
      ctx.taskId = taskId;
      trace(ctx.name, "task_bound", { taskId, threadId: ctx.threadId });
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
      const turnId = await host.startTurn(
        ctx.name,
        ctx.threadId,
        "Reply with only the word READY.",
        "initial",
      );
      ctx.initialTurnId = turnId;
      return {
        idle: async () => {
          await signals.wait(
            (s) => s.kind === "turn_completed" && s.turnId === turnId,
            "initial turn",
          );
          const turn = host.turns.find((t) => t.turnId === turnId)!;
          ctx.checks.initialTurnCompleted = turn.status === "completed";
          ctx.checks.initialTurnOnScenarioThread = turn.threadId === ctx.threadId;
          trace(ctx.name, "agent_idle", { threadId: ctx.threadId, turnId });
        },
      };
    };

    type TraceRow = Record<string, unknown> & {
      index: number;
      scenario: string;
      phase: string;
      process: string;
    };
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
    function strictOrder(
      ctx: Ctx,
      receiverTurns: Array<{ turnId: string }>,
    ): Record<string, boolean> {
      const rows = scenarioTrace(ctx.name);
      const from = (
        proc: string,
        phase: string,
        pred: (r: Record<string, unknown>) => boolean = () => true,
      ) => rows.find((r) => r.process === proc && r.phase === phase && pred(r));
      const any = (phase: string, pred: (r: Record<string, unknown>) => boolean = () => true) =>
        rows.find((r) => r.phase === phase && pred(r));
      const cont = receiverTurns[0]?.turnId;
      const byTask = (r: Record<string, unknown>) => r.taskId === ctx.taskId;
      const steps: Array<[string, { index: number } | undefined]> = [
        [
          "initial turn_completed",
          from(
            "parent",
            "turn_completed",
            (r) => r.turnId === ctx.initialTurnId && r.status === "completed",
          ),
        ],
        [
          "agent_idle",
          from(
            "parent",
            "agent_idle",
            (r) => r.turnId === ctx.initialTurnId && r.threadId === ctx.threadId,
          ),
        ],
        ["gateway_final", from("parent", "gateway_final")],
        ["task_completed", from("producer", "task_completed", byTask)],
        ["event_emitted", from("producer", "event_emitted", byTask)],
        ...(ctx.store.dispatches(ctx.threadId)[0]?.source === "snapshot"
          ? []
          : ([
              ["event_received", any("event_received", byTask)],
              ["inbox_committed", any("inbox_committed", byTask)],
            ] as Array<[string, TraceRow | undefined]>)),
        [
          "dispatch_claimed",
          any("dispatch_claimed", (r) => byTask(r) && r.threadId === ctx.threadId),
        ],
        [
          "turn_started",
          from(
            "parent",
            "turn_started",
            (r) => r.turnId === cont && r.threadId === ctx.threadId && r.source === "receiver",
          ),
        ],
        [
          "assistant_output",
          from("parent", "assistant_output", (r) => r.turnId === cont && r.matches === true),
        ],
        [
          "turn_completed",
          from("parent", "turn_completed", (r) => r.turnId === cont && r.status === "completed"),
        ],
      ];
      const missing = steps.filter(([, row]) => row === undefined).map(([label]) => label);
      const ordered = steps.every(
        ([, row], i) =>
          i === 0 ||
          (row !== undefined &&
            steps[i - 1]![1] !== undefined &&
            row.index > steps[i - 1]![1]!.index),
      );
      if (missing.length) ctx.notes.push(`strict order: missing ${missing.join(", ")}`);
      else if (!ordered)
        ctx.notes.push(
          `strict order violated: ${steps.map(([l, r]) => `${l}@${r!.index}`).join(" < ")}`,
        );
      return {
        strictOrderComplete: missing.length === 0,
        strictOrder: missing.length === 0 && ordered,
        sameThreadInitialAndContinuation:
          from("parent", "turn_started", (r) => r.turnId === ctx.initialTurnId)?.threadId ===
            ctx.threadId &&
          from("parent", "turn_started", (r) => r.turnId === cont)?.threadId === ctx.threadId,
      };
    }

    const releaseFinal = async (ctx: Ctx, runPromise: ReturnType<Stack["upstream"]["nextRun"]>) => {
      const run = await runPromise;
      ctx.timings.releasedAt = Date.now();
      await ctx.stack.upstream.release(run as never);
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
    /** Every receiver turn of the scenario has finished on the host (nothing is left in flight). */
    const receiverTurnsSettled = async (ctx: Ctx) => {
      for (const t of host.turns.filter(
        (x) => x.scenario === ctx.name && x.source === "receiver",
      )) {
        if (t.completedAt === undefined) {
          await signals.wait(
            (s) => s.kind === "turn_completed" && s.turnId === t.turnId,
            "receiver turn settles",
          );
        }
      }
    };

    // 0. live protocol qualification ─────────────────────────────────────────
    // One harmless live-only task through the isolated producer and the
    // transparent proxy: connect + chat.send accepted, an authentic non-empty
    // final, a publication, and nothing else on the wire. The matrix runs only
    // if this passes.
    qualified =
      (await scenario(
        "live_qualification",
        0,
        async (ctx) => {
          await ctx.stack.listen(ctx.store.subscription(ctx.key)!.binding);
          const runPromise = ctx.stack.upstream.nextRun();
          const taskId = await runTask(ctx.stack, ctx);
          ctx.store.bindTask(ctx.key, taskId);
          ctx.taskId = taskId;
          await ctx.stack.upstream.releaseNow((await runPromise) as never);
          await ctx.stack.producer.published(taskId, 300_000);
          const methods = new Set(ctx.stack.upstream.rpcs.map((r) => r.method));
          ctx.checks.gatewaySawConnectAndChatSend =
            methods.has("connect") && methods.has("chat.send");
          ctx.checks.gatewaySawNothingElse = [...methods].every(
            (m) => m === "connect" || m === "chat.send",
          );
          ctx.checks.publishedOnce = (await ctx.stack.producer.counters()).events?.published === 1;
        },
        { withThread: false, evidence: { mcp: ["run_task"], gateway: ["chat.send"] } },
      )) ?? qualified;

    // 1. happy ───────────────────────────────────────────────────────────────
    await scenario("happy", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      // The agent is mid-turn when it delegates, then goes idle; only then does the task finish.
      const initial = await beginInitialTurn(ctx);
      const runPromise = ctx.stack.upstream.nextRun();
      const taskId = await runTask(ctx.stack, ctx);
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
      const runPromise = ctx.stack.upstream.nextRun();
      const taskId = await runTask(ctx.stack, ctx);
      await bindAndNotify(ctx, taskId);
      await initial.idle();
      await releaseFinal(ctx, runPromise);
      await Promise.all([waitTrace("r1", "event_received"), waitTrace("r2", "event_received")]);
      await signals.wait(
        (s) =>
          s.kind === "trace" &&
          s.phase === "dispatch_completed" &&
          (s.child === scoped("r1") || s.child === scoped("r2")),
        "either receiver completes",
      );
      await delay(1_500);
      const committed =
        tracesOf("r1", "inbox_committed").length + tracesOf("r2", "inbox_committed").length;
      const duplicate =
        tracesOf("r1", "inbox_duplicate").length + tracesOf("r2", "inbox_duplicate").length;
      ctx.checks.bothReceived =
        tracesOf("r1", "event_received").length === 1 &&
        tracesOf("r2", "event_received").length === 1;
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
    // The receiver submits while its stream is confirmed, then drops off
    // before the task finishes: the completion is still published, and owed
    // to its cursor on resume. The reconnect's one-shot reconciliation may
    // read the task once; whichever of that read and the replay lands first,
    // the continuation wakes once.
    await scenario(
      "disconnect_replay",
      1,
      async (ctx) => {
        const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
        ctx.children.push(r1);
        const initial = await beginInitialTurn(ctx);
        const runPromise = ctx.stack.upstream.nextRun();
        const taskId = await runTask(ctx.stack, ctx);
        await bindAndNotify(ctx, taskId);
        await r1.command("disconnect");
        await initial.idle();
        await releaseFinal(ctx, runPromise);
        await ctx.stack.producer.published(taskId, 300_000);
        ctx.checks.nothingReceivedWhileDisconnected = tracesOf("r1", "event_received").length === 0;
        await delay(500);
        await r1.command("reconnect");
        await waitCompleted(ctx, "r1");
        const resumed = signals.history.filter(
          (s) =>
            s.kind === "trace" &&
            s.child === scoped("r1") &&
            s.phase === "stream_active" &&
            s.data.resumed === true,
        );
        ctx.checks.resumedFromCursor = resumed.length === 1;
        ctx.checks.noGap = tracesOf("r1", "replay_gap").length === 0;
        relTimings(ctx);
      },
      { reconcileReads: 1 },
    );

    // 4. producer_restart ───────────────────────────────────────────────────
    // The completion commits to the durable replay store while the subscriber
    // is away; the producer process is terminated; a fresh one starts on the
    // SAME store behind the SAME MCP endpoint; the subscriber resumes from its
    // persisted cursor and is owed the occurrence by the new generation.
    // A live-only task is never in the job store, so the new generation's
    // get_task answers "not found": that read is recorded unresolved and the
    // durable replay is what wakes the continuation.
    await scenario(
      "producer_restart",
      1,
      async (ctx) => {
        const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
        ctx.children.push(r1);
        const initial = await beginInitialTurn(ctx);
        const runPromise = ctx.stack.upstream.nextRun();
        const taskId = await runTask(ctx.stack, ctx);
        await bindAndNotify(ctx, taskId);
        await r1.command("disconnect");
        const cursorBefore = ctx.store.subscription(ctx.key)!.cursor;
        await initial.idle();
        await releaseFinal(ctx, runPromise);
        await ctx.stack.producer.published(taskId, 300_000);
        ctx.checks.nothingReceivedWhileDisconnected = tracesOf("r1", "event_received").length === 0;
        const first = ctx.stack.producer;
        const second = await ctx.stack.restartProducer();
        ctx.checks.newProducerGeneration = first.generation !== second.generation;
        ctx.checks.firstGenerationKilled = scenarioTrace(ctx.name).some(
          (r) =>
            r.phase === "producer_exit" &&
            r.generation === first.generation &&
            r.signal === "SIGKILL",
        );
        await r1.command("reconnect");
        await waitCompleted(ctx, "r1");
        const rows = scenarioTrace(ctx.name);
        const emitted = rows.filter((r) => r.phase === "event_emitted" && r.taskId === taskId);
        const received = rows.filter((r) => r.phase === "event_received" && r.taskId === taskId);
        ctx.checks.emittedOnlyByFirstGeneration =
          emitted.length === 1 && emitted[0]!.generation === first.generation;
        ctx.checks.identicalEventId =
          received.length === 1 && received[0]!.eventId === emitted[0]?.eventId;
        ctx.checks.noSecondChatSend =
          ctx.stack.upstream.rpcs.filter((r) => r.method === "chat.send").length === 1;
        ctx.checks.noGap = tracesOf("r1", "replay_gap").length === 0;
        ctx.checks.resumedFromPersistedCursor =
          cursorBefore !== null &&
          signals.history.some(
            (s) =>
              s.kind === "trace" &&
              s.child === scoped("r1") &&
              s.phase === "stream_active" &&
              s.data.resumed === true,
          );
        const secondCounters = await second.counters();
        ctx.checks.secondGenerationPublishedNothing = secondCounters.events?.published === 0;
        ctx.checks.noDegradedStores = secondCounters.degradedStores === 0;
        ctx.checks.reconciliationNeverClaimedCompletion = ctx.store
          .reconciliations(ctx.key)
          .every((r) => r.outcome !== "completed");
        relTimings(ctx);
      },
      { reconcileReads: 1 },
    );

    // 5. fast_completion sub-races ──────────────────────────────────────────
    await scenario(
      "fast_completion/final_before_ack",
      1,
      async (ctx) => {
        const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
        ctx.children.push(r1);
        ctx.stack.upstream.planInstant!("final-before-ack");
        ctx.timings.releasedAt = Date.now();
        const taskId = await runTask(ctx.stack, ctx);
        await bindAndNotify(ctx, taskId);
        await waitCompleted(ctx, "r1");
        ctx.checks.publishedOnce = (await ctx.stack.producer.counters()).events?.published === 1;
        relTimings(ctx);
      },
      { fixtureOnly: true },
    );

    await scenario("fast_completion/before_bind", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      ctx.timings.releasedAt = Date.now();
      let taskId: string;
      if (ctx.stack.upstream.planInstant) {
        ctx.stack.upstream.planInstant("final-after-ack");
        taskId = await runTask(ctx.stack, ctx);
      } else {
        // Live: the final goes straight through; binding is what is delayed.
        const runPromise = ctx.stack.upstream.nextRun();
        taskId = await runTask(ctx.stack, ctx);
        await ctx.stack.upstream.releaseNow((await runPromise) as never);
        ctx.notes.push(
          "intervention: local taskId binding delayed until the live occurrence was committed",
        );
      }
      await waitTrace("r1", "inbox_committed", 300_000);
      ctx.checks.bufferedUnmatched =
        ctx.store.inbox(ctx.key)[0]?.state === "unmatched" && ctx.store.dispatches().length === 0;
      await bindAndNotify(ctx, taskId);
      await waitCompleted(ctx, "r1");
      relTimings(ctx);
    });

    await scenario("fast_completion/busy_thread", 1, async (ctx) => {
      const r1 = await startChild(ctx.name, "r1", { ...ctx, receiverId: "r1", stack: ctx.stack });
      ctx.children.push(r1);
      const runPromise = ctx.stack.upstream.nextRun();
      const taskId = await runTask(ctx.stack, ctx);
      await bindAndNotify(ctx, taskId);
      // The authentic final is held at the gateway boundary until a real turn
      // has made the thread busy; then it is released into that turn.
      const run = await runPromise;
      await ctx.stack.upstream.finalArrived(run as never);
      r1.child.send({ type: "idle", threadId: ctx.threadId, idle: false });
      const warmup = await host.startTurn(
        ctx.name,
        ctx.threadId,
        "Reply with only the word WAITING.",
        "warmup",
      );
      ctx.timings.releasedAt = Date.now();
      await ctx.stack.upstream.release(run as never);
      const matched = await waitTrace("r1", "task_matched", 300_000);
      const warmupDone = await signals.wait(
        (s) => s.kind === "turn_completed" && s.turnId === warmup,
        "warmup turn",
      );
      await waitCompleted(ctx, "r1");
      const receiverTurn = host.turns.find(
        (t) => t.scenario === ctx.name && t.source === "receiver",
      );
      ctx.checks.eventArrivedWhileBusy = matched.at < warmupDone.at;
      ctx.checks.wokeOnlyAfterIdle =
        receiverTurn !== undefined && receiverTurn.startedAt >= warmupDone.at;
      relTimings(ctx);
    });

    // 6. receiver_restart at every crash point ──────────────────────────────
    // The restart is NOT delayed for a turn the dead receiver may have left in
    // flight: the new receiver reconciles against host history while the RPC
    // or turn may still be running.
    for (const [point, want] of Object.entries(RESTART_EXPECT)) {
      await scenario(
        `receiver_restart/${point}`,
        want.turns,
        async (ctx) => {
          const r1 = await startChild(ctx.name, "r1a", {
            ...ctx,
            receiverId: "r1",
            stack: ctx.stack,
            crashAt: point,
          });
          ctx.children.push(r1);
          const initialCursor = ctx.store.subscription(ctx.key)!.cursor;
          const runPromise = ctx.stack.upstream.nextRun();
          const taskId = await runTask(ctx.stack, ctx);
          await bindAndNotify(ctx, taskId);
          const killed = signals.wait(
            (s) => s.kind === "exit" && s.child === scoped("r1a"),
            "crash exit",
            300_000,
          );
          await releaseFinal(ctx, runPromise);
          const exit = (await killed) as Extract<Signal, { kind: "exit" }>;
          ctx.checks.killedBySigkill = exit.signal === "SIGKILL";
          const attemptsAtCrash = cx.wire.filter(
            (w) => w.tag === `turn|${ctx.name}|receiver`,
          ).length;
          const inFlightAtRestart = host.turns.some(
            (t) =>
              t.scenario === ctx.name && t.source === "receiver" && t.completedAt === undefined,
          );
          if (point === "after_complete") {
            ctx.store.db
              .prepare("UPDATE subscriptions SET cursor = ? WHERE key = ?")
              .run(initialCursor, ctx.key);
            ctx.notes.push("cursor rewound to the pre-event position to force a redelivery");
          }
          const r1b = await startChild(ctx.name, "r1b", {
            ...ctx,
            receiverId: "r1",
            stack: ctx.stack,
          });
          ctx.children.push(r1b);
          if (want.replay) {
            await waitTrace(
              "r1b",
              point === "after_complete" ? "inbox_duplicate" : "inbox_committed",
            );
          }
          if (want.state === "completed" && point !== "after_complete") {
            await waitTrace("r1b", "dispatch_completed", 300_000);
          }
          await receiverTurnsSettled(ctx);
          // Long enough for a wrongful retry to show up as a turn/start; nothing waits on it.
          await delay(3_000);
          const [row] = ctx.store.dispatches();
          const attempts = cx.wire.filter((w) => w.tag === `turn|${ctx.name}|receiver`).length;
          ctx.checks.finalState = row?.state === want.state;
          ctx.checks.noRetryAfterRestart =
            attempts - attemptsAtCrash ===
            (point === "before_inbox_commit" || point === "after_inbox_commit" ? 1 : 0);
          ctx.checks.reconciledOnlyWhenOwed =
            tracesOf("r1b", "reconcile_started").length === (want.reconciles ? 1 : 0);
          if (want.state === "uncertain")
            ctx.checks.uncertainSurfaced = tracesOf("r1b", "dispatch_uncertain").length === 1;
          if (inFlightAtRestart) {
            ctx.notes.push(
              "the dead receiver's turn was still running when the new receiver started",
            );
            ctx.checks.reconcileWaitedForIdle = tracesOf("r1b", "reconcile_waited_for_idle").some(
              (s) => s.kind === "trace" && s.data.idle === true,
            );
          }
          ctx.notes.push(
            `state after restart: ${row?.state} (${row?.reason ?? "-"}); turn/start attempts before/after restart: ${attemptsAtCrash}/${attempts}`,
          );
          relTimings(ctx);
        },
        { reconcileReads: point === "before_inbox_commit" ? 1 : 0 },
      );
    }

    // 7. negative control: the ordinary polling path, same instrumentation ──
    await scenario(
      "negative_control/ordinary_polling",
      0,
      async (ctx) => {
        const runPromise = ctx.stack.upstream.nextRun();
        const jobId = await runTask(ctx.stack);
        await ctx.stack.upstream.releaseNow((await runPromise) as never);
        const client = await ctx.stack.submitter();
        let checks = 0;
        let last: { status?: string; isTerminal?: boolean } = {};
        while (last.isTerminal !== true && checks < 240) {
          checks += 1;
          const res = await client.callTool({ name: "check_task", arguments: { jobId } });
          last = (res.structuredContent ?? {}) as typeof last;
          if (last.isTerminal !== true) await delay(500);
        }
        ctx.notes.push(
          `check_task called ${checks}x; last status ${String(last.status)}, terminal ${String(last.isTerminal)}`,
        );
        // The control means something only if the poll actually found the job and saw it finish.
        ctx.checks.checkTaskRetrievedTerminalJob =
          last.isTerminal === true && last.status === "completed";
        const core = (await ctx.stack.producer.counters()).core;
        const v = findViolations({
          mcp: ctx.stack.proxy.calls,
          gateway: ctx.stack.upstream.rpcs,
          core,
          host: { turnStarts: 0, turnCompletions: 0, expectedWakes: 0 },
          evidence: { mcp: ["run_task"], gateway: ["chat.send"] },
        });
        const at = (boundary: string) =>
          v.filter((x) => x.boundary === boundary).map((x) => x.detail);
        ctx.checks.evidencePresent = at("evidence").length === 0;
        ctx.checks.mcpBoundaryFlagsCheckTask = at("mcp").includes("tools/call check_task");
        ctx.checks.gatewayBoundaryFlagsTranscriptReads = at("gateway").some(
          (d) => d === "chat.history" || d === "sessions.messages.subscribe",
        );
        ctx.checks.coreBoundaryFlagsWatchdogAndWait =
          core.watchdogArmed > 0 && core.waitForJobCalls > 0;
        ctx.checks.instrumentationDetectsPolling = countPolls(v) > 0;
        ctx.notes.push(`violations: ${v.map((x) => `${x.boundary}:${x.detail}`).join("; ")}`);
        relTimings(ctx);
      },
      {
        eventsOn: false,
        withThread: false,
        evidence: { mcp: ["run_task"], gateway: ["chat.send"] },
      },
    );
  } catch (err) {
    fatal = (err as Error).message;
    trace("pilot", "fatal", { error: fatal, codexStderr: codex?.stderrTail.slice(-5) ?? [] });
  } finally {
    for (const child of liveChildren) child.kill("SIGKILL");
    await codex?.close().catch(() => {});
    authChanged = iso.authChanged();
    iso.close();
  }

  const deviceStagedUnchanged = staged ? staged.unchanged() : null;
  const deviceSourceUnchanged = staged ? staged.sourceUnchanged() : null;
  staged?.release();
  rmSync(pilotHome, { recursive: true, force: true });

  const summary = sanitize({
    startedAt: stamp,
    mode: LIVE ? "live" : "fixture",
    model,
    reasoningEffort: "low",
    provider: process.env.PILOT_LOCAL_BASE_URL ? "local-base-url" : "account-login (temp copy)",
    scenarios: results,
    allPassed:
      !fatal &&
      results.length > 0 &&
      results.every((r) => r.pass === true) &&
      receiverIpc.leaks.length === 0,
    ...(fatal ? { fatal } : {}),
    isolation: {
      receiverIpc: {
        initPayloadsChecked: receiverIpc.checked,
        parentOnlyValuesFound: receiverIpc.leaks,
      },
      copiedAuthChanged: authChanged,
      tempCodexHomeRemoved: !existsSync(iso.home),
      tempCodexWorkdirRemoved: !existsSync(iso.workdir),
      tempPilotHomeRemoved: !existsSync(pilotHome),
      ...(LIVE
        ? {
            deviceIdentity: {
              stagedReadOnly: true,
              stagedCopyUnchanged: deviceStagedUnchanged,
              sourceUnchanged: deviceSourceUnchanged,
              regenerated: deviceStagedUnchanged === false,
            },
          }
        : {}),
    },
  }) as Record<string, unknown>;
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

  // Prove the sanitizer acted: no secret or local path survives in either file.
  const written = readFileSync(tracePath, "utf8") + readFileSync(summaryPath, "utf8");
  const leaks = [
    ...leakProbes.map(([label, value]) => [label, written.includes(value)] as const),
    ["bearer header", /Bearer\s+(?!\[redacted\])\S/.test(written)] as const,
    ["user path", /\/Users\//.test(written)] as const,
    ["volume path", /\/Volumes\//.test(written)] as const,
    ["raw prompt", /PILOT-ECHO-|Do not call any tools/.test(written)] as const,
    ...(live
      ? ([
          [
            "agent id",
            written.includes(`"${live.agentId}"`) || written.includes(`:${live.agentId}:`),
          ],
        ] as const)
      : []),
  ].filter(([, hit]) => hit);
  summary.sanitization = { clean: leaks.length === 0, leaks: leaks.map(([l]) => l) };
  if (live && deviceStagedUnchanged === false) summary.allPassed = false;
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

  const rows = results.map((r) => ({
    scenario: r.scenario,
    expected: r.expectedWakes ?? "-",
    wakes: r.wakes ?? "-",
    attempts: r.turnStartAttempts ?? "-",
    polls: r.polls ?? "-",
    states: ((r.dispatchStates as string[] | undefined) ?? []).join(",") || "-",
    output:
      r.skipped !== undefined
        ? "skipped"
        : (r.outputs as unknown[]).length === 0
          ? "-"
          : r.outputsMatchKey
            ? "key ok"
            : (r.outputs as unknown[]).join("|"),
    pass: r.pass,
  }));
  console.table(rows);
  for (const r of results) {
    if (r.pass !== true) {
      const failed = Object.entries((r.checks as Record<string, boolean>) ?? {})
        .filter(([, v]) => !v)
        .map(([k]) => k);
      console.log(
        `FAILED ${String(r.scenario)}: ${failed.join(", ") || String(r.skipped ?? r.error)}`,
      );
    }
  }
  console.log(`trace:   ${tracePath}`);
  console.log(`summary: ${summaryPath}`);
  console.log(
    `isolation: authChanged=${authChanged} tempHomeRemoved=${!existsSync(iso.home)} sanitization=${
      leaks.length === 0 ? "clean" : leaks.map(([l]) => l).join(",")
    }${LIVE ? ` deviceUnchanged=${deviceStagedUnchanged}/${deviceSourceUnchanged}` : ""}`,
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
} else if (IS_PRODUCER) {
  await runProducerChild();
} else {
  // Exit explicitly: a lingering keep-alive socket must not hold the pilot open.
  process.exit(await runPilot());
}
