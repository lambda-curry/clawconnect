import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import {
  CodexAppServer,
  CodexHost,
  type DynamicToolCall,
  type DynamicToolResult,
  type DynamicToolSpec,
} from "./index.ts";

type Wire = { id?: number | string; method?: string; params?: Record<string, unknown> } & Record<
  string,
  unknown
>;

/** A scripted app-server on the far side of real JSONL streams. */
function fakeAppServer() {
  const toHost = new PassThrough();
  const fromHost = new PassThrough();
  let exit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => (exit = resolve));
  const received: Wire[] = [];
  const answers = new Map<number | string, (msg: Wire) => void>();
  const handlers = new Map<string, (params: Record<string, unknown>) => unknown>();
  const send = (msg: Record<string, unknown>) => toHost.write(`${JSON.stringify(msg)}\n`);
  createInterface({ input: fromHost }).on("line", (line) => {
    const msg = JSON.parse(line) as Wire;
    received.push(msg);
    if (msg.id !== undefined && msg.method !== undefined) {
      const handler = handlers.get(msg.method);
      void Promise.resolve(handler ? handler(msg.params ?? {}) : {}).then(
        (result) => send({ id: msg.id, result }),
        (err: Error) => send({ id: msg.id, error: { code: -32000, message: err.message } }),
      );
    } else if (msg.id !== undefined) {
      answers.get(msg.id)?.(msg);
    }
  });
  let nextId = 9_000;
  const ask = (method: string, params: Record<string, unknown>) =>
    new Promise<Wire>((resolve) => {
      const id = nextId++;
      answers.set(id, resolve);
      send({ id, method, params });
    });
  const notify = (method: string, params: Record<string, unknown>) => send({ method, params });
  const server = new CodexAppServer({
    input: fromHost,
    output: toHost,
    exited,
    kill: () => exit(null),
  });
  return { server, handlers, ask, notify, received };
}

const LOOKUP: DynamicToolSpec = {
  type: "function",
  name: "lookup",
  description: "Looks something up.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
};

async function hostWithTool(
  options: { experimentalApi?: boolean; tools?: DynamicToolSpec[]; turnIds?: string[] } = {},
) {
  const fake = fakeAppServer();
  let thread = 0;
  const turnIds = [...(options.turnIds ?? ["turn-1", "turn-2", "turn-3"])];
  fake.handlers.set("thread/start", () => ({ thread: { id: `thread-${++thread}` } }));
  fake.handlers.set("turn/start", () => ({ turn: { id: turnIds.shift() } }));
  await fake.server.initialize({ experimentalApi: options.experimentalApi ?? true });
  const rejected: string[] = [];
  const host = new CodexHost<string>(fake.server, {
    onToolCallRejected: (reason) => rejected.push(reason),
  });
  const calls: DynamicToolCall[] = [];
  let result: DynamicToolResult | (() => never) = { text: "found it" };
  host.onToolCall(async (call) => {
    calls.push(call);
    if (typeof result === "function") return result();
    return result;
  });
  const threadId = await host.newThread({ cwd: "/", dynamicTools: options.tools ?? [LOOKUP] });
  return {
    ...fake,
    host,
    threadId,
    calls,
    rejected,
    answerWith(next: DynamicToolResult | (() => never)) {
      result = next;
    },
    toolCall(params: Record<string, unknown>) {
      return fake.ask("item/tool/call", {
        threadId,
        callId: `call-${Math.random()}`,
        tool: "lookup",
        arguments: { q: "x" },
        ...params,
      });
    },
  };
}

