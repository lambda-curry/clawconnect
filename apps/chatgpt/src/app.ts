import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { finished } from "node:stream/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { McpServer, createMcpHandler, isJsonContentType } from "@modelcontextprotocol/server";
import type { AuthInfo, McpRequestContext } from "@modelcontextprotocol/server";
import { toWebRequest } from "@modelcontextprotocol/node";
import { GatewayPool, buildCapabilities, resolveWaitMs } from "@clawconnect/core";
import { registerCapability } from "@clawconnect/mcp";
import type {
  AgentRegistry,
  AgentSessionRuntimeRegistry,
  CheckWaitBounds,
  ContinuationState,
  Identity,
  JobSnapshot,
  Scope,
} from "@clawconnect/core";
import { blockedDelegation, blockedDelegationNotice } from "@clawconnect/core";
import {
  buildExtensionsCapability,
  buildMountMeta,
  buildAppCallableMeta,
  UI_RESOURCE_MIME_TYPE,
} from "./ui-meta.js";

import { streamResponseBody, type StreamResponseMetrics } from "./http-stream.js";
import {
  EVENT_BINDING_HEADER,
  eventBindingOf,
  TaskEventsHub,
  type TaskEventsOptions,
} from "./task-events.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// scripts/build-widget.mjs always writes to <package root>/dist/widget.html.
// Resolving via "../dist" (not the running module's own directory) finds it
// correctly whether this module is running compiled (dist/app.js, so
// __dirname already is dist/) or via `tsx watch src/index.ts` in dev.
const DEFAULT_WIDGET_HTML_PATH = join(__dirname, "..", "dist", "widget.html");
/** Versioned so a shape change bumps the URI rather than serving a stale cached resource under the same id. */
const WIDGET_URI = "ui://clawconnect/task-center-v3.html";
// One JSON file per agent (see GatewayPool/JsonFileJobStore) — outside dist/
// and src/ so a build never touches it.
const DEFAULT_JOB_STORE_DIR = join(__dirname, "..", ".job-store");

/**
 * Bounded HTTP check_task wait defaults.
 *
 * Remote HTTP MCP clients (and intermediary proxies) tolerate short waits
 * reliably while long 45s+ silent waits and multi-minute chains drop the
 * client turn even when the backend task finishes cleanly. Keeping each HTTP
 * check_task wait bounded at 20s preserves early return on terminal completion
 * while giving the caller clean handoff points on longer work. Override via
 * CLAWCONNECT_HTTP_CHECK_WAIT_MS / CLAWCONNECT_HTTP_CHECK_MAX_WAIT_MS (or the
 * stricter global CLAWCONNECT_CHECK_* env vars).
 */
export const DEFAULT_HTTP_CHECK_WAIT_MS = 20_000;
export const DEFAULT_HTTP_CHECK_MAX_WAIT_MS = 20_000;

const KNOWN_MCP_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "server/discover",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "events/list",
  "events/stream",
  "subscriptions/listen",
  "logging/setLevel",
]);

function sanitizeMcpMethod(raw: string | string[] | null | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = value?.trim();
  return trimmed && KNOWN_MCP_METHODS.has(trimmed) ? trimmed : "unknown";
}

