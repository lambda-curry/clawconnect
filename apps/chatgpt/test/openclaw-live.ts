import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { RpcRecord } from "./openclaw-fixture.ts";

/**
 * The live half of the events pilot: a REAL OpenClaw gateway, reached only
 * through a transparent loopback WebSocket proxy that is the gateway boundary
 * of the zero-poll proof.
 *
 * The proxy forwards every frame unchanged, in both directions. It parses a
 * transient COPY of each frame to record allowlisted metadata only — the RPC
 * method, whether a chat.send was acknowledged, hashed run/session
 * correlation, and the KEY SHAPE of each run's final frame — never text,
 * params, tokens, or prompts. The one intervention it can make is to delay
 * forwarding an authentic `chat` final until the pilot releases it (to fix an
 * ordering the scenario needs), and every such delay is recorded. It never
 * fabricates, edits, or drops a frame.
 *
 * Everything about the live gateway comes from runtime environment variables;
 * nothing private is written to the repository:
 *
 *   PILOT_GATEWAY_URL          ws(s):// URL of the authorized gateway
 *   PILOT_GATEWAY_TOKEN        its token (or PILOT_GATEWAY_PASSWORD)
 *   PILOT_GATEWAY_AGENT_ID     the upstream agent to run the harmless task on
 *   PILOT_GATEWAY_DEVICE_FILE  an ALREADY-PAIRED device identity file; staged
 *                              read-only into the isolated HOME, never
 *                              regenerated, so no new pairing state is created
 */

export interface LiveGatewayConfig {
  url: string;
  credential: string;
  agentId: string;
  deviceFile: string;
}

/** Fails closed: every live input is required, and none is ever printed. */
export function requireLiveConfig(env: NodeJS.ProcessEnv = process.env): LiveGatewayConfig {
  const credential = env.PILOT_GATEWAY_TOKEN ?? env.PILOT_GATEWAY_PASSWORD;
  const missing = [
    ["PILOT_GATEWAY_URL", env.PILOT_GATEWAY_URL],
    ["PILOT_GATEWAY_TOKEN|PILOT_GATEWAY_PASSWORD", credential],
    ["PILOT_GATEWAY_AGENT_ID", env.PILOT_GATEWAY_AGENT_ID],
    ["PILOT_GATEWAY_DEVICE_FILE", env.PILOT_GATEWAY_DEVICE_FILE],
  ]
    .filter(([, v]) => !v)
    .map(([name]) => name);
  if (missing.length) throw new Error(`live mode needs ${missing.join(", ")}`);
  if (!/^wss?:\/\//.test(env.PILOT_GATEWAY_URL!)) throw new Error("PILOT_GATEWAY_URL must be a ws:// or wss:// URL");
  return {
    url: env.PILOT_GATEWAY_URL!,
    credential: credential!,
    agentId: env.PILOT_GATEWAY_AGENT_ID!,
    deviceFile: env.PILOT_GATEWAY_DEVICE_FILE!,
  };
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
/** A correlation handle that says "same" or "different" and nothing else. */
export const tag = (value: unknown) => (typeof value === "string" && value ? sha(value).slice(0, 12) : null);

/**
 * Stages an existing, already-authorized device identity into an isolated
 * HOME at the path core reads (`<HOME>/.openclaw/clawd-ui-device.json`).
 *
 * The identity is verified before anything connects — the deviceId is the
 * hash of the public key and the private key signs for it — without any key
 * material leaving this function. The staged copy is 0400 in a 0500
 * directory, so core can read it but cannot write a regenerated identity
 * over it or beside it: a run that would have created new pairing state on
 * the live gateway fails instead.
 */
export function stageDeviceIdentity(sourceFile: string, isolatedHome: string) {
  if (!existsSync(sourceFile)) throw new Error("PILOT_GATEWAY_DEVICE_FILE does not exist");
  const raw = readFileSync(sourceFile);
  const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  const { version, deviceId, publicKey, privateKey } = parsed;
  if (version !== 1 || typeof deviceId !== "string" || typeof publicKey !== "string" || typeof privateKey !== "string") {
    throw new Error("device identity file has an unexpected shape");
  }
  if (sha(Buffer.from(publicKey, "base64url")) !== deviceId) {
    throw new Error("device identity is inconsistent: deviceId is not the hash of its public key");
  }
  const jwk = { kty: "OKP", crv: "Ed25519", x: publicKey, d: privateKey };
  const probe = Buffer.from("events-pilot identity probe");
  const signature = sign(null, probe, createPrivateKey({ key: jwk, format: "jwk" }));
  if (!verify(null, probe, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }), signature)) {
    throw new Error("device identity is inconsistent: private key does not sign for its public key");
  }
  const dir = join(isolatedHome, ".openclaw");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, "clawd-ui-device.json");
  writeFileSync(target, raw, { mode: 0o400 });
  chmodSync(target, 0o400);
  chmodSync(dir, 0o500);
  const digest = sha(raw);
  return {
    deviceTag: tag(deviceId),
    /** The staged copy is byte-identical to what was staged: core did not rewrite it. */
    unchanged: () => existsSync(target) && sha(readFileSync(target)) === digest,
    /** The source file was not touched by the run either. */
    sourceUnchanged: () => sha(readFileSync(sourceFile)) === digest,
    release: () => chmodSync(dir, 0o700),
  };
}

