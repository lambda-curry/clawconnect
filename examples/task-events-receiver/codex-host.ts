import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { HostHistory, HostPort, HostTurn } from "./receiver.ts";

/**
 * A Codex `app-server` host for the receiver: the persistent JSON-RPC
 * transport (JSONL over stdio), and a turn/idle/history adapter that
 * implements the receiver's HostPort over it.
 *
 * Optionally a thread can be started with `dynamicTools`, which the
 * app-server calls back through the `item/tool/call` server request. That
 * callback is the ONLY server request this host answers: every other one
 * (approvals, elicitation, user input, auth refresh) is rejected, and a tool
 * call is validated — known thread, that thread's current turn, a tool the
 * thread declared — before the caller's handler ever sees it. A call that
 * overtakes its turn's `turn/start` answer waits for that answer and is
 * served only if the confirmed turn id is the one it named and that turn is
 * still running; a turn's id is never taken from the call itself.
 */

export interface IsolatedCodexOptions {
  model: string;
  reasoningEffort?: string;
  /** An OpenAI-compatible base URL to use instead of the account login. */
  baseUrl?: string;
  /** Where to copy auth.json from when no baseUrl is given (default: the user's codex home). */
  authSource?: string;
}

export interface IsolatedCodexHome {
  home: string;
  workdir: string;
  authHashBefore?: string;
  authChanged(): boolean;
  close(): void;
}

export const ISOLATED_OFF_FEATURES = [
  "apps",
  "plugins",
  "remote_plugin",
  "tool_suggest",
  "shell_tool",
  "unified_exec",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "image_generation",
  "hooks",
  "goals",
  "daemon_auto_start",
  "external_agent_memory_import",
  "skill_mcp_dependency_install",
  "realtime_conversation",
];

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * A throwaway CODEX_HOME. The caller's own codex home is only ever READ — one
 * auth.json is copied out (0600) and the copy is deleted in close(). The
 * isolated config turns off everything that could reach beyond one reply:
 * no MCP servers, no web search, no approvals, a read-only sandbox, and an
 * empty working directory.
 */