function readPositiveEnvMs(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function positiveFiniteMs(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Sanitized per-request HTTP delivery record. Structurally excludes request
 * URLs, credentials, prompts, arguments, and assistant outputs.
 */
export interface HttpTelemetryEvent {
  ts: number;
  reqId: string;
  httpMethod: string;
  mcpMethod: string;
  era?: "legacy" | "modern";
  tool?: string;
  effectiveWaitMs?: number;
  status: number;
  delivered: boolean;
  clientClosedEarly: boolean;
  writableFinished: boolean;
  /** Elapsed ms until response headers were actually written; omitted if headers were never sent. */
  headersMs?: number;
  firstWriteMs?: number;
  durationMs: number;
  bytesWritten: number;
  errorCode?: string;
}

interface RequestTrace {
  reqId: string;
  era?: "legacy" | "modern";
  mcpMethod?: string;
  tool?: string;
  effectiveWaitMs?: number;
}

export interface CreateAppOptions {
  /** Path to the built, self-contained widget HTML. Overridable so tests don't depend on a real build having run. */
  widgetHtmlPath?: string;
  /** Directory for per-agent job-persistence files. Defaults on — override so tests write into a scratch dir. */
  jobStoreDir?: string;
  /**
   * Managed-agent-session runtimes this deployment can drive (see
   * agent-session.ts). Omitted — the default install — no attachment has
   * anything to ask, and one naming any runtime reads back as a precise
   * unknown_runtime result rather than failing the task.
   */
  agentSessionRuntimes?: AgentSessionRuntimeRegistry;
  /**
   * Push-only `task.completed` events (see task-events.ts), on by default:
   * eligibility is derived from the registry and the personal-token set, so
   * omitted means "enabled for every registered agent". `false` disables
   * Events entirely — no request is served Events and every submission keeps
   * transcript recovery.
   */
  taskEvents?: TaskEventsOptions | false;
  /**
   * HTTP check_task wait bounds. Defaults to 20s default / 20s max (or
   * CLAWCONNECT_HTTP_CHECK_WAIT_MS / CLAWCONNECT_HTTP_CHECK_MAX_WAIT_MS),
   * further clamped by any stricter CLAWCONNECT_CHECK_* env vars.
   */
  checkWait?: CheckWaitBounds;
  /** Optional sink for sanitized HTTP request delivery telemetry (used in tests or custom loggers). */
  onHttpTelemetry?: (event: HttpTelemetryEvent) => void;
}

export interface App {
  requestListener: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  pool: GatewayPool;
  taskEvents?: TaskEventsHub;
}

/**
 * Model-facing text for a check_task response.
 *
 * While running, the text carries `logCursor` — not just structuredContent.
 * A client reading only `content` still has to hand that value back verbatim
 * as `knownLogCount`, and counting the entries it received would be wrong
 * (the log window is a bounded projection). Split out as a pure function so
 * this is testable without a live gateway keeping a job in "running".
 */
export function checkTaskText(snapshot: JobSnapshot, isTerminal: boolean): string {
  if (isTerminal) {
    // A blocked delegation is terminal for the job and unfinished for the
    // user; the notice leads, so it cannot be missed behind a summary that
    // says nothing (see blockedDelegationNotice).
    const blocked = blockedDelegationNotice(snapshot);
    const summary = snapshot.summary ?? snapshot.error ?? "";
    if (!blocked) return summary;
    return summary && summary !== blocked ? `${blocked}\n\n${summary}` : blocked;
  }
  // A running turn whose delegated session is already waiting on a human.
  // "Still running." is true and useless here — polling is exactly what will
  // not move it — so the notice leads instead.
  const blocked = blockedDelegation(snapshot);
  if (blocked) {
    return `${blocked.notice} Resume later with check_task(jobId="${snapshot.jobId}", knownLogCount=${snapshot.logCursor}).`;
  }
  const handoff =
    `To keep waiting, call check_task(jobId="${snapshot.jobId}", knownLogCount=${snapshot.logCursor}). ` +
    `After 2-3 waits in one reply, tell the user job ${snapshot.jobId} is still running in the background ` +
    `(do not resubmit run_task) so they can check back later.`;
  return snapshot.recovery
    ? `Recovering late transcript final text for job ${snapshot.jobId}. ${handoff}`
    : `Still running (job ${snapshot.jobId}). ${handoff}`;
}

/**
 * Builds the ChatGPT HTTP MCP surface for a given agent registry, with no
 * side effects (no listen(), no registry loading).
 *
 * This app declares no tools. It projects core's capability registry, which
 * is the same array the stdio transport serves — so a description, a schema,
 * or an authorization rule cannot be right on one transport and wrong on the
 * other. What remains here is genuinely HTTP-shaped: credentials, per-URL
 * agent scoping, CORS, the widget resource, and the terse model-facing text a
 * UI client wants in place of the stdio transport's verbose polling payload.
 *
 * Both protocol eras are served by the SDK from one factory. The ~450-line
 * hand-rolled 2025-era JSON-RPC router this file used to carry is gone:
 * `createMcpHandler` defaults to `legacy: 'stateless'`, answering each 2025
 * request from a fresh instance of the same factory. Deleting it removed the
 * duplicate tool declarations and the duplicate authorization checks that
 * came with it, and version negotiation now belongs to the SDK rather than to
 * a hand-maintained list of supported revisions.
 */
export function createApp(registry: AgentRegistry, opts: CreateAppOptions = {}): App {
  const widgetHtmlPath = opts.widgetHtmlPath ?? DEFAULT_WIDGET_HTML_PATH;
  const WIDGET_ENABLED = process.env.ENABLE_CHATGPT_UI_WIDGET === "true";

  let cachedWidgetHtml: string | undefined;
  let widgetLoadAttempted = false;
  function loadWidgetHtml(): string | undefined {
    if (widgetLoadAttempted) return cachedWidgetHtml;
    widgetLoadAttempted = true;
    try {
      cachedWidgetHtml = readFileSync(widgetHtmlPath, "utf8");
    } catch (err) {
      // A missing/broken widget resource must never take down the connector —
      // run_task/check_task correctness does not depend on this file existing.
      console.error(
        `[chatgpt-app] failed to load widget resource from ${widgetHtmlPath}: ${(err as Error).message}`,
      );
      cachedWidgetHtml = undefined;
    }
    return cachedWidgetHtml;
  }

  const hono = new Hono();
  const pool = new GatewayPool(
    registry,
    opts.jobStoreDir ?? DEFAULT_JOB_STORE_DIR,
    undefined,
    opts.agentSessionRuntimes,
  );
  // Reload every configured agent's persisted jobs now, not lazily on first
  // request — otherwise an agent nobody has queried yet since the restart
  // would leave its in-flight jobs unrecovered indefinitely.
  pool.warmAll();
  const AGENT_IDS = registry.agents.map((a) => a.id);

  const BASE_ALLOWED_REQUEST_HEADERS = [
    "Content-Type",
    "Authorization",
    "Mcp-Session-Id",
    "MCP-Protocol-Version",
    "Mcp-Method",
    "Mcp-Name",
    EVENT_BINDING_HEADER,
  ];
  const ALLOWED_PREFLIGHT_HEADER =
    /^(?:content-type|authorization|mcp-session-id|mcp-protocol-version|mcp-method|mcp-name|mcp-param-[a-z0-9_-]+|x-clawconnect-event-binding)$/i;

  function corsHeaders(req: IncomingMessage): Record<string, string> {
    const requestedHeaders = String(req.headers["access-control-request-headers"] ?? "")
      .split(",")
      .map((header) => header.trim())
      .filter((header) => ALLOWED_PREFLIGHT_HEADER.test(header));

    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": [
        ...new Set([...BASE_ALLOWED_REQUEST_HEADERS, ...requestedHeaders]),
      ].join(", "),
      "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    };
  }

  /**
   * Per-request agent scope. A connection can narrow which agents it sees with:
   *   ?group=lc-labs            — a named group from agents.json (stable URL;
   *                               membership edited server-side, no re-paste)
   *   ?agents=assistant,helper  — an explicit list (ad-hoc scoping)
   *   ?agent=assistant          — single-agent shorthand
   * `group` and `agents` can be combined and/or repeated — the result is the
   * union. Unknown agent ids and unknown group names are dropped with a
   * warning. If the filter resolves to zero agents, we fall back to all
   * configured agents (so a typo doesn't hand the caller an empty enum).
   *
   * `serverName` is the MCP serverInfo.name to report: when the connection is
   * scoped to exactly one labelled group, it's that group's label so multiple
   * connectors on the same client are distinguishable.
   */
  const DEFAULT_SERVER_NAME = "ClawConnect";

  function resolveScope(url: URL): Scope {
    const csv = (vals: string[]) =>
      vals
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter(Boolean);

    const groupNames = csv(url.searchParams.getAll("group"));
    const explicitAgents = csv(
      url.searchParams.getAll("agents").concat(url.searchParams.getAll("agent")),
    );

    const matchedGroups = groupNames.filter((g) => registry.groups[g]);
    const serverName =
      matchedGroups.length === 1 && registry.groupLabels[matchedGroups[0]]
        ? registry.groupLabels[matchedGroups[0]]
        : DEFAULT_SERVER_NAME;

    if (groupNames.length === 0 && explicitAgents.length === 0) {
      return { allowedIds: AGENT_IDS, defaultId: registry.default, serverName };
    }

    const wanted: string[] = [];
    for (const g of groupNames) {
      const members = registry.groups[g];
      if (!members) {
        console.warn(
          `[mcp] unknown group "${g}" — ignored (known groups: ${Object.keys(registry.groups).join(", ") || "none"})`,
        );
        continue;
      }
      for (const id of members) if (!wanted.includes(id)) wanted.push(id);
    }
    for (const id of explicitAgents) if (!wanted.includes(id)) wanted.push(id);

    const allowed = wanted.filter((id) => AGENT_IDS.includes(id));
    if (allowed.length === 0) {
      console.warn(
        `[mcp] scope (groups=${JSON.stringify(groupNames)}, agents=${JSON.stringify(explicitAgents)}) resolved to no known agents — falling back to all`,
      );
      return { allowedIds: AGENT_IDS, defaultId: registry.default, serverName };
    }
    const defaultId = allowed.includes(registry.default) ? registry.default : allowed[0];
    return { allowedIds: allowed, defaultId, serverName };
  }

  // ── Credentials ───────────────────────────────────────────────────────────

  const PUBLIC_MCP_PASS = process.env.PUBLIC_MCP_PASS ?? "";

  /**
   * An opaque, per-process id for one personal token: what a subscription
   * binds to instead of the principal's name, so rotating a token out ends
   * the streams it opened even when the name lives on under another token.
   * Keyed HMAC, so the id cannot be checked against a guessed token, and it
   * never leaves the process; the token itself is never stored or logged.
   */
  const CREDENTIAL_KEY = randomBytes(32);
  const credentialIdOf = (token: string) =>
    createHmac("sha256", CREDENTIAL_KEY).update(token).digest("base64url");

  /**
   * A workflow's event binding is matched by the same keyed HMAC, so the raw
   * value never sits in handler context, a log line, or the hub's state.
   */
  const bindingIdOf = (binding: string) =>
    createHmac("sha256", CREDENTIAL_KEY).update(`binding:${binding}`).digest("base64url");

  const taskEvents =
    opts.taskEvents !== false
      ? new TaskEventsHub(
          registry,
          opts.taskEvents ?? {},
          {
            isActive: (principal, credentialId) => {
              for (const [token, name] of getUserTokens()) {
                if (name === principal && credentialIdOf(token) === credentialId) return true;
              }
              return false;
            },
            hasAny: (principal) => [...getUserTokens().values()].includes(principal),
          },
          // An unreadable replay snapshot reaches get_connection_info's degradedStores.
          (degradation) => pool.reportDegradation(degradation),
        )
      : undefined;

  /**
   * Personal tokens: MCP_USER_TOKENS="Name:tok1,Other:tok2,...". A personal
   * token both authenticates the request and identifies the person — identity
   * derives from the credential, not from a spoofable query param — so the
   * server can stamp the sender on every dispatched task and a single
   * person's token can be revoked without rotating everyone.
   *
   * PUBLIC_MCP_PASS (the legacy shared pass) keeps working but resolves to an
   * anonymous identity; those connections get a nudge to switch to a personal
   * token so agents know who they're working with.
   *
   * MCP_USER_TOKENS_FILE can point at a runtime-editable JSON file for adding
   * or revoking tokens without restarting the process. Supported shapes:
   *   { "Name": "tok1", "Other": "tok2" }
   *   { "tokens": { "Name": "tok1" } }
   *   [{ "name": "Name", "token": "tok1" }]
   */
  const MCP_USER_TOKENS_FILE = process.env.MCP_USER_TOKENS_FILE?.trim();

  // Token loading logs aggregates only: counts, never a principal name, a
  // token, or any fragment of an entry that failed to parse.
  /** Adds one token; false when it duplicates one already loaded (the first keeps it). */
  function addToken(target: Map<string, string>, name: string, token: string): boolean {
    const cleanName = name.trim();
    const cleanToken = token.trim();
    if (!cleanName || !cleanToken) return true;
    if (target.has(cleanToken)) return false;
    target.set(cleanToken, cleanName);
    return true;
  }

  function reportSkipped(source: string, skipped: { malformed: number; duplicate: number }) {
    if (skipped.malformed > 0)
      console.warn(`[mcp] ${source}: skipped ${skipped.malformed} malformed token entr${skipped.malformed === 1 ? "y" : "ies"}`);
    if (skipped.duplicate > 0)
      console.warn(`[mcp] ${source}: skipped ${skipped.duplicate} duplicate token${skipped.duplicate === 1 ? "" : "s"}`);
  }

  function describeTokens(tokens: Map<string, string>): string {
    const principals = new Set(tokens.values()).size;
    return `${tokens.size} token(s) for ${principals} principal(s)`;
  }

  function parseTokenCsv(raw: string | undefined, source: string): Map<string, string> {
    const tokens = new Map<string, string>();
    const skipped = { malformed: 0, duplicate: 0 };
    for (const pair of (raw ?? "").split(",")) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const sep = trimmed.indexOf(":");
      const name = sep > 0 ? trimmed.slice(0, sep).trim() : "";
      const token = sep > 0 ? trimmed.slice(sep + 1).trim() : "";
      if (!name || !token) skipped.malformed += 1;
      else if (!addToken(tokens, name, token)) skipped.duplicate += 1;
    }
    reportSkipped(source, skipped);
    return tokens;
  }

  function parseTokenJson(raw: string, source: string): Map<string, string> {
    const parsed = JSON.parse(raw) as unknown;
    const tokens = new Map<string, string>();
    const skipped = { malformed: 0, duplicate: 0 };
    const add = (name: unknown, token: unknown) => {
      if (typeof name !== "string" || typeof token !== "string") skipped.malformed += 1;
      else if (!addToken(tokens, name, token)) skipped.duplicate += 1;
    };
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (!entry || typeof entry !== "object") skipped.malformed += 1;
        else add((entry as Record<string, unknown>).name, (entry as Record<string, unknown>).token);
      }
    } else if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const record =
        obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)
          ? (obj.tokens as Record<string, unknown>)
          : obj;
      for (const [name, token] of Object.entries(record)) add(name, token);
    }
    reportSkipped(source, skipped);
    return tokens;
  }

  const ENV_USER_TOKENS = parseTokenCsv(process.env.MCP_USER_TOKENS, "MCP_USER_TOKENS");
  if (ENV_USER_TOKENS.size > 0) {
    console.log(`[mcp] env personal tokens loaded: ${describeTokens(ENV_USER_TOKENS)}`);
  }
  if (MCP_USER_TOKENS_FILE) {
    console.log(`[mcp] runtime token file enabled: ${MCP_USER_TOKENS_FILE}`);
  }

  let fileTokenCache = new Map<string, string>();
  let fileTokenMtimeMs: number | null = null;

  function loadFileTokens(): Map<string, string> {
    if (!MCP_USER_TOKENS_FILE) return fileTokenCache;
    try {
      if (!existsSync(MCP_USER_TOKENS_FILE)) {
        const hadFileTokens = fileTokenMtimeMs !== null || fileTokenCache.size > 0;
        if (hadFileTokens) {
          console.warn(`[mcp] token file disappeared: ${MCP_USER_TOKENS_FILE}`);
        }
        fileTokenMtimeMs = null;
        fileTokenCache = new Map();
        if (hadFileTokens && taskEvents) queueMicrotask(() => taskEvents.revalidate());
        return fileTokenCache;
      }
      const mtimeMs = statSync(MCP_USER_TOKENS_FILE).mtimeMs;
      if (fileTokenMtimeMs === mtimeMs) return fileTokenCache;
      fileTokenCache = parseTokenJson(
        readFileSync(MCP_USER_TOKENS_FILE, "utf8"),
        MCP_USER_TOKENS_FILE,
      );
      fileTokenMtimeMs = mtimeMs;
      // The credential set changed: end any stream a withdrawn token opened.
      if (taskEvents) queueMicrotask(() => taskEvents.revalidate());
      console.log(`[mcp] runtime personal tokens loaded: ${describeTokens(fileTokenCache)}`);
      const shadowed = [...fileTokenCache.keys()].filter((token) => ENV_USER_TOKENS.has(token)).length;
      if (shadowed > 0)
        console.warn(`[mcp] ${MCP_USER_TOKENS_FILE}: ${shadowed} token(s) duplicate MCP_USER_TOKENS and are ignored`);
    } catch (err) {
      // Never the message: a JSON parse error quotes the file's own contents.
      const code = (err as NodeJS.ErrnoException).code;
      console.warn(
        `[mcp] failed to read token file ${MCP_USER_TOKENS_FILE}: ${code ?? (err as Error).name}`,
      );
    }
    return fileTokenCache;
  }

  function getUserTokens(): Map<string, string> {
    const merged = new Map(ENV_USER_TOKENS);
    // A file token that repeats an env token stays with the env principal.
    for (const [token, name] of loadFileTokens()) addToken(merged, name, token);
    return merged;
  }

  /**
   * Resolve the caller's identity from the supplied credential (?pass=<v> or
   * Authorization: Bearer <v>). Returns:
   *   { user: "<name>" }                — personal token matched (with its credentialId)
   *   { user: null, legacy: true }      — legacy shared pass matched
   *   { user: null }                    — no auth configured at all (open mode)
   *   null                              — credential missing or wrong → 403
   */
  function resolveIdentity(
    url: URL,
    req: IncomingMessage,
  ): { identity: Identity; credentialId?: string } | null {
    const userTokens = getUserTokens();
    if (!PUBLIC_MCP_PASS && userTokens.size === 0) return { identity: { user: null } }; // no gate configured
    const fromQuery = url.searchParams.get("pass");
    const auth = req.headers.authorization ?? (req.headers["authorization"] as string | undefined);
    const fromHeader = auth?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    for (const supplied of [fromQuery, fromHeader]) {
      if (!supplied) continue;
      const name = userTokens.get(supplied);
      if (name) return { identity: { user: name }, credentialId: credentialIdOf(supplied) };
      if (PUBLIC_MCP_PASS && supplied === PUBLIC_MCP_PASS) {
        return { identity: { user: null, legacy: true } };
      }
    }
    return null;
  }

  function authInfoFor(
    caller: { identity: Identity; credentialId?: string },
    eventBindingId?: string,
    requestTrace?: RequestTrace,
  ): AuthInfo {
    const { identity, credentialId } = caller;
    return {
      // Authentication is complete before the SDK entry runs. Do not copy a
      // caller's bearer secret into handler context.
      token: "validated-by-clawconnect",
      clientId: identity.user ?? (identity.legacy ? "legacy-shared-token" : "anonymous"),
      scopes: [],
      extra: {
        identity,
        ...(credentialId ? { credentialId } : {}),
        ...(eventBindingId ? { eventBindingId } : {}),
        ...(requestTrace ? { requestTrace } : {}),
      },
    };
  }

  // ── Model-facing text (UI-client flavour) ─────────────────────────────────

  /**
   * ChatGPT renders a progress card, so its text stays one line while a task
   * runs and becomes the summary when it finishes — the opposite of the stdio
   * transport, whose agentic client wants the whole polling payload. Both read
   * the SAME structuredContent; only this rendering differs.
   */
  const CHATGPT_TEXT: Record<string, (sc: unknown) => string | undefined> = {
    check_task: (sc) => {
      if (!sc || typeof sc !== "object") return undefined;
      const { isTerminal, ...snapshot } = sc as Record<string, unknown>;
      if (typeof isTerminal !== "boolean") return undefined;
      return checkTaskText(snapshot as unknown as JobSnapshot, isTerminal);
    },
    list_sessions: (sc) => {
      const sessions = (sc as { sessions?: ContinuationState[] } | undefined)?.sessions;
      if (!sessions) return undefined;
      return sessions.length === 0
        ? "No sessions known to this connector yet."
        : sessions
            .map(
              (s) => `${s.agent ?? "?"}: ${s.sessionKey.slice(-12)} (${s.lastJobId.slice(0, 8)})`,
            )
            .join("\n");
    },
  };

  /** Widget-facing _meta, by capability. run_task mounts the card; the rest are only app-callable. */
  const TOOL_META: Record<string, Record<string, unknown>> = {
    run_task: {
      ...buildMountMeta(WIDGET_ENABLED, WIDGET_URI),
      "openai/toolInvocation/invoking": "Sending task to OpenClaw agent...",
    },
    get_task: buildAppCallableMeta(WIDGET_ENABLED),
    list_tasks: buildAppCallableMeta(WIDGET_ENABLED),
    get_session: buildAppCallableMeta(WIDGET_ENABLED),
  };

  const httpCheckWait: CheckWaitBounds = {
    defaultWaitMs:
      positiveFiniteMs(opts.checkWait?.defaultWaitMs) ??
      readPositiveEnvMs("CLAWCONNECT_HTTP_CHECK_WAIT_MS") ??
      DEFAULT_HTTP_CHECK_WAIT_MS,
    maxWaitMs:
      positiveFiniteMs(opts.checkWait?.maxWaitMs) ??
      readPositiveEnvMs("CLAWCONNECT_HTTP_CHECK_MAX_WAIT_MS") ??
      DEFAULT_HTTP_CHECK_MAX_WAIT_MS,
  };

  // ── The one server factory, serving both eras ─────────────────────────────

  function createHttpMcpServer(ctx: McpRequestContext): McpServer {
    const requestUrl = ctx.requestInfo
      ? new URL(ctx.requestInfo.url)
      : new URL("http://localhost/mcp");
    const scope = resolveScope(requestUrl);
    const identity = (ctx.authInfo?.extra?.identity as Identity | undefined) ?? { user: null };
    const credentialId = ctx.authInfo?.extra?.credentialId as string | undefined;
    const bindingId = ctx.authInfo?.extra?.eventBindingId as string | undefined;
    const requestTrace = ctx.authInfo?.extra?.requestTrace as RequestTrace | undefined;
    if (requestTrace) requestTrace.era = ctx.era;
    const extensions = buildExtensionsCapability(WIDGET_ENABLED);
    const eventsRequest = { era: ctx.era, identity, credentialId, url: requestUrl };
    // Modern-era only: the SDK has already cross-checked Mcp-Method against
    // the body before this factory runs, so it names the request's method.
    const method =
      ctx.era === "modern" ? (ctx.requestInfo?.headers.get("mcp-method") ?? undefined) : undefined;
    if (requestTrace && method) requestTrace.mcpMethod = sanitizeMcpMethod(method);
    const events = taskEvents?.extensionFor({ ...eventsRequest, ...(method ? { method } : {}) });

    const server = new McpServer(
      {
        name: identity.user ? `${scope.serverName} (${identity.user})` : scope.serverName,
        version: "0.1.0",
      },
      {
        capabilities: { resources: {}, ...(extensions ? { extensions: extensions as never } : {}) },
        instructions:
          "Use run_task to delegate work, then call check_task to wait for the result. If a task is still running after 2-3 waits in one reply, tell the user it is still running in the background and give them the jobId so they can check back later; never resubmit a duplicate run_task.",
        ...(events ? { extensions: [events] } : {}),
      },
    );

    const capabilities = buildCapabilities({
      pool,
      registry,
      scope,
      identity,
      // "wait", matching every transport: check_task is the tool a MODEL uses
      // to collect a result, and it should return when the turn is terminal.
      // "poll" returns on any new log line, which reads as "still running" for
      // a task that is about to finish and costs a round trip every time — the
      // widget's live progress comes from get_task/list_tasks, which are the
      // app-callable tools, not from check_task.
      defaultCheckMode: "wait",
      checkWaitBounds: httpCheckWait,
      protocol: () => ({
        // The SDK's own classification of this serving unit — not a guess.
        era: ctx.era,
        // 2025-era clients MUST send this header after initialize, so when it
        // is there it is the negotiated revision. When it is not, we say
        // nothing rather than substituting a constant.
        ...(ctx.era === "modern"
          ? { version: "2026-07-28" }
          : (() => {
              const header = ctx.requestInfo?.headers.get("MCP-Protocol-Version") ?? undefined;
              return header ? { version: header } : {};
            })()),
      }),
      ...(taskEvents
        ? {
            liveOnlyFor: (agent, call) =>
              taskEvents.liveOnlyFor(
                {
                  ...eventsRequest,
                  clientExtensions: call.clientExtensions ?? [],
                  ...(bindingId ? { bindingId } : {}),
                },
                agent,
              ),
          }
        : {}),
    });

    for (const capability of capabilities) {
      const meta = TOOL_META[capability.name];
      const instrumentedCapability = requestTrace
        ? {
            ...capability,
            handler: (
              args: Record<string, unknown>,
              callOpts?: Parameters<typeof capability.handler>[1],
            ) => {
              requestTrace.mcpMethod = "tools/call";
              requestTrace.tool = capability.name;
              if (capability.name === "check_task") {
                const rawWait = args.waitMs;
                const parsedWait =
                  rawWait === undefined || rawWait === null || rawWait === ""
                    ? undefined
                    : Number(rawWait);
                requestTrace.effectiveWaitMs = resolveWaitMs(parsedWait, httpCheckWait);
              }
              return capability.handler(args, { ...callOpts, requestId: requestTrace.reqId });
            },
          }
        : capability;
      registerCapability(server, instrumentedCapability, {
        ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
        renderText: CHATGPT_TEXT[capability.name],
      });
    }

    if (WIDGET_ENABLED) {
      server.registerResource(
        "ClawConnect Task Center",
        WIDGET_URI,
        { mimeType: UI_RESOURCE_MIME_TYPE },
        async () => {
          const html = loadWidgetHtml();
          if (html === undefined)
            throw new Error("Widget resource failed to load — run_task/check_task are unaffected.");
          return { contents: [{ uri: WIDGET_URI, mimeType: UI_RESOURCE_MIME_TYPE, text: html }] };
        },
      );
    }
    return server;
  }

  // `legacy` is left at its default of 'stateless', so 2025-era requests are
  // answered from a fresh instance of the same factory. That is what lets the
  // hand-rolled legacy router be deleted without dropping the clients still
  // negotiating that era.
  const mcpHandler = createMcpHandler(createHttpMcpServer, {
    onerror: (error) => console.error("[mcp] serving error:", error),
  });

  hono.get("/", (c) => c.text("OK"));
  hono.get("/health", (c) => c.json({ ok: true }));

  // Aggregate only: this endpoint can sit behind public ingress.
  hono.get("/health/retention", (c) => {
    const usage = process.memoryUsage();
    const retained = pool.retentionStats();
    return c.json({
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      // rss is what the host sees; heapUsed vs external says whether growth is
      // JS objects (which a heap snapshot can name) or off-heap buffers (which
      // it cannot) — the distinction that decides where to look next.
      memory: {
        rssBytes: usage.rss,
        heapUsedBytes: usage.heapUsed,
        heapTotalBytes: usage.heapTotal,
        externalBytes: usage.external,
        arrayBuffersBytes: usage.arrayBuffers,
      },
      retained,
    });
  });

  async function requestListener(req: IncomingMessage, res: ServerResponse) {
    if (req.url?.startsWith("/mcp")) {
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders(req));
        res.end();
        return;
      }

      Object.entries(corsHeaders(req)).forEach(([k, v]) => res.setHeader(k, v));

      const reqUrl = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

      // Auth gate — reject /mcp requests without a valid personal token or the
      // legacy shared pass, before anything reaches the SDK.
      const caller = resolveIdentity(reqUrl, req);
      if (!caller) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32001,
              message: "Forbidden: token required via ?pass= or Authorization: Bearer",
            },
          }),
        );
        return;
      }

      const binding = eventBindingOf(req.rawHeaders);
      if (binding === null) {
        req.resume();
        res.writeHead(400, { "Content-Type": "application/json", Connection: "close" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Invalid ${EVENT_BINDING_HEADER}: send exactly one value of 16-128 characters from [A-Za-z0-9_-]`,
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && !isJsonContentType(req.headers["content-type"])) {
        res.writeHead(415, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Unsupported Media Type: expected application/json" },
          }),
        );
        return;
      }

      const reqId = randomBytes(4).toString("hex");
      const startedAt = Date.now();
      const requestTrace: RequestTrace = { reqId };
      const requestAbort = new AbortController();
      let requestAborted = false;
      let responseClosedEarly = false;
      req.once("aborted", () => {
        requestAborted = true;
        requestAbort.abort();
      });
      res.once("close", () => {
        if (!res.writableFinished) responseClosedEarly = true;
        requestAbort.abort();
      });

      const headerMethod = sanitizeMcpMethod(req.headers["mcp-method"]);
      console.log(`[mcp] req=${reqId} ${req.method} method=${headerMethod}`);

      const emitHttpTelemetry = (event: HttpTelemetryEvent) => {
        try {
          void Promise.resolve(opts.onHttpTelemetry?.(event)).catch((sinkError: unknown) => {
            console.error("[http-telemetry] sink failed:", sinkError);
          });
        } catch (sinkError: unknown) {
          console.error("[http-telemetry] sink failed:", sinkError);
        }
        if (
          !event.delivered ||
          event.tool === "check_task" ||
          event.tool === "run_task" ||
          event.tool === "cancel_task"
        ) {
          console.error(`[http-telemetry] ${JSON.stringify(event)}`);
        }
        if (event.delivered) {
          console.log(
            `[mcp] req=${event.reqId} -> ${event.status} delivered=true dur=${event.durationMs}ms`,
          );
        } else {
          console.log(
            `[mcp] req=${event.reqId} -> ${event.status} delivered=false aborted=${event.clientClosedEarly} code=${event.errorCode ?? "closed"} dur=${event.durationMs}ms`,
          );
        }
      };

      let webResponse: Response;
      try {
        const webRequest = await toWebRequest(req, undefined, { signal: requestAbort.signal });
        webResponse = await mcpHandler.fetch(webRequest, {
          authInfo: authInfoFor(caller, binding ? bindingIdOf(binding) : undefined, requestTrace),
        });
      } catch (error: unknown) {
        const errorCode =
          (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name ?? "REQUEST_ERROR";
        const explicitStatus =
          typeof (error as { status?: unknown })?.status === "number"
            ? (error as { status: number }).status
            : undefined;
        const hasExplicitHttpStatus =
          explicitStatus !== undefined && explicitStatus >= 400 && explicitStatus < 600;
        // Breaking out of `for await (chunk of req)` on a server-enforced 413
        // can emit `req` "aborted" even though the response socket is still
        // writable — only a closed response blocks sending an explicit 4xx/5xx.
        const clientClosedEarly = hasExplicitHttpStatus
          ? responseClosedEarly
          : requestAborted || responseClosedEarly;
        const status = hasExplicitHttpStatus ? explicitStatus : clientClosedEarly ? 499 : 500;
        let headersMs: number | undefined;
        let firstWriteMs: number | undefined;
        let bytesWritten = 0;
        if (!clientClosedEarly && !res.destroyed && !res.writableEnded) {
          if (hasExplicitHttpStatus) req.resume();
          const message =
            status >= 400 && status < 500 && error instanceof Error
              ? error.message
              : "Internal error";
          const rpcCode = status >= 400 && status < 500 ? -32000 : -32603;
          const bodyText = JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: rpcCode, message },
          });
          const bodyBytes = Buffer.byteLength(bodyText, "utf8");
          headersMs = Date.now() - startedAt;
          res.writeHead(status, {
            ...corsHeaders(req),
            "Content-Type": "application/json",
            ...(status === 413 ? { Connection: "close" } : {}),
          });
          firstWriteMs = Date.now() - startedAt;
          const done = finished(res, { cleanup: true }).catch(() => {});
          res.end(bodyText);
          await done;
          bytesWritten = bodyBytes;
        }
        const durationMs = Date.now() - startedAt;
        emitHttpTelemetry({
          ts: Date.now(),
          reqId,
          httpMethod: req.method ?? "UNKNOWN",
          mcpMethod: requestTrace.mcpMethod ?? headerMethod,
          ...(requestTrace.era ? { era: requestTrace.era } : {}),
          ...(requestTrace.tool ? { tool: requestTrace.tool } : {}),
          ...(requestTrace.effectiveWaitMs !== undefined
            ? { effectiveWaitMs: requestTrace.effectiveWaitMs }
            : {}),
          status,
          delivered: false,
          clientClosedEarly: hasExplicitHttpStatus
            ? responseClosedEarly
            : requestAborted || responseClosedEarly,
          writableFinished: res.writableFinished,
          ...(headersMs !== undefined ? { headersMs } : {}),
          ...(firstWriteMs !== undefined ? { firstWriteMs } : {}),
          durationMs,
          bytesWritten,
          errorCode,
        });
        return;
      }

      const headers = Object.fromEntries(webResponse.headers.entries());
      const streamMetrics: StreamResponseMetrics = { bytesWritten: 0 };
      let headersMs: number | undefined;
      let streamError: unknown;
      let clientClosedEarly = requestAborted || responseClosedEarly;
      if (!res.destroyed && !res.writableEnded) {
        headersMs = Date.now() - startedAt;
        res.writeHead(webResponse.status, { ...corsHeaders(req), ...headers });
        await streamResponseBody(webResponse.body, res, streamMetrics).catch((error: unknown) => {
          streamError = error;
        });
      } else {
        clientClosedEarly = true;
        await webResponse.body?.cancel().catch(() => {});
      }
      clientClosedEarly = clientClosedEarly || requestAborted || responseClosedEarly;
      const durationMs = Date.now() - startedAt;
      const writableFinished = res.writableFinished;
      const delivered = !streamError && writableFinished && !clientClosedEarly;
      const errorCode =
        streamError !== undefined
          ? ((streamError as NodeJS.ErrnoException)?.code ??
            (streamError as Error)?.name ??
            "STREAM_ERROR")
          : undefined;
      emitHttpTelemetry({
        ts: Date.now(),
        reqId,
        httpMethod: req.method ?? "UNKNOWN",
        mcpMethod: requestTrace.mcpMethod ?? headerMethod,
        ...(requestTrace.era ? { era: requestTrace.era } : {}),
        ...(requestTrace.tool ? { tool: requestTrace.tool } : {}),
        ...(requestTrace.effectiveWaitMs !== undefined
          ? { effectiveWaitMs: requestTrace.effectiveWaitMs }
          : {}),
        status: webResponse.status,
        delivered,
        clientClosedEarly,
        writableFinished,
        ...(headersMs !== undefined ? { headersMs } : {}),
        ...(streamMetrics.firstWriteAt !== undefined
          ? { firstWriteMs: streamMetrics.firstWriteAt - startedAt }
          : {}),
        durationMs,
        bytesWritten: streamMetrics.bytesWritten,
        ...(errorCode ? { errorCode } : {}),
      });
      return;
    }

    const url = `http://${req.headers.host ?? "localhost"}${req.url}`;
    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers as Record<string, string>,
    });
    const webRes = await hono.fetch(webReq);

    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    await streamResponseBody(webRes.body, res).catch((error: unknown) => {
      console.error("[http] response stream failed:", error);
    });
  }

  return { requestListener, pool, ...(taskEvents ? { taskEvents } : {}) };
}