describe("CodexHost dynamic tools", () => {
  it("declares tools on thread/start only after opting into the experimental API", async () => {
    const fake = fakeAppServer();
    fake.handlers.set("thread/start", () => ({ thread: { id: "thread-1" } }));
    await fake.server.initialize();
    const host = new CodexHost(fake.server);
    await expect(host.newThread({ cwd: "/", dynamicTools: [LOOKUP] })).rejects.toThrow(
      /experimentalApi/,
    );
    expect(fake.received.filter((m) => m.method === "thread/start")).toHaveLength(0);
    expect(fake.received.find((m) => m.method === "initialize")?.params?.capabilities).toBeNull();

    const opted = await hostWithTool();
    expect(opted.received.find((m) => m.method === "initialize")?.params?.capabilities).toEqual({
      experimentalApi: true,
    });
    expect(opted.received.find((m) => m.method === "thread/start")?.params?.dynamicTools).toEqual([
      LOOKUP,
    ]);
  });

  it("answers a declared tool on the thread's current turn, in each result shape", async () => {
    const h = await hostWithTool();
    await h.host.start(h.threadId, "go", { meta: "first" });

    const text = await h.toolCall({ turnId: "turn-1", callId: "c1" });
    expect(text.result).toEqual({
      contentItems: [{ type: "inputText", text: "found it" }],
      success: true,
    });
    expect(h.calls).toEqual([
      {
        threadId: h.threadId,
        turnId: "turn-1",
        callId: "c1",
        tool: "lookup",
        arguments: { q: "x" },
      },
    ]);

    h.answerWith({ structuredContent: { hits: 2 } });
    expect((await h.toolCall({ turnId: "turn-1" })).result).toEqual({
      structuredContent: { hits: 2 },
      success: true,
    });

    h.answerWith({ errorMessage: "nothing matched" });
    expect((await h.toolCall({ turnId: "turn-1" })).result).toEqual({
      errorMessage: "nothing matched",
      success: false,
    });

    h.answerWith(() => {
      throw new Error("secret internal detail");
    });
    const thrown = await h.toolCall({ turnId: "turn-1" });
    expect(thrown.result).toEqual({ errorMessage: "tool handler failed", success: false });
    expect(JSON.stringify(thrown)).not.toContain("secret internal detail");
    expect(h.rejected).toEqual([]);
  });

  it("rejects calls that are not for this host's thread, a declared tool, or the current turn", async () => {
    const h = await hostWithTool();
    await h.host.start(h.threadId, "go", { meta: "first" });

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ turnId: "turn-1", threadId: "someone-elses-thread" }, "unknown_thread"],
      [{ turnId: "turn-1", tool: "undeclared" }, "unknown_tool"],
      [{ turnId: "turn-0" }, "not_current_turn"],
      [{ turnId: 7 }, "malformed"],
    ];
    for (const [params, reason] of cases) {
      const answer = await h.toolCall(params);
      expect(answer.error).toMatchObject({
        code: -32602,
        message: `tool call rejected: ${reason}`,
      });
      expect(answer.result).toBeUndefined();
    }

    h.notify("turn/completed", {
      threadId: h.threadId,
      turn: { id: "turn-1", status: "completed" },
    });
    await until(() => h.host.isIdle(h.threadId));
    expect((await h.toolCall({ turnId: "turn-1" })).error).toMatchObject({ code: -32602 });

    expect(h.rejected).toEqual([
      "unknown_thread",
      "unknown_tool",
      "not_current_turn",
      "malformed",
      "not_current_turn",
    ]);
    expect(h.calls).toEqual([]);
  });

  /** A host whose next turn/start is answered only when the test says so. */
  async function heldStart(answer: { turn: { id: string } } | Error) {
    const h = await hostWithTool();
    let answerStart!: () => void;
    h.handlers.set(
      "turn/start",
      () =>
        new Promise((resolve, reject) => {
          answerStart = () => (answer instanceof Error ? reject(answer) : resolve(answer));
        }),
    );
    const started = h.host.start(h.threadId, "go", { meta: "first" });
    await until(() => h.received.some((m) => m.method === "turn/start"));
    return { ...h, started, answerStart: () => answerStart() };
  }

  it("a call that overtakes turn/start's answer waits for it and is served only for the confirmed turn", async () => {
    const h = await heldStart({ turn: { id: "turn-9" } });
    const matching = h.toolCall({ turnId: "turn-9", callId: "early" });
    const other = h.toolCall({ turnId: "turn-10" });
    await new Promise((r) => setTimeout(r, 50));
    // Nothing reaches the handler on the call's own say-so.
    expect(h.calls).toEqual([]);

    h.answerStart();
    expect(await h.started).toBe("turn-9");
    expect((await matching).result).toMatchObject({ success: true });
    expect((await other).error).toMatchObject({ code: -32602 });
    expect((await h.toolCall({ turnId: "turn-9" })).result).toMatchObject({ success: true });
    expect(h.calls.map((c) => c.turnId)).toEqual(["turn-9", "turn-9"]);
    expect(h.rejected).toEqual(["not_current_turn"]);
  });

  it("a call naming a turn that turn/start then contradicts never reaches the handler", async () => {
    const h = await heldStart({ turn: { id: "turn-real" } });
    const guessed = h.toolCall({ turnId: "turn-guessed" });
    h.answerStart();
    expect(await h.started).toBe("turn-real");
    expect((await guessed).error).toMatchObject({
      code: -32602,
      message: "tool call rejected: not_current_turn",
    });
    expect(h.calls).toEqual([]);
    expect(h.rejected).toEqual(["not_current_turn"]);
  });

  it("a call waiting on a turn/start that fails is rejected", async () => {
    const h = await heldStart(new Error("start refused"));
    const waiting = h.toolCall({ turnId: "turn-1" });
    h.answerStart();
    await expect(h.started).rejects.toThrow();
    expect((await waiting).error).toMatchObject({
      code: -32602,
      message: "tool call rejected: turn_start_failed",
    });
    expect(h.calls).toEqual([]);
    expect(h.host.isIdle(h.threadId)).toBe(true);
  });

  it("a turn/completed that overtakes turn/start's answer is recorded at once; the thread ends idle and serves no call for it", async () => {
    const fake = fakeAppServer();
    fake.handlers.set("thread/start", () => ({ thread: { id: "thread-1" } }));
    let answerStart!: () => void;
    fake.handlers.set(
      "turn/start",
      () => new Promise((resolve) => (answerStart = () => resolve({ turn: { id: "turn-7" } }))),
    );
    await fake.server.initialize({ experimentalApi: true });
    const events: string[] = [];
    const rejected: string[] = [];
    const host = new CodexHost<string>(fake.server, {
      onTurnStarted: (turn) => events.push(`started:${turn.turnId}:${turn.meta}`),
      onTurnCompleted: (turn, e) => events.push(`completed:${e.turnId}:${turn?.meta ?? "unattributed"}`),
      onToolCallRejected: (reason) => rejected.push(reason),
    });
    const calls: DynamicToolCall[] = [];
    host.onToolCall(async (call) => {
      calls.push(call);
      return { text: "found it" };
    });
    const threadId = await host.newThread({ cwd: "/", dynamicTools: [LOOKUP] });
    const started = host.start(threadId, "go", { meta: "first" });
    await until(() => fake.received.some((m) => m.method === "turn/start"));

    fake.notify("item/completed", { turnId: "turn-7", item: { type: "agentMessage", text: " done " } });
    fake.notify("turn/completed", { threadId, turn: { id: "turn-7", status: "completed" } });
    await until(() => host.completedTurns().length === 1);
    expect(host.completedTurns()).toEqual([
      { threadId, turnId: "turn-7", output: "done", status: "completed" },
    ]);
    // Busy until the start is answered; no hook has fired without its meta.
    expect(host.isIdle(threadId)).toBe(false);
    expect(events).toEqual([]);

    answerStart();
    expect(await started).toBe("turn-7");
    expect(host.isIdle(threadId)).toBe(true);
    expect(events).toEqual(["started:turn-7:first", "completed:turn-7:first"]);
    expect(host.turns).toHaveLength(1);

    const late = await fake.ask("item/tool/call", {
      threadId,
      turnId: "turn-7",
      callId: "late",
      tool: "lookup",
      arguments: {},
    });
    expect(late.error).toMatchObject({ code: -32602, message: "tool call rejected: not_current_turn" });
    expect(calls).toEqual([]);
    expect(rejected).toEqual(["not_current_turn"]);
  });

  it("a stale or duplicate completion for an earlier turn leaves the running turn's thread busy", async () => {
    const h = await hostWithTool();
    await h.host.start(h.threadId, "first", { meta: "a" });
    h.notify("turn/completed", { threadId: h.threadId, turn: { id: "turn-1", status: "completed" } });
    await until(() => h.host.isIdle(h.threadId));

    expect(await h.host.start(h.threadId, "second", { meta: "b" })).toBe("turn-2");
    expect(h.host.isIdle(h.threadId)).toBe(false);
    // Turn A's completion again, then a marker on the same ordered stream.
    h.notify("turn/completed", { threadId: h.threadId, turn: { id: "turn-1", status: "completed" } });
    h.notify("item/completed", { turnId: "marker", item: { type: "agentMessage", text: "seen" } });
    await until(() => h.host.outputs.has("marker"));
    expect(h.host.isIdle(h.threadId)).toBe(false);
    expect(h.host.busy.get(h.threadId)).toBe(true);
    await expect(h.host.start(h.threadId, "third", { meta: "c" })).rejects.toThrow(/busy/);
    // Turn B is still the current turn: its tool calls are served.
    expect((await h.toolCall({ turnId: "turn-2" })).result).toMatchObject({ success: true });

    h.notify("turn/completed", { threadId: h.threadId, turn: { id: "turn-2", status: "completed" } });
    await until(() => h.host.isIdle(h.threadId));
    expect(h.host.completedTurns(h.threadId).map((t) => t.turnId)).toEqual(["turn-1", "turn-2"]);
  });

  /** Turns 1 and 2 completed, then turn 3's turn/start held open with a duplicate completion for turn 1 delivered meanwhile. */
  async function duplicateDuringHeldStart(answer: { turn: { id: string } } | Error) {
    const h = await hostWithTool();
    for (const [text, turnId] of [["first", "turn-1"], ["second", "turn-2"]] as const) {
      expect(await h.host.start(h.threadId, text, { meta: text })).toBe(turnId);
      h.notify("turn/completed", { threadId: h.threadId, turn: { id: turnId, status: "completed" } });
      await until(() => h.host.isIdle(h.threadId));
    }
    expect(h.host.completedTurns(h.threadId).map((t) => t.turnId)).toEqual(["turn-1", "turn-2"]);

    let answerStart!: () => void;
    h.handlers.set(
      "turn/start",
      () =>
        new Promise((resolve, reject) => {
          answerStart = () => (answer instanceof Error ? reject(answer) : resolve(answer));
        }),
    );
    const started = h.host.start(h.threadId, "third", { meta: "third" });
    await until(() => h.received.filter((m) => m.method === "turn/start").length === 3);
    h.notify("turn/completed", { threadId: h.threadId, turn: { id: "turn-1", status: "completed" } });
    h.notify("item/completed", { turnId: "marker", item: { type: "agentMessage", text: "seen" } });
    await until(() => h.host.outputs.has("marker"));
    // Still waiting on the answer: the duplicate frees nothing.
    expect(h.host.isIdle(h.threadId)).toBe(false);
    return { ...h, started, answerStart: () => answerStart() };
  }

  it("a duplicate completion for a confirmed turn during a pending turn/start keeps that turn's history", async () => {
    const h = await duplicateDuringHeldStart({ turn: { id: "turn-3" } });
    h.answerStart();
    expect(await h.started).toBe("turn-3");
    expect(h.host.completedTurns(h.threadId).map((t) => t.turnId)).toEqual(["turn-1", "turn-2"]);
    expect(h.host.isIdle(h.threadId)).toBe(false);

    h.notify("turn/completed", { threadId: h.threadId, turn: { id: "turn-3", status: "completed" } });
    await until(() => h.host.isIdle(h.threadId));
    expect(h.host.completedTurns(h.threadId).map((t) => t.turnId)).toEqual(["turn-1", "turn-2", "turn-3"]);
    expect(h.host.turns.map((t) => [t.turnId, t.meta])).toEqual([
      ["turn-1", "first"],
      ["turn-2", "second"],
      ["turn-3", "third"],
    ]);
  });

  it("a duplicate completion for a confirmed turn during a turn/start that fails keeps that turn's history", async () => {
    const h = await duplicateDuringHeldStart(new Error("start refused"));
    h.answerStart();
    await expect(h.started).rejects.toThrow(/start refused/);
    expect(h.host.isIdle(h.threadId)).toBe(true);
    expect(h.host.completedTurns(h.threadId).map((t) => t.turnId)).toEqual(["turn-1", "turn-2"]);
    expect(h.host.turns.map((t) => t.meta)).toEqual(["first", "second"]);
  });

  it("a provisional completion that a failed turn/start cannot claim is still dropped", async () => {
    const h = await duplicateDuringHeldStart(new Error("start refused"));
    h.notify("turn/completed", { threadId: h.threadId, turn: { id: "turn-stray", status: "completed" } });
    await until(() => h.host.completedTurns().some((t) => t.turnId === "turn-stray"));
    h.answerStart();
    await expect(h.started).rejects.toThrow(/start refused/);
    expect(h.host.completedTurns(h.threadId).map((t) => t.turnId)).toEqual(["turn-1", "turn-2"]);
  });

  it("refuses a call with no handler, and every other server request", async () => {
    const fake = fakeAppServer();
    fake.handlers.set("thread/start", () => ({ thread: { id: "thread-1" } }));
    fake.handlers.set("turn/start", () => ({ turn: { id: "turn-1" } }));
    await fake.server.initialize({ experimentalApi: true });
    const rejected: string[] = [];
    const host = new CodexHost(fake.server, { onToolCallRejected: (r) => rejected.push(r) });
    const threadId = await host.newThread({ cwd: "/", dynamicTools: [LOOKUP] });
    await host.startTurn(threadId, "go", "msg-1");

    const noHandler = await fake.ask("item/tool/call", {
      threadId,
      turnId: "turn-1",
      callId: "c1",
      tool: "lookup",
      arguments: {},
    });
    expect(noHandler.error).toMatchObject({ code: -32602 });
    expect(rejected).toEqual(["no_handler"]);

    const approval = await fake.ask("item/commandExecution/requestApproval", { threadId });
    expect(approval.error).toMatchObject({ code: -32601 });
  });

  it("a thread started without tools accepts no tool call", async () => {
    const h = await hostWithTool({ tools: [] });
    await h.host.start(h.threadId, "go", { meta: "first" });
    expect((await h.toolCall({ turnId: "turn-1" })).error).toMatchObject({ code: -32602 });
    expect(h.rejected).toEqual(["unknown_tool"]);
    expect(h.received.find((m) => m.method === "thread/start")?.params).not.toHaveProperty(
      "dynamicTools",
    );
  });
});

async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