export interface LiveRun {
  /** Hashed upstream runId (known once chat.send is acknowledged). */
  runTag: string | null;
  sessionTag: string | null;
  generation: number;
  acked: boolean;
  ackOk: boolean | null;
  final: FinalShape | null;
  /** The final is held until release(); set false to forward it at once. */
  hold: boolean;
  heldAt?: number;
  releasedAt?: number;
}

/** What a final frame looked like — key shape and booleans only, never content. */
export interface FinalShape {
  payloadKeys: string[];
  messageKeys: string[];
  contentTypes: string[];
  hasText: boolean;
  runMatches: boolean;
  sessionMatches: boolean;
}

export interface LiveIntervention {
  kind: "held_final";
  runTag: string | null;
  heldMs: number;
}

type Frame = {
  type?: string;
  id?: string;
  method?: string;
  event?: string;
  ok?: boolean;
  params?: Record<string, unknown>;
  payload?: Record<string, unknown>;
};

function finalShape(payload: Record<string, unknown>, run: { runId?: string; sessionKey?: string }): FinalShape {
  const message = (payload.message ?? {}) as Record<string, unknown>;
  const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
  const text =
    content
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("") || (typeof message.text === "string" ? message.text : "");
  return {
    payloadKeys: Object.keys(payload).sort(),
    messageKeys: Object.keys(message).sort(),
    contentTypes: [...new Set(content.map((c) => String(c.type)))],
    hasText: text.trim().length > 0,
    runMatches: payload.runId === run.runId,
    sessionMatches: payload.sessionKey === run.sessionKey,
  };
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString("utf8");
}

/**
 * The transparent forwarding proxy. `rpcs` has the same shape as the
 * fixture's log, so the zero-poll judge reads either.
 */
