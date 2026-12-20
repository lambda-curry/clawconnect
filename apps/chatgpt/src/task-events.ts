import { AsyncLocalStorage } from "node:async_hooks";
import { fromJsonSchema, SUBSCRIPTION_ID_META_KEY } from "@modelcontextprotocol/server";
import type {
  JSONRPCNotification,
  JSONRPCRequest,
  Result,
  ServerContext,
  ServerExtension,
  ServerExtensionContext,
} from "@modelcontextprotocol/server";
import {
  EVENTS_ACTIVE_NOTIFICATION,
  EVENTS_EVENT_NOTIFICATION,
  EVENTS_EXTENSION_ID,
  EVENTS_HEARTBEAT_NOTIFICATION,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  EventsError,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import type { EmitOnlyEventHandle, EventContext } from "@modelcontextprotocol/server/ext/events";
import type { AgentRegistry, Identity, StoreDegradationSink, SubmitTaskOptions } from "@clawconnect/core";
import { z } from "zod";
import { partitionDigest, ReplayJournal, type ReplayEntry } from "./task-event-replay.js";

/**
 * Push-only task completion events (MCP Events, SEP-3415) — an opt-in pilot.
 *
 * One event type, `task.completed`, fired exactly once per task that a
 * granted caller submitted and that finished with a live final answer. The
 * payload names the task and nothing else: no prompt, summary, session key,
 * identity, or upstream text. A subscriber learns THAT its task finished and
 * fetches anything more through the ordinary, authorized tools.
 *
 * The authorization boundary is an explicit allowlist of (principal, agent)
 * grants. Each grant is a partition with its own SDK EventsExtension and its
 * own bounded replay journal (task-event-replay.ts), built up front — a
 * request can only ever reach a partition that already exists, and a cursor
 * from one partition means nothing to another.
 *
 * Replay is the application's, not the SDK's: the event type is registered
 * with `replay: false`, so the SDK still owns discovery, validation, delivery
 * negotiation, stream limits, heartbeats and termination, while a
 * `ctx.use()` middleware around `events/stream` owns every cursor on the
 * wire. It captures the journal at the stream's `active` notification,
 * replays the retained suffix, then lets live events through behind it,
 * dropping any the replay already covered. With `replayStoreDir` the journal
 * is durable, an occurrence is committed before it is delivered live, and a
 * cursor survives a producer restart. The same boundary is checked at discovery (which
 * partition a request's server is given), at subscribe (onSubscribe), at
 * publication, and before every delivery and replay (match), where a
 * revoked grant or credential also ends the subscription.
 *
 * A subscription is bound to the exact credential that opened it, not just
 * the principal's name: rotating a token out ends the streams it opened even
 * while the same principal holds another token. The credential is carried as
 * an opaque id (see app.ts), never as the token itself.
 *
 * Submitting live-only (no transcript recovery) is narrower still: the
 * request must resolve, through the same strict scope reading, to exactly
 * the granted agent it submits to, AND the client must have declared the
 * Events extension on that request. Anything less is an ordinary submission
 * with every recovery path intact.
 *
 * Push only: the descriptor offers neither poll nor webhook, and emit-only
 * means the SDK never calls a `check` loop. Nothing here reads task state on
 * a timer; the one producer is the live completion observer handed to core.
 */

export const TASK_COMPLETED_EVENT = "task.completed";

export interface TaskEventGrant {
  /** The personal-token name, exactly as MCP_USER_TOKENS / the token file assigns it. */
  principal: string;
  agent: string;
}

export interface TaskEventsOptions {
  grants: TaskEventGrant[];
  /** Per-partition replay journal bounds. */
  replay?: { maxEvents?: number; maxAgeMs?: number };
  /**
   * Where each partition's replay snapshot lives (one file per hashed grant).
   * Omitted, the journal is in memory: same cursor rules, but a restart
   * starts a new epoch and every older cursor reads as truncated.
   */
  replayStoreDir?: string;
  /** Push heartbeat granted to clients that suggest none (and the longest granted). */
  heartbeatMs?: number;
  /** Concurrent push streams one partition serves. */
  maxSubscriptionsPerPartition?: number;
  /** Observes each occurrence as it is handed to the SDK, after every grant check. Instrumentation only. */
  onEmit?: (occurrence: { eventId: string; taskId: string; agent: string }) => void;
}

export interface TaskCompletedPayload {
  taskId: string;
  agent: string;
  status: "completed";
}

/** What the hub did, for operators and for the pilot's own instrumentation. */
export interface TaskEventsCounters {
  published: number;
  publishFailed: number;
  publishRefused: number;
  deliveriesRefused: number;
  subscriptionsRefused: number;
  subscriptionsTerminated: number;
  /** Live streams ended because an occurrence they were owed was evicted before it reached them. */
  streamsEndedOnGap: number;
}

const INPUT_SCHEMA = {
  type: "object",
  properties: { agent: { type: "string" } },
  required: ["agent"],
  additionalProperties: false,
} as const;

const PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    taskId: { type: "string" },
    agent: { type: "string" },
    status: { const: "completed" },
  },
  required: ["taskId", "agent", "status"],
  additionalProperties: false,
} as const;

