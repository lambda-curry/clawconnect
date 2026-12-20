import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/**
 * A real idle agent for the events pilot: `codex app-server --stdio` in a
 * throwaway CODEX_HOME. The caller's own codex home is only ever READ — one
 * auth.json is copied out (0600) and the copy is deleted in close(). The
 * isolated config turns off everything that could reach beyond one reply:
 * no MCP servers, no web search, no approvals, a read-only sandbox, and an
 * empty working directory.
 */

export interface IsolatedCodexOptions {
  model: string;
  reasoningEffort?: string;
  /** An OpenAI-compatible base URL to use instead of the account login. */
  baseUrl?: string;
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

export function createIsolatedCodexHome(options: IsolatedCodexOptions): IsolatedCodexHome {
  const home = mkdtempSync(join(tmpdir(), "events-pilot-codex-home-"));
  const workdir = mkdtempSync(join(tmpdir(), "events-pilot-codex-cwd-"));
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
      `model_provider = "pilot-local"`,
      `[model_providers.pilot-local]`,
      `name = "pilot-local"`,
      `base_url = ${JSON.stringify(options.baseUrl)}`,
      `wire_api = "chat"`,
    );
  } else {
    const source = join(process.env.CODEX_HOME_SOURCE ?? join(homedir(), ".codex"), "auth.json");
    if (!existsSync(source)) throw new Error("no codex auth.json to copy; set PILOT_LOCAL_BASE_URL");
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

/** One JSON-RPC request written to the app-server's stdin, recorded before any answer. */
export interface WireAttempt {
  at: number;
  method: string;
  /** Who asked: lets the pilot attribute turn/start and history reads to a scenario and pass. */
  tag?: string;
}

/** One turn as the app-server's persisted history reports it (thread/turns/list, itemsView "full"). */
export interface CodexHistoryTurn {
  turnId: string;
  status: "completed" | "inProgress" | "failed" | "interrupted";
  userMessages: Array<{ clientId: string | null; text: string }>;
  output: string | null;
}

/** Bound on one history read: pages of HISTORY_PAGE turns, at most HISTORY_MAX_PAGES of them. */
const HISTORY_PAGE = 50;
const HISTORY_MAX_PAGES = 10;

/** A minimal JSON-RPC (JSONL over stdio) client for `codex app-server`. */
export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(n: CodexNotification) => void>();
  readonly stderrTail: string[] = [];
  readonly exited: Promise<number | null>;
  /** Every request attempted on the wire, in order — the host boundary of the zero-poll proof. */
  readonly wire: WireAttempt[] = [];

  constructor(isolated: IsolatedCodexHome) {
    this.child = spawn("codex", ["app-server"], {
      cwd: isolated.workdir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: isolated.home,
        CODEX_HOME: isolated.home,
        RUST_LOG: "error",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) => {
      let settled = false;
      const done = (code: number | null, err?: Error) => {
        if (settled) return;
        settled = true;
        const failure = err ?? new Error("codex app-server exited");
        for (const p of this.pending.values()) p.reject(failure);
        this.pending.clear();
        resolve(code);
      };
      this.child.once("exit", (code) => done(code));
      this.child.once("error", (err) => done(null, err));
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.onLine(line));
    createInterface({ input: this.child.stderr }).on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });
  }

  private onLine(line: string) {
    let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`codex ${JSON.stringify(msg.error)}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method !== undefined) {
      // A server→client request (approval, elicitation). The isolated config
      // means none should arrive; decline anything that does.
      this.child.stdin.write(
        `${JSON.stringify({ id: msg.id, error: { code: -32601, message: "not supported by pilot" } })}\n`,
      );
      return;
    }
    if (msg.method) {
      const n = { method: msg.method, params: (msg.params ?? {}) as Record<string, unknown> };
      for (const l of this.listeners) l(n);
    }
  }

  request<T = Record<string, unknown>>(
    method: string,
    params: unknown,
    timeoutMs = 120_000,
    tag?: string,
  ): Promise<T> {
    const id = this.nextId++;
    this.wire.push({ at: Date.now(), method, ...(tag ? { tag } : {}) });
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
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  /**
   * The thread's persisted history, oldest first, every item loaded. Bounded:
   * a thread with more than HISTORY_MAX_PAGES pages is reported incomplete
   * rather than read further. Each page is one recorded wire attempt.
   */
  async readHistory(threadId: string, tag?: string): Promise<{ turns: CodexHistoryTurn[]; complete: boolean }> {
    const turns: CodexHistoryTurn[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const res: {
        data: Array<{ id: string; status: CodexHistoryTurn["status"]; items: Array<Record<string, unknown>> }>;
        nextCursor: string | null;
      } = await this.request(
        "thread/turns/list",
        { threadId, itemsView: "full", sortDirection: "asc", limit: HISTORY_PAGE, ...(cursor ? { cursor } : {}) },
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
        const replies = turn.items.filter((item) => item.type === "agentMessage" && typeof item.text === "string");
        const last = replies.at(-1)?.text as string | undefined;
        turns.push({ turnId: turn.id, status: turn.status, userMessages, output: last?.trim() ?? null });
      }
      cursor = res.nextCursor;
      if (!cursor) return { turns, complete: true };
    }
    return { turns, complete: false };
  }

  notify(method: string, params?: unknown) {
    this.child.stdin.write(`${JSON.stringify({ method, ...(params ? { params } : {}) })}\n`);
  }

  onNotification(listener: (n: CodexNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "events-pilot", title: "events pilot", version: "0.0.0" },
      capabilities: null,
    });
    this.notify("initialized");
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const killer = setTimeout(() => this.child.kill("SIGKILL"), 3_000);
    this.child.kill("SIGTERM");
    await this.exited;
    clearTimeout(killer);
  }
}
