import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SessionPathCounts } from "@clawconnect/core";
import type { RpcRecord } from "./openclaw-fixture.ts";

/**
 * The zero-poll proof, measured at four boundaries that do not share code:
 *
 *   mcp      — every JSON-RPC method that crossed HTTP into ClawConnect,
 *              read off the request bytes by a forwarding proxy. A task
 *              read is a poll unless it is one of the scenario's allowed
 *              one-shot reconciliation reads (see `reconcileReads`);
 *   gateway  — every RPC that reached the OpenClaw socket (the fixture's log);
 *   core     — SessionManager's own count of entries into each path that
 *              reads upstream state on its own initiative;
 *   host     — continuation turns the agent host actually started, and every
 *              turn/start and history read ATTEMPTED on the host's wire,
 *              answered or not. A history read is allowed only as part of a
 *              receiver's one bounded startup reconciliation pass (at most
 *              one pass per receiver start); any other is a poll.
 *
 * Each boundary can be fooled on its own; agreeing across four that share
 * nothing is the claim. `findViolations` is the single judge, and the
 * negative control feeds it captures with a poll injected at each boundary
 * to prove it is not a check that cannot fail.
 *
 * Silence only counts when the boundary was listening: each must ALSO show
 * the traffic the scenario necessarily produced (the MCP proxy saw run_task
 * and events/stream, the gateway saw chat.send, the core counters were
 * read off a live SessionManager, the host saw every turn it started
 * finish). A disconnected or empty capture is an `evidence` violation, not
 * a pass, and a request body the proxy could not read is a violation too.
 */

/**
 * One history read on the host wire, tagged with the reconciliation pass that
 * made it (if any) and which read request of that pass it belonged to.
 */
export interface HostHistoryRead {
  pass?: string;
  /** 1 for the pass's one read; anything higher is a re-read, i.e. a loop. */
  request?: number;
}

/** One request attempted on the agent host's wire, tagged by whoever issued it (`kind|scenario|...`). */
export interface HostWireRecord {
  method: string;
  tag?: string;
}

/** Host methods that read a thread's history; each one is a history read wherever it came from. */
const HOST_HISTORY_METHODS = new Set(["thread/turns/list", "thread/read"]);

/**
 * Attributes one scenario's COMPLETE host-wire interval. Nothing is dropped
 * before judging — that is the point: a filter on the scenario's own tag
 * would silently discard exactly the requests nobody can account for. Every
 * history read without this scenario's reconciliation tag is a read outside
 * reconciliation, and every turn/start that is not this scenario's
 * receiver continuation or its own setup turn is an unattributed attempt;
 * findViolations flags both.
 */
export function classifyHostWire(wire: HostWireRecord[], scenario: string) {
  const historyReads: HostHistoryRead[] = [];
  let turnStartAttempts = 0;
  let unattributedTurnStarts = 0;
  for (const w of wire) {
    const [kind, owner, who, request] = w.tag?.split("|") ?? [];
    const ours = owner === scenario;
    if (HOST_HISTORY_METHODS.has(w.method)) {
      historyReads.push(
        ours && kind === "history" && who ? { pass: who, request: Number(request) } : {},
      );
    } else if (w.method === "turn/start") {
      if (ours && kind === "turn" && who === "receiver") turnStartAttempts += 1;
      else if (!(ours && kind === "turn" && (who === "initial" || who === "warmup")))
        unattributedTurnStarts += 1;
    }
  }
  return { historyReads, turnStartAttempts, unattributedTurnStarts };
}

export interface McpCall {
  at: number;
  method: string;
  /** tools/call's tool name. */
  tool?: string;
  /** get_task's `detail` and `taskId`, so a reconciliation read can be told from a poll. */
  detail?: string;
  taskId?: string;
}

/**
 * A forwarding proxy in front of the app that records each JSON-RPC method
 * from the raw request body. `setTarget` moves it to a restarted producer, so
 * one capture spans every producer generation behind the same endpoint.
 */