const DEFAULT_REPLAY = { maxEvents: 256, maxAgeMs: 15 * 60_000 };
/** Carries the publication sequence from emit() to the stream middleware; never sent. */
const SEQUENCE_META_KEY = "clawconnect.internal/sequence";
const DEFAULT_MAX_SUBSCRIPTIONS = 8;

const EVENT_METHODS = [
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
] as const;

/**
 * The SDK-facing subscriber: a personal token's name AND the opaque id of the
 * exact credential presented, so every callback can re-verify that credential.
 * Shared and anonymous credentials have no subject.
 */
function subjectOf(ctx: ServerContext): string | null {
  const extra = ctx.http?.authInfo?.extra;
  const user = (extra?.identity as Identity | undefined)?.user;
  const credentialId = extra?.credentialId;
  return user && typeof credentialId === "string" ? JSON.stringify([user, credentialId]) : null;
}

function parseSubject(subject: string | null): { principal: string; credentialId: string } | null {
  if (!subject) return null;
  const [principal, credentialId] = JSON.parse(subject) as [string, string];
  return { principal, credentialId };
}

const partitionKey = (principal: string, agent: string) => JSON.stringify([principal, agent]);

interface Partition {
  principal: string;
  agent: string;
  events: EventsExtension;
  /** What a request's server is built with: `events`, plus the replay middleware. */
  extension: ServerExtension;
  handle: EmitOnlyEventHandle<TaskCompletedPayload>;
  journal: ReplayJournal;
  /** Open push streams, by SDK subscription id, with the credential each was opened with. */
  open: Map<string, string>;
}

/** One `events/stream` request's delivery state, shared with onSubscribe through async context. */
interface StreamState {
  subscriptionId?: string;
  /** Last journal position written to this stream; undefined until `active` went out. */
  delivered?: number;
  /** Set once the stream must write nothing more (a gap it cannot close, an abort). */
  ended?: boolean;
}

/**
 * Thrown from the stream's notify when a live occurrence arrives past one
 * that was evicted before this stream received it. The SDK drops a stream
 * whose write fails — no `terminated`, so the client keeps its subscription
 * and resumes from the last cursor it was actually given, where the journal
 * answers `truncated: true`. Nothing past the hole is ever written.
 */
class StreamGap extends Error {
  constructor(after: number, upTo: number) {
    super(`an occurrence between positions ${after} and ${upTo} was evicted before delivery; ending the stream`);
    this.name = "StreamGap";
  }
}

/**
 * The partition's Events extension with the replay middleware installed in
 * front of it. Same id, so the server advertises exactly one Events entry;
 * `use()` is registered before the SDK's own setup, so it runs outermost.
 */