export async function startGatewayProxy(
  upstreamUrl: string,
  options: {
    holdFinals?: boolean;
    /** Called just before a run's authentic final is forwarded to the client. */
    onFinal?: (run: LiveRun) => void;
  } = {},
) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const rpcs: RpcRecord[] = [];
  const runs: LiveRun[] = [];
  const anomalies: string[] = [];
  const interventions: LiveIntervention[] = [];
  const generations: Array<{ generation: number; methods: string[]; closedAt?: number }> = [];
  const waiters: Array<{ resolve: (run: LiveRun) => void; reject: (err: Error) => void }> = [];
  const secret = new Map<
    LiveRun,
    {
      runId?: string;
      sessionKey?: string;
      release?: () => boolean;
      forwarded?: boolean;
      onFinal?: { resolve: () => void; reject: (err: Error) => void };
      arrived?: Array<{ resolve: () => void; reject: (err: Error) => void }>;
      failed?: Error;
    }
  >();
  let holdFinals = options.holdFinals ?? true;
  let closedError: Error | undefined;

  const failRun = (run: LiveRun, err: Error) => {
    const hidden = secret.get(run);
    if (!hidden || hidden.failed) return;
    hidden.failed = err;
    hidden.release = undefined;
    for (const w of hidden.arrived?.splice(0) ?? []) w.reject(err);
    const onFinal = hidden.onFinal;
    hidden.onFinal = undefined;
    onFinal?.reject(err);
  };

  const withTimeout = <T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
    onTimeout?: () => void,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        onTimeout?.();
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      promise.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  let generation = 0;

  wss.on("connection", (client) => {
    const gen = ++generation;
    const record = { generation: gen, methods: [] as string[] };
    generations.push(record);
    const upstream = new WebSocket(upstreamUrl);
    const pendingSends = new Map<string, LiveRun>();
    const toUpstream: Array<{ data: RawData; binary: boolean }> = [];
    const parse = (data: RawData): Frame | undefined => {
      try {
        return JSON.parse(rawText(data)) as Frame;
      } catch {
        anomalies.push(`generation ${gen}: unparseable frame`);
        return undefined;
      }
    };

    client.on("message", (data, binary) => {
      const frame = parse(data);
      if (frame?.method) {
        rpcs.push({ at: Date.now(), method: frame.method });
        record.methods.push(frame.method);
        if (frame.method === "chat.send" && frame.id) {
          const run: LiveRun = {
            runTag: null,
            sessionTag: tag(frame.params?.sessionKey),
            generation: gen,
            acked: false,
            ackOk: null,
            final: null,
            hold: holdFinals,
          };
          runs.push(run);
          secret.set(run, { sessionKey: frame.params?.sessionKey as string | undefined });
          pendingSends.set(frame.id, run);
          waiters.splice(0).forEach((w) => w.resolve(run));
        }
      } else if (frame && frame.type === "req") {
        anomalies.push(`generation ${gen}: request without a method`);
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
      else toUpstream.push({ data, binary });
    });

    upstream.on("open", () => {
      for (const queued of toUpstream.splice(0)) upstream.send(queued.data, { binary: queued.binary });
    });

    upstream.on("message", (data, binary) => {
      const frame = parse(data);
      const forward = () => {
        if (client.readyState === WebSocket.OPEN) client.send(data, { binary });
      };
      if (frame?.type === "res" && frame.id && pendingSends.has(frame.id)) {
        const run = pendingSends.get(frame.id)!;
        pendingSends.delete(frame.id);
        run.acked = true;
        run.ackOk = frame.ok === true;
        const runId = frame.payload?.runId;
        if (typeof runId === "string") {
          secret.get(run)!.runId = runId;
          run.runTag = tag(runId);
        }
        if (!run.ackOk) {
          anomalies.push(`generation ${gen}: chat.send rejected`);
          failRun(run, new Error(`live gateway rejected chat.send in generation ${gen}`));
        }
      }
      if (frame?.type === "event" && frame.event === "chat" && (frame.payload?.state === "error" || frame.payload?.state === "aborted")) {
        const runId = frame.payload.runId;
        const run = runs.find((r) => secret.get(r)?.runId === runId);
        if (run && !run.final) {
          const state = String(frame.payload.state);
          anomalies.push(`generation ${gen}: chat ${state}`);
          failRun(run, new Error(`live gateway terminated run with ${state} in generation ${gen}`));
        }
      }
      if (frame?.type === "event" && frame.event === "chat" && frame.payload?.state === "final") {
        const runId = frame.payload.runId;
        const run = runs.find((r) => secret.get(r)?.runId === runId);
        if (!run) {
          anomalies.push(`generation ${gen}: final for an unobserved run`);
        } else if (run.final) {
          anomalies.push(`generation ${gen}: second final for one run`);
        } else {
          run.final = finalShape(frame.payload, secret.get(run)!);
          for (const wake of secret.get(run)!.arrived?.splice(0) ?? []) wake.resolve();
          if (run.hold) {
            run.heldAt = Date.now();
            secret.get(run)!.release = () => {
              if (client.readyState !== WebSocket.OPEN) return false;
              options.onFinal?.(run);
              forward();
              secret.get(run)!.forwarded = true;
              return true;
            };
            return;
          }
          options.onFinal?.(run);
          forward();
          secret.get(run)!.forwarded = true;
          const onFinal = secret.get(run)!.onFinal;
          secret.get(run)!.onFinal = undefined;
          onFinal?.resolve();
          return;
        }
      }
      forward();
    });

    const closeBoth = () => {
      (record as { closedAt?: number }).closedAt = Date.now();
      const closeErr = new Error(`live gateway connection closed in generation ${gen} before completion`);
      if (!runs.some((r) => r.generation === gen)) {
        for (const w of waiters.splice(0)) w.reject(closeErr);
      }
      for (const run of runs) {
        if (run.generation === gen && !secret.get(run)?.forwarded) failRun(run, closeErr);
      }
      if (client.readyState === WebSocket.OPEN) client.close();
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
    };
    client.on("close", closeBoth);
    upstream.on("close", closeBoth);
    upstream.on("error", () => {
      anomalies.push(`generation ${gen}: upstream socket error`);
      closeBoth();
    });
    client.on("error", closeBoth);
  });

  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    rpcs,
    runs,
    anomalies,
    interventions,
    generations,
    /** Whether finals of runs started from now on are held for release(). */
    setHoldFinals(on: boolean) {
      holdFinals = on;
    },
    nextRun(timeoutMs = 120_000): Promise<LiveRun> {
      if (closedError) return Promise.reject(closedError);
      let entry!: { resolve: (run: LiveRun) => void; reject: (err: Error) => void };
      const p = new Promise<LiveRun>((resolve, reject) => {
        entry = { resolve, reject };
        waiters.push(entry);
      });
      return withTimeout(p, timeoutMs, "live gateway nextRun", () => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
      });
    },
    /** Resolves once the run's authentic final has reached the proxy (held or forwarded). */
    finalArrived(run: LiveRun, timeoutMs = 120_000): Promise<void> {
      if (run.final) return Promise.resolve();
      const hidden = secret.get(run)!;
      if (hidden.failed) return Promise.reject(hidden.failed);
      if (closedError) return Promise.reject(closedError);
      let entry!: { resolve: () => void; reject: (err: Error) => void };
      const p = new Promise<void>((resolve, reject) => {
        entry = { resolve, reject };
        (hidden.arrived ??= []).push(entry);
      });
      return withTimeout(p, timeoutMs, "live gateway finalArrived", () => {
        const idx = hidden.arrived?.indexOf(entry) ?? -1;
        if (idx !== -1) hidden.arrived!.splice(idx, 1);
      });
    },
    /**
     * Forward a held final now, or let it through the moment it arrives —
     * never a fabricated one. Resolves once the final has been forwarded.
     */
    release(run: LiveRun, timeoutMs = 120_000): Promise<void> {
      const hidden = secret.get(run)!;
      run.hold = false;
      if (hidden.forwarded) return Promise.resolve();
      if (hidden.failed) return Promise.reject(hidden.failed);
      if (closedError) return Promise.reject(closedError);
      if (hidden.release) {
        const send = hidden.release;
        hidden.release = undefined;
        if (!send()) {
          const err = new Error(`live gateway client closed before held final was delivered`);
          failRun(run, err);
          return Promise.reject(err);
        }
        run.releasedAt = Date.now();
        interventions.push({ kind: "held_final", runTag: run.runTag, heldMs: run.releasedAt - run.heldAt! });
        return Promise.resolve();
      }
      let entry!: { resolve: () => void; reject: (err: Error) => void };
      const p = new Promise<void>((resolve, reject) => {
        entry = { resolve, reject };
        hidden.onFinal = entry;
      });
      return withTimeout(p, timeoutMs, "live gateway release", () => {
        if (hidden.onFinal === entry) hidden.onFinal = undefined;
      });
    },
    close: () =>
      new Promise<void>((resolve) => {
        closedError = new Error("live gateway proxy closed");
        for (const w of waiters.splice(0)) w.reject(closedError);
        for (const run of runs) {
          if (!secret.get(run)?.forwarded) failRun(run, closedError);
        }
        wss.clients.forEach((c) => c.terminate());
        wss.close(() => resolve());
      }),
  };
}

export type GatewayProxy = Awaited<ReturnType<typeof startGatewayProxy>>;
