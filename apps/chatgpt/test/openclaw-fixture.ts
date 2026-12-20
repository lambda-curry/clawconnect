import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

/**
 * An in-process stand-in for the OpenClaw gateway's WebSocket protocol, for
 * driving the REAL OpenClawGateway/SessionManager/GatewayPool stack.
 *
 * It completes the device handshake, answers `chat.send` with a runId, and
 * sends a correlated `chat` final only when the test says so — it never
 * touches ClawConnect's job state. Every RPC that reaches it is recorded, so
 * this is also one independent boundary of the zero-poll proof: a
 * `chat.history` read, a transcript subscription, or any other request is
 * visible here whichever code path made it.
 */

export interface FixtureRun {
  runId: string;
  sessionKey: string;
  socket: WebSocket;
  sendFrameId: string;
  acked: boolean;
  finalSent: boolean;
}

/** How a fresh `chat.send` is answered. */
export type SendPlan =
  /** Ack now; the test releases the final later. */
  | { kind: "manual" }
  /** The final frame goes out BEFORE the chat.send acknowledgement. */
  | { kind: "final-before-ack"; text: string }
  /** Ack, then the final on the very next tick. */
  | { kind: "final-after-ack"; text: string };

export interface RpcRecord {
  at: number;
  method: string;
}

export interface OpenClawFixture {
  url: string;
  rpcs: RpcRecord[];
  runs: FixtureRun[];
  /** Next chat.send's plan; resets to manual after use. */
  planNextSend(plan: SendPlan): void;
  /** Resolves with the next run once its chat.send has arrived. */
  nextRun(): Promise<FixtureRun>;
  releaseFinal(run: FixtureRun, text: string): void;
  /** Drops every gateway socket (the client reconnects on its own). */
  dropConnections(): void;
  close(): Promise<void>;
}

const chatFrame = (run: FixtureRun, state: "final" | "delta", text: string) =>
  JSON.stringify({
    type: "event",
    event: "chat",
    payload: {
      runId: run.runId,
      sessionKey: run.sessionKey,
      state,
      message: { content: [{ type: "text", text }] },
    },
  });

export async function startOpenClawFixture(
  options: {
    /** Called as each run's `chat` final goes out, before the frame is written. */
    onFinal?: (run: FixtureRun) => void;
  } = {},
): Promise<OpenClawFixture> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const rpcs: RpcRecord[] = [];
  const runs: FixtureRun[] = [];
  const waiters: Array<(run: FixtureRun) => void> = [];
  let plan: SendPlan = { kind: "manual" };
  let runSeq = 0;

  const ack = (run: FixtureRun) => {
    run.acked = true;
    run.socket.send(
      JSON.stringify({
        type: "res",
        id: run.sendFrameId,
        ok: true,
        payload: { runId: run.runId, status: "started" },
      }),
    );
  };
  const final = (run: FixtureRun, text: string) => {
    if (run.finalSent) return;
    run.finalSent = true;
    options.onFinal?.(run);
    run.socket.send(chatFrame(run, "final", text));
  };

  wss.on("connection", (socket) => {
    socket.send(
      JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "fixture" } }),
    );
    socket.on("message", (raw: Buffer) => {
      const frame = JSON.parse(raw.toString()) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (!frame.method) return;
      rpcs.push({ at: Date.now(), method: frame.method });
      if (frame.method === "connect") {
        socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: { protocol: 4 } }));
        return;
      }
      if (frame.method === "chat.send") {
        const run: FixtureRun = {
          runId: `run-${++runSeq}`,
          sessionKey: typeof frame.params?.sessionKey === "string" ? frame.params.sessionKey : "",
          socket,
          sendFrameId: String(frame.id),
          acked: false,
          finalSent: false,
        };
        runs.push(run);
        const current = plan;
        plan = { kind: "manual" };
        if (current.kind === "final-before-ack") {
          final(run, current.text);
          ack(run);
        } else if (current.kind === "final-after-ack") {
          ack(run);
          setImmediate(() => final(run, current.text));
        } else {
          ack(run);
        }
        waiters.splice(0).forEach((resolve) => resolve(run));
        return;
      }
      // Anything else — chat.history, a transcript subscription, chat.abort —
      // is recorded above and answered as an empty success, so a stray read
      // cannot hang the code under test; it can only show up in `rpcs`.
      const payload =
        frame.method === "chat.history" ? { messages: [], hasMore: false } : { ok: true };
      socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload }));
    });
  });

  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    rpcs,
    runs,
    planNextSend: (next) => {
      plan = next;
    },
    nextRun: () => new Promise((resolve) => waiters.push(resolve)),
    releaseFinal: final,
    dropConnections: () => wss.clients.forEach((c) => c.terminate()),
    close: () =>
      new Promise<void>((resolve) => {
        wss.clients.forEach((c) => c.terminate());
        wss.close(() => resolve());
      }),
  };
}