class ReplayingEvents implements ServerExtension {
  readonly id = EVENTS_EXTENSION_ID;
  constructor(
    private readonly events: EventsExtension,
    private readonly middleware: (
      request: JSONRPCRequest,
      ctx: ServerContext,
      next: (request: JSONRPCRequest, ctx: ServerContext) => Promise<Result>,
    ) => Promise<Result>,
  ) {}
  setup(ctx: ServerExtensionContext): void {
    ctx.use(EVENTS_STREAM_METHOD, this.middleware);
    this.events.setup(ctx);
  }
}

/**
 * Answers every `events/*` request with one fixed refusal. Attached in place
 * of a partition when a modern request is not entitled to exactly one, so a
 * caller learns why rather than meeting a method that does not exist.
 */
class RefusedEvents implements ServerExtension {
  readonly id = EVENTS_EXTENSION_ID;
  constructor(private readonly refusal: () => EventsError) {}
  setup(ctx: ServerExtensionContext): void {
    for (const method of EVENT_METHODS) {
      ctx.setRequestHandler(method, { params: z.looseObject({}) }, () => {
        throw this.refusal();
      });
    }
  }
}

export interface EventsRequest {
  era: "legacy" | "modern";
  identity: Identity;
  /** Opaque id of the exact credential the request authenticated with. */
  credentialId?: string;
  url: URL;
}

export interface SubmissionRequest extends EventsRequest {
  /** Extension ids the client declared on THIS request (its per-request capabilities). */
  clientExtensions: readonly string[];
}

/** The host's live view of its personal credentials, by opaque id. */
export interface CredentialCheck {
  /** This exact credential is still configured for this principal. Rechecked at subscribe, before every delivery, and on revalidate(). */
  isActive(principal: string, credentialId: string): boolean;
  /** The principal still holds at least one credential. */
  hasAny(principal: string): boolean;
}

export class TaskEventsHub {
  readonly counters: TaskEventsCounters = {
    published: 0,
    publishFailed: 0,
    publishRefused: 0,
    deliveriesRefused: 0,
    subscriptionsRefused: 0,
    subscriptionsTerminated: 0,
    streamsEndedOnGap: 0,
  };
  private readonly partitions = new Map<string, Partition>();
  /**
   * Revoked partitions whose replay epoch is not yet durably replaced. Access
   * is already gone (they are out of `partitions`); they stay here only so a
   * retried revoke() can finish the invalidation instead of returning early.
   */
  private readonly pendingInvalidations = new Map<string, Partition>();
  private readonly onEmit: TaskEventsOptions["onEmit"];
  private readonly agentIds: ReadonlySet<string>;
  private readonly streams = new AsyncLocalStorage<StreamState>();

  constructor(
    private readonly registry: AgentRegistry,
    options: TaskEventsOptions,
    private readonly credentials: CredentialCheck,
    /** Where an unreadable replay snapshot is reported (GatewayPool's degradedStores). */
    private readonly onDegraded?: StoreDegradationSink,
  ) {
    this.onEmit = options.onEmit;
    this.agentIds = new Set(registry.agents.map((a) => a.id));
    if (options.grants.length === 0) {
      throw new TypeError("taskEvents: at least one (principal, agent) grant is required");
    }
    for (const grant of options.grants) {
      const principal = grant.principal?.trim();
      if (!principal) throw new TypeError("taskEvents: a grant needs a principal");
      if (!this.agentIds.has(grant.agent)) {
        throw new TypeError(`taskEvents: grant names unknown agent "${grant.agent}"`);
      }
      const key = partitionKey(principal, grant.agent);
      if (this.partitions.has(key)) continue;
      this.partitions.set(key, this.createPartition(principal, grant.agent, options));
    }
  }

