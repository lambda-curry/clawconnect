import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SessionPathCounts } from "@clawconnect/core";
import type { RpcRecord } from "./openclaw-fixture.ts";

/**
 * The zero-poll proof, measured at four boundaries that do not share code:
 *
 *   mcp      — every JSON-RPC method that crossed HTTP into ClawConnect,
 *              read off the request bytes by a forwarding proxy;
 *   gateway  — every RPC that reached the OpenClaw socket (the fixture's log);
 *   core     — SessionManager's own count of entries into each path that
 *              reads upstream state on its own initiative;
 *   host     — continuation turns the agent host actually started.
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

export interface McpCall {
  at: number;
  method: string;
  /** tools/call's tool name. */
  tool?: string;
}

/** A forwarding proxy in front of the app that records each JSON-RPC method from the raw request body. */
export async function startMcpCaptureProxy(targetPort: number) {
  const calls: McpCall[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "POST" && body.length > 0) {
        try {
          const parsed = JSON.parse(body.toString("utf8")) as unknown;
          for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
            const m = msg as { method?: string; params?: { name?: string } };
            if (!m.method) continue;
            calls.push({
              at: Date.now(),
              method: m.method,
              ...(m.method === "tools/call" ? { tool: m.params?.name } : {}),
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
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const UNPARSEABLE = "<unparseable>";

/** Tools that read task state — the polling surface events exist to replace. */
const TASK_READ_TOOLS = new Set(["check_task", "get_task", "list_tasks", "get_session", "list_sessions"]);
/** The only gateway RPCs a live-only submission needs. */
const GATEWAY_ALLOWED = new Set(["connect", "chat.send"]);

export interface BoundaryCaptures {
  mcp: McpCall[];
  gateway: RpcRecord[];
  /** Read off the live SessionManager; undefined when the hook was never attached. */
  core: SessionPathCounts | undefined;
  /** Continuation turns started and seen completing, and the wakes the scenario expects. */
  host: { turnStarts: number; turnCompletions: number; expectedWakes: number };
  /**
   * The traffic each boundary must show for its silence to mean anything.
   * Defaults to an events scenario's; the ordinary-polling control has no
   * events/stream and says so.
   */
  evidence?: { mcp?: string[]; gateway?: string[] };
}

export interface Violation {
  boundary: "mcp" | "gateway" | "core" | "host" | "evidence";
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
    if (!seenGateway.has(want)) out.push({ boundary: "evidence", detail: `gateway never saw ${want}` });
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
  for (const call of c.mcp) {
    if (call.method === UNPARSEABLE) out.push({ boundary: "mcp", detail: "unparseable request body" });
    if (call.method === "events/poll") out.push({ boundary: "mcp", detail: "events/poll" });
    if (call.method === "tools/call" && call.tool && TASK_READ_TOOLS.has(call.tool)) {
      out.push({ boundary: "mcp", detail: `tools/call ${call.tool}` });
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
  return out;
}

/** Polls only: a wrong wake count or missing evidence fails a run without being a poll. */
export const countPolls = (violations: Violation[]) =>
  violations.filter((v) => v.boundary !== "host" && v.boundary !== "evidence").length;