export async function startMcpCaptureProxy(initialTargetPort: number) {
  const calls: McpCall[] = [];
  let targetPort = initialTargetPort;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "POST" && body.length > 0) {
        try {
          const parsed = JSON.parse(body.toString("utf8")) as unknown;
          for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
            const m = msg as {
              method?: string;
              params?: { name?: string; arguments?: { detail?: unknown; taskId?: unknown } };
            };
            if (!m.method) continue;
            const args = m.params?.arguments;
            calls.push({
              at: Date.now(),
              method: m.method,
              ...(m.method === "tools/call" ? { tool: m.params?.name } : {}),
              ...(m.method === "tools/call" && m.params?.name === "get_task"
                ? {
                    ...(typeof args?.detail === "string" ? { detail: args.detail } : {}),
                    ...(typeof args?.taskId === "string" ? { taskId: args.taskId } : {}),
                  }
                : {}),
            });
          }
        } catch {
          calls.push({ at: Date.now(), method: UNPARSEABLE });
        }
      }
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: targetPort,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
          res.once("close", () => up.destroy());
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.once("aborted", () => upstream.destroy());
      res.once("close", () => upstream.destroy());
      upstream.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    calls,
    setTarget(next: number) {
      targetPort = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const UNPARSEABLE = "<unparseable>";

/** Tools that read task state — the polling surface events exist to replace. */
const TASK_READ_TOOLS = new Set([
  "check_task",
  "get_task",
  "list_tasks",
  "get_session",
  "list_sessions",
]);
/** The only gateway RPCs a live-only submission needs. */
const GATEWAY_ALLOWED = new Set(["connect", "chat.send"]);

export interface BoundaryCaptures {
  mcp: McpCall[];
  gateway: RpcRecord[];
  /** Read off the live SessionManager; undefined when the hook was never attached. */
  core: SessionPathCounts | undefined;
  /** Continuation turns started and seen completing, and the wakes the scenario expects. */
  host: {
    turnStarts: number;
    turnCompletions: number;
    expectedWakes: number;
    /** Continuation turn/start RPCs attempted at the host wire boundary, answered or not. */
    turnStartAttempts?: number;
    /** History reads at the host wire boundary. */
    historyReads?: HostHistoryRead[];
    /** Receiver process starts, each entitled to one reconciliation pass. */
    receiverStarts?: number;
    /** turn/start attempts in the scenario's wire interval that no known party issued. */
    unattributedTurnStarts?: number;
  };
  /**
   * The traffic each boundary must show for its silence to mean anything.
   * Defaults to an events scenario's; the ordinary-polling control has no
   * events/stream and says so.
   */
  evidence?: { mcp?: string[]; gateway?: string[] };
  /**
   * How many one-shot reconciliation reads the scenario may make: each a
   * `get_task` with `detail: "core"` for a distinct task, issued once when a
   * stream (re)activates with a task still outstanding. Default 0. Any other
   * task read — another detail, a second read of the same task, or one past
   * the allowance — is a poll.
   */
  reconcileReads?: number;
  /** Optional allowlist of task IDs eligible for the one-shot reconciliation exemption. */
  reconcileTaskIds?: readonly string[];
}

export interface Violation {
  /** `hostHistory` is host-side polling; `host` is a wrong wake or attempt count. */
  boundary: "mcp" | "gateway" | "core" | "host" | "hostHistory" | "evidence";
  detail: string;
}

const DEFAULT_EVIDENCE = { mcp: ["run_task", "events/stream"], gateway: ["chat.send"] };
const CORE_PATHS: Array<keyof SessionPathCounts> = [
  "watchdogArmed",
  "reconcileRounds",
  "transcriptRecoveries",
  "restartRecoveries",
  "terminalRechecks",
  "waitForJobCalls",
];

export function findViolations(c: BoundaryCaptures): Violation[] {
  const out: Violation[] = [];
  const evidence = { ...DEFAULT_EVIDENCE, ...c.evidence };
  const seenMcp = new Set(c.mcp.map((call) => call.tool ?? call.method));
  for (const want of evidence.mcp) {
    if (!seenMcp.has(want)) out.push({ boundary: "evidence", detail: `mcp never saw ${want}` });
  }
  const seenGateway = new Set(c.gateway.map((rpc) => rpc.method));
  for (const want of evidence.gateway) {
    if (!seenGateway.has(want))
      out.push({ boundary: "evidence", detail: `gateway never saw ${want}` });
  }
  if (!c.core || CORE_PATHS.some((path) => typeof c.core![path] !== "number")) {
    out.push({ boundary: "evidence", detail: "core counters not attached" });
  }
  if (c.host.turnCompletions !== c.host.turnStarts) {
    out.push({
      boundary: "evidence",
      detail: `host saw ${c.host.turnStarts} turn/start but ${c.host.turnCompletions} turn/completed`,
    });
  }
  const reconciled = new Set<string>();
  for (const call of c.mcp) {
    if (call.method === UNPARSEABLE)
      out.push({ boundary: "mcp", detail: "unparseable request body" });
    if (call.method === "events/poll") out.push({ boundary: "mcp", detail: "events/poll" });
    if (call.method === "tools/call" && call.tool && TASK_READ_TOOLS.has(call.tool)) {
      const reconciliation =
        call.tool === "get_task" &&
        call.detail === "core" &&
        call.taskId !== undefined &&
        (!c.reconcileTaskIds || c.reconcileTaskIds.includes(call.taskId)) &&
        !reconciled.has(call.taskId) &&
        reconciled.size < (c.reconcileReads ?? 0);
      if (reconciliation) reconciled.add(call.taskId!);
      else out.push({ boundary: "mcp", detail: `tools/call ${call.tool}` });
    }
  }
  for (const rpc of c.gateway) {
    if (!GATEWAY_ALLOWED.has(rpc.method)) out.push({ boundary: "gateway", detail: rpc.method });
  }
  for (const [path, count] of Object.entries(c.core ?? {})) {
    if (count > 0) out.push({ boundary: "core", detail: `${path}=${count}` });
  }
  if (c.host.turnStarts !== c.host.expectedWakes) {
    out.push({
      boundary: "host",
      detail: `turn/start ${c.host.turnStarts}, expected ${c.host.expectedWakes}`,
    });
  }
  if (c.host.turnStartAttempts !== undefined && c.host.turnStartAttempts !== c.host.expectedWakes) {
    out.push({
      boundary: "host",
      detail: `turn/start attempted ${c.host.turnStartAttempts}, expected ${c.host.expectedWakes}`,
    });
  }
  if ((c.host.unattributedTurnStarts ?? 0) > 0) {
    out.push({
      boundary: "host",
      detail: `${c.host.unattributedTurnStarts} unattributed turn/start attempt(s)`,
    });
  }
  const reads = classifyHistoryReads(c.host);
  if (reads.outsideReconciliation > 0) {
    out.push({
      boundary: "hostHistory",
      detail: `${reads.outsideReconciliation} history read(s) outside restart reconciliation`,
    });
  }
  if (reads.rereads > 0) {
    out.push({
      boundary: "hostHistory",
      detail: `${reads.rereads} repeated history read(s) within a reconciliation pass`,
    });
  }
  if (reads.passes > (c.host.receiverStarts ?? 0)) {
    out.push({
      boundary: "hostHistory",
      detail: `${reads.passes} reconciliation pass(es) for ${c.host.receiverStarts ?? 0} receiver start(s)`,
    });
  }
  return out;
}

/** Bounded one-time restart reconciliation versus anything that looks like a history polling loop. */
export function classifyHistoryReads(host: BoundaryCaptures["host"]) {
  const reads = host.historyReads ?? [];
  const tagged = reads.filter((r) => r.pass !== undefined);
  return {
    reconciliationReads: tagged.length,
    passes: new Set(tagged.map((r) => r.pass)).size,
    rereads: tagged.filter((r) => (r.request ?? 1) > 1).length,
    outsideReconciliation: reads.length - tagged.length,
  };
}

/** Polls only: a wrong wake count or missing evidence fails a run without being a poll. */
export const countPolls = (violations: Violation[]) =>
  violations.filter((v) => v.boundary !== "host" && v.boundary !== "evidence").length;