  private createPartition(principal: string, agent: string, options: TaskEventsOptions): Partition {
    const limits = {
      maxEvents: options.replay?.maxEvents ?? DEFAULT_REPLAY.maxEvents,
      maxAgeMs: options.replay?.maxAgeMs ?? DEFAULT_REPLAY.maxAgeMs,
    };
    const events = new EventsExtension({
      getPrincipal: subjectOf,
      // The SDK's own buffer is unused for replay here (replay: false); it
      // still bounds what a stalled stream may queue.
      emitBuffer: limits,
      maxSubscriptions: options.maxSubscriptionsPerPartition ?? DEFAULT_MAX_SUBSCRIPTIONS,
      ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}),
      onerror: (error) => console.warn(`[task-events] ${error.message}`),
    });
    const journal = new ReplayJournal(partitionDigest(principal, agent), limits, {
      ...(options.replayStoreDir ? { dir: options.replayStoreDir } : {}),
      ...(this.onDegraded ? { onDegraded: this.onDegraded } : {}),
    });
    const partition = { principal, agent, events, journal, open: new Map() } as unknown as Partition;
    partition.extension = new ReplayingEvents(events, (request, ctx, next) =>
      this.stream(partition, request, ctx, next),
    );
    const entitled = (ctx: EventContext, args: { agent: string }) => {
      const subject = parseSubject(ctx.principal);
      return (
        subject?.principal === principal &&
        args.agent === agent &&
        this.isEntitled(principal, agent, subject.credentialId)
      );
    };

    partition.handle = events.registerEvent(TASK_COMPLETED_EVENT, {
      emitOnly: true,
      description: "A submitted task completed successfully.",
      inputSchema: fromJsonSchema<{ agent: string }>(INPUT_SCHEMA),
      payloadSchema: fromJsonSchema<TaskCompletedPayload>(PAYLOAD_SCHEMA),
      delivery: { poll: false, webhook: false },
      replay: false,
      onSubscribe: (ctx, args) => {
        if (entitled(ctx, args)) {
          const stream = this.streams.getStore();
          if (stream) stream.subscriptionId = ctx.subscriptionId;
          partition.open.set(ctx.subscriptionId, parseSubject(ctx.principal)!.credentialId);
          ctx.signal.addEventListener("abort", () => partition.open.delete(ctx.subscriptionId), {
            once: true,
          });
          return;
        }
        this.counters.subscriptionsRefused += 1;
        throw new EventsError("forbidden", "Not authorized for this agent's task events");
      },
      match: (ctx, _event, args) => {
        if (entitled(ctx, args)) return true;
        this.counters.deliveriesRefused += 1;
        this.endSubscription(partition, ctx.subscriptionId);
        return false;
      },
    });
    return partition;
  }

  /**
   * The `events/stream` middleware: every cursor this partition puts on the
   * wire comes from here. The SDK's own notifications pass through
   * `ctx.mcpReq.notify`, which this wraps:
   *
   *   active    → read the journal at that instant; send `active` with the
   *               replay's starting cursor and `truncated`, then each owed
   *               occurrence with its own cursor;
   *   event     → a live emit: dropped if the replay already covered it,
   *               otherwise any hole before it is filled from the journal
   *               first, then it goes out with its durable cursor and its
   *               internal sequence stripped;
   *   heartbeat → carries the last position actually delivered.
   *
   * A hole the journal can no longer fill (an occurrence evicted by count or
   * age before this stream received it) is never skipped: the stream ends
   * without writing the later occurrence (see StreamGap), and the client's
   * resume from its last delivered cursor is answered `truncated: true`.
   *
   * The SDK writes one notification at a time per stream, so replay and live
   * delivery cannot interleave. Grant and credential are rechecked before
   * every write, heartbeats included; a failure ends the subscription
   * instead of writing. A request aborted mid-backlog stops the backlog.
   */
  private async stream(
    partition: Partition,
    request: JSONRPCRequest,
    ctx: ServerContext,
    next: (request: JSONRPCRequest, ctx: ServerContext) => Promise<Result>,
  ): Promise<Result> {
    const params = (request.params ?? {}) as { cursor?: unknown; maxAgeMs?: unknown };
    // A non-string cursor fails the SDK's own validation; this only shapes delivery.
    const from = typeof params.cursor === "string" ? params.cursor : null;
    const maxAgeMs = typeof params.maxAgeMs === "number" && params.maxAgeMs >= 0 ? params.maxAgeMs : undefined;
    // "From now" means from the moment the request arrived, so a completion
    // landing while the stream activates is delivered rather than skipped.
    const nullStart = partition.journal.head;
    const subject = parseSubject(subjectOf(ctx));
    const state: StreamState = {};
    const notify = ctx.mcpReq.notify;
    const { journal } = partition;

    const allowed = () => {
      if (state.ended || ctx.mcpReq.signal.aborted) return false;
      if (
        subject?.principal === partition.principal &&
        this.partitions.get(partitionKey(partition.principal, partition.agent)) === partition &&
        this.isEntitled(partition.principal, partition.agent, subject.credentialId)
      ) {
        return true;
      }
      this.counters.deliveriesRefused += 1;
      state.ended = true;
      if (state.subscriptionId) this.endSubscription(partition, state.subscriptionId);
      return false;
    };
    const send = (method: string, params: Record<string, unknown>) =>
      notify({ method, params } as JSONRPCNotification as never);
    const deliver = async (entry: ReplayEntry, meta: unknown) => {
      if (!allowed()) return false;
      await send(EVENTS_EVENT_NOTIFICATION, {
        eventId: entry.eventId,
        name: TASK_COMPLETED_EVENT,
        timestamp: new Date(entry.occurredAt).toISOString(),
        data: { taskId: entry.taskId, agent: partition.agent, status: "completed" },
        cursor: journal.cursorOf(entry.sequence),
        _meta: meta,
      });
      state.delivered = entry.sequence;
      return true;
    };
    const subscriptionMeta = (meta: unknown) => {
      const id = (meta as Record<string, unknown> | undefined)?.[SUBSCRIPTION_ID_META_KEY];
      return id === undefined ? {} : { [SUBSCRIPTION_ID_META_KEY]: id };
    };

    const wrapped = async (notification: JSONRPCNotification) => {
      const p = (notification.params ?? {}) as Record<string, unknown>;
      switch (notification.method) {
        case EVENTS_ACTIVE_NOTIFICATION: {
          const selection = journal.select(from, { nullStart, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) });
          if (!allowed()) return;
          await send(EVENTS_ACTIVE_NOTIFICATION, {
            ...p,
            cursor: selection.cursor,
            truncated: selection.truncated,
          });
          state.delivered = selection.events[0] ? selection.events[0].sequence - 1 : selection.position;
          for (const entry of selection.events) {
            if (!(await deliver(entry, subscriptionMeta(p._meta)))) return;
          }
          state.delivered = Math.max(state.delivered, selection.position);
          return;
        }
        case EVENTS_EVENT_NOTIFICATION: {
          const meta = (p._meta ?? {}) as Record<string, unknown>;
          const sequence = meta[SEQUENCE_META_KEY];
          if (typeof sequence !== "number" || state.delivered === undefined || state.ended) return;
          if (sequence <= state.delivered) return;
          const missed = journal.between(state.delivered, sequence);
          if (!missed) {
            state.ended = true;
            this.counters.streamsEndedOnGap += 1;
            throw new StreamGap(state.delivered, sequence);
          }
          for (const entry of missed) {
            if (!(await deliver(entry, subscriptionMeta(meta)))) return;
          }
          if (!allowed()) return;
          await send(EVENTS_EVENT_NOTIFICATION, {
            ...p,
            cursor: journal.cursorOf(sequence),
            _meta: subscriptionMeta(meta),
          });
          state.delivered = sequence;
          return;
        }
        case EVENTS_HEARTBEAT_NOTIFICATION:
          if (state.delivered === undefined || !allowed()) return;
          await send(EVENTS_HEARTBEAT_NOTIFICATION, { ...p, cursor: journal.cursorOf(state.delivered) });
          return;
        default:
          await notify(notification as never);
      }
    };
    return this.streams.run(state, () =>
      next(request, { ...ctx, mcpReq: { ...ctx.mcpReq, notify: wrapped as typeof notify } }),
    );
  }

  private endSubscription(partition: Partition, subscriptionId: string): void {
    partition.open.delete(subscriptionId);
    this.counters.subscriptionsTerminated += 1;
    void partition.handle
      .terminate(new EventsError("forbidden", "Authorization for these task events ended"), {
        subscriptionId,
      })
      .catch(() => {});
  }

  private isEntitled(principal: string, agent: string, credentialId: string | undefined): boolean {
    return (
      credentialId !== undefined &&
      this.partitions.has(partitionKey(principal, agent)) &&
      this.credentials.isActive(principal, credentialId)
    );
  }

  /**
   * Ends every open stream whose own credential is no longer configured.
   * The host calls this the moment its credential set changes, so a
   * rotated-out token loses its streams without waiting for a delivery.
   */
  revalidate(): void {
    for (const partition of this.partitions.values()) {
      for (const [subscriptionId, credentialId] of partition.open) {
        if (!this.credentials.isActive(partition.principal, credentialId)) {
          this.endSubscription(partition, subscriptionId);
        }
      }
    }
  }

  /**
   * The Events extension a request's server is built with, or undefined for
   * none at all (legacy era: events/* stays -32601, as on a disabled app).
   *
   * The scope is read strictly, unlike the tool surface's resolveScope: a URL
   * with no agent filter, or one naming an unknown agent or group, is refused
   * rather than widened to every agent.
   */
  extensionFor(request: EventsRequest): ServerExtension | undefined {
    if (request.era !== "modern") return undefined;
    const principal = request.identity.user;
    if (!principal) {
      return new RefusedEvents(
        () =>
          new EventsError(
            "forbidden",
            "Task events need a personal token; shared and anonymous credentials are not accepted",
          ),
      );
    }
    const resolved = this.resolvePartition(principal, request.credentialId, request.url);
    if ("refusal" in resolved) {
      const { kind, message } = resolved.refusal;
      return new RefusedEvents(() => new EventsError(kind, message));
    }
    return resolved.partition.extension;
  }

  /**
   * The one scope validator: a request reaches a partition only when its URL
   * names an explicit, known scope whose intersection with this credential's
   * grants is exactly one agent. Discovery and live-only submission both
   * answer through here, so they cannot disagree about who is in scope.
   */
  private resolvePartition(
    principal: string,
    credentialId: string | undefined,
    url: URL,
  ): { partition: Partition } | { refusal: { kind: "invalidParams" | "forbidden"; message: string } } {
    const scope = this.strictScope(url);
    if ("refusal" in scope) return { refusal: { kind: "invalidParams", message: scope.refusal } };
    const granted = scope.agents.filter((agent) => this.isEntitled(principal, agent, credentialId));
    if (granted.length === 0) {
      return { refusal: { kind: "forbidden", message: "Not authorized for task events on this scope" } };
    }
    if (granted.length > 1) {
      return {
        refusal: {
          kind: "invalidParams",
          message: "Task events need a connection scoped to exactly one agent; use ?agent=<id>",
        },
      };
    }
    return { partition: this.partitions.get(partitionKey(principal, granted[0]!))! };
  }

  private strictScope(url: URL): { agents: string[] } | { refusal: string } {
    const csv = (name: string) =>
      url.searchParams
        .getAll(name)
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter(Boolean);
    const groups = csv("group");
    const explicit = [...csv("agents"), ...csv("agent")];
    if (groups.length === 0 && explicit.length === 0) {
      return { refusal: "Task events need an explicit agent scope (?agent=<id>)" };
    }
    const agents = new Set<string>();
    for (const group of groups) {
      const members = this.registry.groups[group];
      if (!members) return { refusal: `Unknown group "${group}"` };
      members.forEach((id) => agents.add(id));
    }
    for (const id of explicit) {
      if (!this.agentIds.has(id)) return { refusal: `Unknown agent "${id}"` };
      agents.add(id);
    }
    return { agents: [...agents] };
  }

  /**
   * The live-only observer for a submission, or undefined for an ordinary
   * one. Live-only drops every recovery path, so it is granted only to a
   * request that could itself receive the completion event: modern era, a
   * live personal credential, a URL that resolves through the same strict
   * scope reading as discovery to exactly `agent`, and a client that
   * declared the Events extension on this very request. A granted principal
   * on an unscoped URL, or a client that never opted in, keeps recovery.
   */
  liveOnlyFor(request: SubmissionRequest, agent: string): SubmitTaskOptions["liveOnly"] {
    const principal = request.identity.user;
    if (request.era !== "modern" || !principal) return undefined;
    if (!request.clientExtensions.includes(EVENTS_EXTENSION_ID)) return undefined;
    const resolved = this.resolvePartition(principal, request.credentialId, request.url);
    if ("refusal" in resolved || resolved.partition.agent !== agent) return undefined;
    return {
      onCompleted: ({ taskId }) => {
        void this.publish(principal, agent, taskId).catch((err) => {
          console.warn(
            `[task-events] publication failed for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
    };
  }

  /**
   * Publication rechecks the grant: a completion for a revoked pair, or for
   * a principal with no credential left at all, is dropped, not buffered, and
   * that principal's streams end here. Which open stream may receive it is
   * decided per credential, in match.
   */
  async publish(principal: string, agent: string, taskId: string): Promise<void> {
    const partition = this.partitions.get(partitionKey(principal, agent));
    if (!partition) {
      this.counters.publishRefused += 1;
      return;
    }
    if (!this.credentials.hasAny(principal)) {
      this.counters.publishRefused += 1;
      this.counters.subscriptionsTerminated += partition.open.size;
      partition.open.clear();
      await partition.handle.terminate(
        new EventsError("forbidden", "Authorization for these task events ended"),
      );
      return;
    }
    // Durable first, then live, one publication at a time per partition: a
    // failed commit fails the publication visibly and nothing is delivered;
    // a committed occurrence is owed to every resuming cursor even if the
    // live emit then fails.
    try {
      await partition.journal.append(taskId, async (entry) => {
        this.observeEmit(entry.eventId, taskId, agent);
        await partition.handle.emit({
          eventId: entry.eventId,
          timestamp: new Date(entry.occurredAt).toISOString(),
          data: { taskId, agent, status: "completed" },
          _meta: { [SEQUENCE_META_KEY]: entry.sequence },
        });
      });
      this.counters.published += 1;
    } catch (err) {
      this.counters.publishFailed += 1;
      throw err;
    }
  }

  private observeEmit(eventId: string, taskId: string, agent: string): void {
    if (!this.onEmit) return;
    const warnOnEmit = (err: unknown) =>
      console.warn(
        `[task-events] onEmit observer failed for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    try {
      void Promise.resolve(this.onEmit({ eventId, taskId, agent })).catch(warnOnEmit);
    } catch (err) {
      warnOnEmit(err);
    }
  }

  /**
   * Withdraws a grant and ends its live subscriptions with `forbidden`. The
   * partition's replay incarnation is replaced durably, so granting the pair
   * again later cannot reopen history from before the revocation.
   *
   * Access ends at once and unconditionally; the durable replacement can
   * fail (an unwritable store), and then this rejects — reported through
   * degradedStores — while the partition waits in `pendingInvalidations`.
   * Calling revoke() again for the same pair retries the replacement; it
   * resolves only once the new epoch is on disk.
   */
  async revoke(principal: string, agent: string): Promise<void> {
    const key = partitionKey(principal, agent);
    const live = this.partitions.get(key);
    const partition = live ?? this.pendingInvalidations.get(key);
    if (!partition) return;
    if (live) {
      this.partitions.delete(key);
      this.pendingInvalidations.set(key, partition);
      this.counters.subscriptionsTerminated += partition.open.size;
      partition.open.clear();
      await partition.handle
        .terminate(new EventsError("forbidden", "Authorization for these task events was revoked"))
        .catch((err: unknown) =>
          console.warn(`[task-events] terminating revoked streams failed: ${err instanceof Error ? err.message : String(err)}`),
        );
    }
    await partition.journal.invalidate();
    this.pendingInvalidations.delete(key);
  }
}