export function createIsolatedCodexHome(options: IsolatedCodexOptions): IsolatedCodexHome {
  const home = mkdtempSync(join(tmpdir(), "codex-host-home-"));
  const workdir = mkdtempSync(join(tmpdir(), "codex-host-cwd-"));
  let authHashBefore: string | undefined;
  const lines = [
    `model = ${JSON.stringify(options.model)}`,
    `model_reasoning_effort = ${JSON.stringify(options.reasoningEffort ?? "low")}`,
    `approval_policy = "never"`,
    `sandbox_mode = "read-only"`,
    `web_search = "disabled"`,
    `cli_auth_credentials_store = "file"`,
    `check_for_update_on_startup = false`,
  ];
  if (options.baseUrl) {
    lines.push(
      `model_provider = "isolated-local"`,
      `[model_providers.isolated-local]`,
      `name = "isolated-local"`,
      `base_url = ${JSON.stringify(options.baseUrl)}`,
      `wire_api = "chat"`,
    );
  } else {
    const source = join(options.authSource ?? join(homedir(), ".codex"), "auth.json");
    if (!existsSync(source)) throw new Error("no codex auth.json to copy; pass baseUrl instead");
    const target = join(home, "auth.json");
    copyFileSync(source, target);
    chmodSync(target, 0o600);
    authHashBefore = sha256(target);
  }
  // Built-in features that reach past one plain reply: the ChatGPT apps
  // connector runtime (an MCP server that starts even with none configured),
  // plugins, shell and browser/computer use, sub-agents, and the daemon.
  lines.push(
    `[features]`,
    ...ISOLATED_OFF_FEATURES.map((feature) => `${feature} = false`),
    `[agents]`,
    `enabled = false`,
  );
  writeFileSync(join(home, "config.toml"), `${lines.join("\n")}\n`, { mode: 0o600 });
  return {
    home,
    workdir,
    authHashBefore,
    authChanged: () =>
      authHashBefore !== undefined &&
      existsSync(join(home, "auth.json")) &&
      sha256(join(home, "auth.json")) !== authHashBefore,
    close: () => {
      rmSync(home, { recursive: true, force: true });
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
export type CodexNotification = { method: string; params: Record<string, unknown> };
export type CodexServerRequest = {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
};
/** A server request's answer: a result, or a JSON-RPC error. */
export type CodexServerReply = { result: unknown } | { error: { code: number; message: string } };

/** One JSON-RPC request written to the app-server's stdin, recorded before any answer. */
export interface WireAttempt {
  at: number;
  method: string;
  /** Who asked: lets a caller attribute turn starts and history reads. */
  tag?: string;
}

/** The byte streams of one app-server process (or a test double speaking the same JSONL). */
export interface CodexStreams {
  input: Writable;
  output: Readable;
  errors?: Readable;
  exited: Promise<number | null>;
  kill?(signal: NodeJS.Signals): void;
}

/** Bound on one history read: pages of HISTORY_PAGE turns, at most HISTORY_MAX_PAGES of them. */
const HISTORY_PAGE = 50;
const HISTORY_MAX_PAGES = 10;

const METHOD_NOT_FOUND = -32601;

/** A minimal JSON-RPC (JSONL over stdio) client for `codex app-server`. */
export class CodexAppServer {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(n: CodexNotification) => void>();
  private requestHandler?: (request: CodexServerRequest) => Promise<CodexServerReply>;
  readonly stderrTail: string[] = [];
  readonly exited: Promise<number | null>;
  /** Every request attempted on the wire, in order. */
  readonly wire: WireAttempt[] = [];
  /** Whether initialize() opted into the experimental API (required for dynamic tools). */
  experimentalApi = false;

  /** Spawns `codex app-server` in an isolated home. */
  static spawn(isolated: IsolatedCodexHome, command = "codex"): CodexAppServer {
    const child = spawn(command, ["app-server"], {
      cwd: isolated.workdir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: isolated.home,
        CODEX_HOME: isolated.home,
        RUST_LOG: "error",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    return new CodexAppServer({
      input: child.stdin,
      output: child.stdout,
      errors: child.stderr,
      exited,
      kill: (signal) => child.kill(signal),
    });
  }

  private readonly streams: CodexStreams;
  private closedError?: Error;

  constructor(streams: CodexStreams) {
    this.streams = streams;
    const onStreamError = (err: unknown) => {
      const error =
        err instanceof Error ? err : new Error(`codex transport error: ${String(err)}`);
      this.failTransport(error);
    };
    streams.input.on("error", onStreamError);
    streams.output.on("error", onStreamError);
    streams.errors?.on("error", onStreamError);
    this.exited = streams.exited.then((code) => {
      this.failTransport(new Error("codex app-server exited"));
      return code;
    });
    createInterface({ input: streams.output })
      .on("error", onStreamError)
      .on("line", (line) => this.onLine(line));
    if (streams.errors) {
      createInterface({ input: streams.errors })
        .on("error", onStreamError)
        .on("line", (line) => {
          this.stderrTail.push(line);
          if (this.stderrTail.length > 40) this.stderrTail.shift();
        });
    }
  }

  private failTransport(failure: Error): void {
    if (!this.closedError) this.closedError = failure;
    if (this.pending.size === 0) return;
    const error = this.closedError;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  private write(message: Record<string, unknown>): boolean {
    if (this.closedError || this.streams.input.destroyed || this.streams.input.writableEnded) {
      return false;
    }
    try {
      this.streams.input.write(`${JSON.stringify(message)}\n`, (err) => {
        if (err) this.failTransport(err);
      });
      return true;
    } catch (err) {
      this.failTransport(
        err instanceof Error ? err : new Error(`codex write failed: ${String(err)}`),
      );
      return false;
    }
  }

  private onLine(line: string) {
    let msg: {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: unknown;
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) p.reject(new Error(`codex ${JSON.stringify(msg.error)}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method !== undefined) {
      const request = {
        id: msg.id,
        method: msg.method,
        params: (msg.params ?? {}) as Record<string, unknown>,
      };
      const handler = this.requestHandler;
      const reply: Promise<CodexServerReply> = handler
        ? handler(request).catch(() => ({
            error: { code: -32603, message: "request handler failed" },
          }))
        : Promise.resolve({
            error: { code: METHOD_NOT_FOUND, message: "not supported by this host" },
          });
      void reply.then((answer) => this.write({ id: msg.id, ...answer }));
      return;
    }
    if (msg.method) {
      const n = { method: msg.method, params: (msg.params ?? {}) as Record<string, unknown> };
      for (const l of this.listeners) l(n);
    }
  }

  /** Answers server→client requests. Unset, every one is rejected with -32601. */
  onServerRequest(handler: (request: CodexServerRequest) => Promise<CodexServerReply>): void {
    this.requestHandler = handler;
  }

  request<T = Record<string, unknown>>(
    method: string,
    params: unknown,
    timeoutMs = 120_000,
    tag?: string,
  ): Promise<T> {
    const id = this.nextId++;
    this.wire.push({ at: Date.now(), method, ...(tag ? { tag } : {}) });
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      if (!this.write({ id, method, params })) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(this.closedError ?? new Error("codex app-server transport closed"));
      }
    });
  }

  /**
   * The thread's persisted history, oldest first, every item loaded. Bounded:
   * a thread with more than HISTORY_MAX_PAGES pages is reported incomplete
   * rather than read further. Each page is one recorded wire attempt.
   */
  async readHistory(threadId: string, tag?: string): Promise<HostHistory> {
    const turns: HostTurn[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const res: {
        data: Array<{
          id: string;
          status: HostTurn["status"];
          items: Array<Record<string, unknown>>;
        }>;
        nextCursor: string | null;
      } = await this.request(
        "thread/turns/list",
        {
          threadId,
          itemsView: "full",
          sortDirection: "asc",
          limit: HISTORY_PAGE,
          ...(cursor ? { cursor } : {}),
        },
        30_000,
        tag,
      );
      for (const turn of res.data) {
        const userMessages = turn.items
          .filter((item) => item.type === "userMessage")
          .map((item) => ({
            clientId: typeof item.clientId === "string" ? item.clientId : null,
            text: ((item.content as Array<{ type?: string; text?: string }> | undefined) ?? [])
              .filter((c) => c.type === "text" && typeof c.text === "string")
              .map((c) => c.text)
              .join(""),
          }));
        const replies = turn.items.filter(
          (item) => item.type === "agentMessage" && typeof item.text === "string",
        );
        const last = replies.at(-1)?.text as string | undefined;
        turns.push({
          turnId: turn.id,
          status: turn.status,
          userMessages,
          output: last?.trim() ?? null,
        });
      }
      cursor = res.nextCursor;
      if (!cursor) return { turns, complete: true };
    }
    return { turns, complete: false };
  }

  notify(method: string, params?: unknown) {
    this.write({ method, ...(params ? { params } : {}) });
  }

  onNotification(listener: (n: CodexNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** `experimentalApi` is required to start threads with dynamic tools. */
  async initialize(
    options: { clientName?: string; experimentalApi?: boolean } = {},
  ): Promise<void> {
    await this.request("initialize", {
      clientInfo: {
        name: options.clientName ?? "task-events-receiver",
        title: "task events receiver",
        version: "0.0.0",
      },
      capabilities: options.experimentalApi ? { experimentalApi: true } : null,
    });
    this.experimentalApi = options.experimentalApi === true;
    this.notify("initialized");
  }

  async close(): Promise<void> {
    if (!this.streams.input.destroyed && !this.streams.input.writableEnded) {
      try {
        this.streams.input.end();
      } catch {
        // Ignore teardown errors when the peer already closed stdin.
      }
    }
    const killer = setTimeout(() => this.streams.kill?.("SIGKILL"), 3_000);
    this.streams.kill?.("SIGTERM");
    await this.exited;
    clearTimeout(killer);
  }
}

/** A dynamic tool as `thread/start` declares it. */
export interface DynamicToolSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  deferLoading?: boolean;
}

/** A validated `item/tool/call`: the thread and turn are this host's, the tool is one the thread declared. */
export interface DynamicToolCall {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: unknown;
}

/** What a tool handler returns: text, structured content, or a failure message for the model. */
export type DynamicToolResult =
  | { text: string }
  | { structuredContent: unknown }
  | { errorMessage: string };

export type DynamicToolHandler = (call: DynamicToolCall) => Promise<DynamicToolResult>;

/** One turn this host started (`meta` is the caller's own label for it). */
export interface CodexHostTurn<M> {
  threadId: string;
  turnId: string;
  meta: M;
  startedAt: number;
  completedAt?: number;
  output?: string;
  status?: string;
}

export interface CodexHostHooks<M> {
  onTurnAttempted?(threadId: string, meta: M): void;
  onTurnStarted?(turn: CodexHostTurn<M>): void;
  onTurnStartFailed?(threadId: string, meta: M, error: Error): void;
  /**
   * After the host recorded a turn's end. The thread is idle only when that
   * was its running turn: a stale or duplicate completion for another turn
   * leaves a running turn's thread busy (read `isIdle`).
   */
  onTurnCompleted?(
    turn: CodexHostTurn<M> | undefined,
    event: { threadId: string; turnId: string; output: string; status: string },
  ): void;
  /** A tool call that failed validation, with the rule it broke. Never reaches the handler. */
  onToolCallRejected?(reason: string, params: Record<string, unknown>): void;
}

interface ThreadState {
  tools: ReadonlySet<string>;
}

/** A `turn/start` sent and not yet answered, on one thread. */
interface PendingStart {
  /** Settles with the turn id `turn/start` confirmed, or undefined when it failed. */
  confirmed: Promise<string | undefined>;
  /**
   * `turn/completed` notifications for turns first seen while this start was
   * pending, held for attribution once the answer names this start's turn.
   */
  early: Array<{ threadId: string; turnId: string; output: string; status: string }>;
  /**
   * The turn ids this pending start recorded provisionally — the only
   * records its resolution may drop. A turn recorded before it is history,
   * never this start's to forget.
   */
  provisional: Set<string>;
}

/**
 * The receiver's HostPort over one Codex app-server: owns threads it starts,
 * tracks which are busy, records each turn's last agent message, and answers
 * dynamic tool calls for its own threads' current turns.
 */
export class CodexHost<M = undefined> implements HostPort {
  readonly busy = new Map<string, boolean>();
  readonly outputs = new Map<string, string>();
  readonly turns: Array<CodexHostTurn<M>> = [];
  private readonly threads = new Map<string, ThreadState>();
  /** Threads with a `turn/start` in flight. */
  private readonly starting = new Map<string, PendingStart>();
  /**
   * Each thread's confirmed, still-running turn: the only completion that
   * makes the thread idle, and the only turn a tool call is served for.
   */
  private readonly running = new Map<string, string>();
  private toolHandler?: DynamicToolHandler;

  readonly server: CodexAppServer;
  private readonly hooks: CodexHostHooks<M>;

  constructor(server: CodexAppServer, hooks: CodexHostHooks<M> = {}) {
    this.server = server;
    this.hooks = hooks;
    server.onServerRequest((request) => this.onServerRequest(request));
    server.onNotification((n) => this.onNotification(n));
  }

  /** The one server request this host answers. */
  onToolCall(handler: DynamicToolHandler): void {
    this.toolHandler = handler;
  }

  async newThread(
    params: { cwd: string; ephemeral?: boolean; dynamicTools?: DynamicToolSpec[] } & Record<
      string,
      unknown
    >,
  ): Promise<string> {
    const { dynamicTools, ...rest } = params;
    if (dynamicTools?.length && !this.server.experimentalApi) {
      throw new Error("dynamic tools need initialize({ experimentalApi: true })");
    }
    const res = await this.server.request<{ thread: { id: string } }>("thread/start", {
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: false,
      ...rest,
      ...(dynamicTools?.length ? { dynamicTools } : {}),
    });
    this.threads.set(res.thread.id, {
      tools: new Set((dynamicTools ?? []).map((tool) => tool.name)),
    });
    return res.thread.id;
  }

  /** Idle: no turn running and no `turn/start` awaiting its answer. */
  isIdle(threadId: string): boolean {
    return this.busy.get(threadId) !== true && !this.starting.has(threadId);
  }

  /** Completed turns on one thread, or on every thread. */
  completedTurns(
    threadId?: string,
  ): Array<{ threadId: string; turnId: string; output: string; status: string }> {
    return this.turns
      .filter(
        (t) => (threadId === undefined || t.threadId === threadId) && t.completedAt !== undefined,
      )
      .map((t) => ({
        threadId: t.threadId,
        turnId: t.turnId,
        output: t.output ?? "",
        status: t.status ?? "unknown",
      }));
  }

  readHistory(threadId: string, tag?: string): Promise<HostHistory> {
    return this.server.readHistory(threadId, tag);
  }

  /** HostPort: start a turn; the thread is busy from the moment it is asked. */
  async startTurn(
    threadId: string,
    text: string,
    clientMessageId: string,
  ): Promise<{ turnId: string }> {
    return { turnId: await this.start(threadId, text, { clientMessageId, meta: undefined as M }) };
  }

  async start(
    threadId: string,
    text: string,
    options: { meta: M; clientMessageId?: string; tag?: string; effort?: string },
  ): Promise<string> {
    if (!this.isIdle(threadId)) throw new Error("thread busy");
    this.busy.set(threadId, true);
    this.running.delete(threadId);
    let confirm!: (turnId: string | undefined) => void;
    const pending: PendingStart = {
      confirmed: new Promise((resolve) => (confirm = resolve)),
      early: [],
      provisional: new Set(),
    };
    this.starting.set(threadId, pending);
    this.hooks.onTurnAttempted?.(threadId, options.meta);
    let turnId: string;
    try {
      const res = await this.server.request<{ turn: { id: string } }>(
        "turn/start",
        {
          threadId,
          input: [{ type: "text", text, text_elements: [] }],
          effort: options.effort ?? "low",
          ...(options.clientMessageId ? { clientUserMessageId: options.clientMessageId } : {}),
        },
        120_000,
        options.tag,
      );
      turnId = String(res.turn.id);
    } catch (err) {
      this.starting.delete(threadId);
      this.busy.set(threadId, false);
      confirm(undefined);
      this.hooks.onTurnStartFailed?.(threadId, options.meta, err as Error);
      // Completions first seen meanwhile cannot be this start's: drop their
      // provisional records and report them unattributed.
      for (const turnId of pending.provisional) this.forget(turnId);
      for (const event of pending.early) this.hooks.onTurnCompleted?.(undefined, event);
      throw err;
    }
    // A completion for this turn may have overtaken the answer: then it is
    // recorded already, the thread stays idle, and no tool call is served for it.
    const finished = pending.early.some((event) => event.turnId === turnId);
    const turn: CodexHostTurn<M> = {
      threadId,
      turnId,
      meta: options.meta,
      startedAt: Date.now(),
    };
    const early = this.turns.find((t) => t.turnId === turnId);
    if (early) early.meta = options.meta;
    else this.turns.push(turn);
    if (!finished) this.running.set(threadId, turnId);
    this.busy.set(threadId, !finished);
    this.starting.delete(threadId);
    confirm(turnId);
    this.hooks.onTurnStarted?.(early ?? turn);
    for (const provisional of pending.provisional) {
      if (provisional !== turnId) this.forget(provisional);
    }
    for (const event of pending.early) {
      const ours = event.turnId === turnId;
      this.hooks.onTurnCompleted?.(ours ? (early ?? turn) : undefined, event);
    }
    return turnId;
  }

  /** Drops a recorded turn that turned out not to be one this host started. */
  private forget(turnId: string): void {
    const index = this.turns.findIndex((t) => t.turnId === turnId);
    if (index >= 0) this.turns.splice(index, 1);
  }

  private onNotification(n: CodexNotification): void {
    if (n.method === "item/completed") {
      const item = n.params.item as { type?: string; text?: string } | undefined;
      if (item?.type === "agentMessage" && typeof item.text === "string") {
        this.outputs.set(String(n.params.turnId), item.text.trim());
      }
      return;
    }
    if (n.method !== "turn/completed") return;
    const threadId = String(n.params.threadId);
    const completed = n.params.turn as { id: string; status?: string };
    const turnId = String(completed.id);
    const status = String(completed.status ?? "unknown");
    const output = this.outputs.get(turnId) ?? "";
    const event = { threadId, turnId, output, status };
    const pending = this.starting.get(threadId);
    let turn = this.turns.find((t) => t.turnId === turnId);
    if (!turn && pending) {
      // Overtook its own turn/start answer: record the end now (completedTurns()
      // must see it), and attribute it once the answer names the turn.
      turn = { threadId, turnId, meta: undefined as M, startedAt: Date.now() };
      this.turns.push(turn);
      pending.provisional.add(turnId);
    }
    if (turn) {
      turn.completedAt = Date.now();
      turn.output = output;
      turn.status = status;
    }
    if (pending) {
      // The thread stays busy until the answer settles either way.
      if (pending.provisional.has(turnId)) {
        // Possibly this start's own turn: the hook fires once the answer names it.
        pending.early.push(event);
      } else {
        // A late or repeated completion for a turn recorded before this start:
        // history, not a candidate for this start's turn.
        this.hooks.onTurnCompleted?.(turn, event);
      }
      return;
    }
    // Only the running turn's own end frees the thread. A late or repeated
    // completion for an earlier turn says nothing about the one running now.
    const current = this.running.get(threadId);
    if (current === undefined || current === turnId) {
      this.running.delete(threadId);
      this.busy.set(threadId, false);
    }
    this.hooks.onTurnCompleted?.(turn, event);
  }

  private async onServerRequest(request: CodexServerRequest): Promise<CodexServerReply> {
    if (request.method !== "item/tool/call") {
      return {
        error: {
          code: METHOD_NOT_FOUND,
          message: `${request.method} is not supported by this host`,
        },
      };
    }
    const reject = (reason: string): CodexServerReply => {
      this.hooks.onToolCallRejected?.(reason, request.params);
      return { error: { code: -32602, message: `tool call rejected: ${reason}` } };
    };
    const { threadId, turnId, callId, tool } = request.params;
    if (
      typeof threadId !== "string" ||
      typeof turnId !== "string" ||
      typeof callId !== "string" ||
      typeof tool !== "string"
    ) {
      return reject("malformed");
    }
    const thread = this.threads.get(threadId);
    if (!thread) return reject("unknown_thread");
    if (!thread.tools.has(tool)) return reject("unknown_tool");
    // The call can overtake turn/start's answer. Never serve it on its own
    // say-so: wait for the confirmed turn id, then require exactly that turn.
    const pending = this.starting.get(threadId);
    if (pending && (await pending.confirmed) === undefined) return reject("turn_start_failed");
    // Only a confirmed turn that has not ended is active.
    if (this.running.get(threadId) !== turnId) return reject("not_current_turn");
    if (!this.toolHandler) return reject("no_handler");
    const call: DynamicToolCall = {
      threadId,
      turnId,
      callId,
      tool,
      arguments: request.params.arguments,
    };
    try {
      const result = await this.toolHandler(call);
      if ("errorMessage" in result)
        return { result: { errorMessage: result.errorMessage, success: false } };
      if ("structuredContent" in result)
        return { result: { structuredContent: result.structuredContent, success: true } };
      return {
        result: { contentItems: [{ type: "inputText", text: result.text }], success: true },
      };
    } catch {
      return { result: { errorMessage: "tool handler failed", success: false } };
    }
  }
}
