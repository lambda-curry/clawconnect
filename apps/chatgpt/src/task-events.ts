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
import type {
  AgentRegistry,
  Identity,
  StoreDegradationSink,
  SubmitTaskOptions,
} from "@clawconnect/core";
import { z } from "zod";
import { partitionDigest, ReplayJournal, type ReplayEntry } from "./task-event-replay.js";

/**
 * Push-only task completion events (MCP Events, SEP-3415), on by default.
 *
 * One event type, `task.completed`, fired exactly once per task that an
 * eligible caller submitted live-only and that finished with a live final
 * answer. The payload names the task and nothing else: no prompt, summary,
 * session key, identity, or upstream text. A subscriber learns THAT its task
 * finished and fetches anything more through the ordinary, authorized tools.
 *
 * Authorization is derived, not configured: a (principal, agent) pair is
 * eligible when the request authenticated with a personal credential that is
 * still configured, its URL names exactly one registered agent, that agent
 * passes the operator's canary filter (`agents`) and optional restrictive
 * `grants`, and the pair has not been revoked. Nothing is built up front.
 * A pair's partition — its own SDK EventsExtension and bounded replay journal
 * (task-event-replay.ts) — is allocated the first time an eligible request
 * actually lists or streams events, so ordinary tool traffic allocates
 * nothing, and the number of partitions is bounded by the eligible pairs. A
 * cursor from one partition means nothing to another.
 *
 * Replay is the application's, not the SDK's: the event type is registered
 * with `replay: false`, so the SDK still owns discovery, validation, delivery
 * negotiation, stream limits, heartbeats and termination, while a
 * `ctx.use()` middleware around `events/stream` owns every cursor on the
 * wire. With `replayStoreDir` the journal is durable, an occurrence is
 * committed before it is delivered live, and a cursor survives a producer
 * restart; without it the journal is in memory and a restart reads as
 * truncated.
 *
 * A subscription is bound to the exact credential that opened it, not just
 * the principal's name: rotating a token out ends the streams it opened even
 * while the same principal holds another token. The credential is carried as
 * an opaque id (see app.ts), never as the token itself.
 *
 * Submitting live-only (no watchdog, no job-store record, no transcript
 * recovery) is narrower still. The submission must come from the same
 * credential, through the same strict single-agent scope, on behalf of a
 * workflow that already has a CONFIRMED push stream open: the client sends
 * the workflow's `X-ClawConnect-Event-Binding` on both `events/stream` and
 * `tools/call`, and a stream counts only once its `active` notification has
 * actually been written. Anything less is an ordinary submission with every
 * recovery path intact — a client that is not listening keeps its safety net.
 *
 * Push only: the descriptor offers neither poll nor webhook, and emit-only
 * means the SDK never calls a `check` loop. Nothing here reads task state on
 * a timer; the one producer is the live completion observer handed to core.
 */

export const TASK_COMPLETED_EVENT = "task.completed";

/**
 * Names one client workflow across its `events/stream` and its `tools/call`
 * submissions. A live-only submission must carry the same value as a
 * confirmed stream opened by the same credential. Treated like a secret:
 * never logged, echoed, or stored raw.
 */
export const EVENT_BINDING_HEADER = "X-ClawConnect-Event-Binding";
const EVENT_BINDING = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The request's event binding from its raw header list: undefined when
 * absent, null when present but not exactly one well-formed value (repeated,
 * comma-joined, padded, or out of alphabet or length).
 */
export function eventBindingOf(rawHeaders: readonly string[]): string | undefined | null {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === EVENT_BINDING_HEADER.toLowerCase())
      values.push(rawHeaders[i + 1]!);
  }
  if (values.length === 0) return undefined;
  if (values.length > 1 || !EVENT_BINDING.test(values[0]!)) return null;
  return values[0]!;
}

export interface TaskEventGrant {
  /** The personal-token name, exactly as MCP_USER_TOKENS / the token file assigns it. */
  principal: string;
  agent: string;
}

export interface TaskEventsOptions {
  /**
   * Canary filter: only these registered agents serve events. Omitted, every
   * registered agent does. An unknown id is a configuration error.
   */
  agents?: readonly string[];
  /**
   * Optional restrictive allowlist: when present, a pair must ALSO appear
   * here. It narrows registry-derived eligibility; it never widens it.
   */
  grants?: TaskEventGrant[];
  /** Per-partition replay journal bounds. */
  replay?: { maxEvents?: number; maxAgeMs?: number };
  /**
   * Where each partition's replay snapshot lives (one file per hashed pair).
   * Omitted, the journal is in memory: same cursor rules, but a restart
   * starts a new epoch and every older cursor reads as truncated.
   */
  replayStoreDir?: string;
  /** Push heartbeat granted to clients that suggest none (and the longest granted). */
  heartbeatMs?: number;
  /** Concurrent push streams one partition serves. */
  maxSubscriptionsPerPartition?: number;
  /** Observes each occurrence as it is handed to the SDK, after every authorization check. Instrumentation only. */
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
  /**
   * Streams ended (or refused before `active`) because the partition's replay
   * journal stopped taking durable writes: nothing could be published to them.
   */
  streamsEndedUnwritable: number;
  partitionsCreated: number;
  /** Partitions dropped because their principal no longer holds any credential. */
  partitionsReleased: number;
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

export const DEFAULT_REPLAY_LIMITS = { maxEvents: 256, maxAgeMs: 15 * 60_000 };
export const DEFAULT_MAX_SUBSCRIPTIONS = 8;
/**
 * The SDK caps each principal at `floor(maxSubscriptions / 4)` of an
 * extension's streams, with no option to change the ratio. A partition
 * already belongs to one principal, so its SDK limit is this multiple of the
 * partition's own cap (every credential may use the whole cap), and the
 * partition's total is enforced in onSubscribe.
 */
const SDK_PRINCIPAL_SHARE_DIVISOR = 4;
/** Why a stream ends, or is refused, while its partition's replay journal cannot take writes. */
const UNWRITABLE_MESSAGE =
  "The task-event replay store is not accepting writes; track tasks the ordinary way until it recovers";
const unwritableError = () =>
  new EventsError("resourceExhausted", UNWRITABLE_MESSAGE, { limit: "replayStore" });

/** Carries the publication sequence from emit() to the stream middleware; never sent. */
const SEQUENCE_META_KEY = "clawconnect.internal/sequence";

const EVENT_METHODS = [
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
] as const;

/** The only requests that may allocate a partition. */
const ALLOCATING_METHODS: ReadonlySet<string> = new Set([EVENTS_LIST_METHOD, EVENTS_STREAM_METHOD]);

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

/** The opaque id of the request's validated `X-ClawConnect-Event-Binding`, if it carried one. */
function bindingIdOf(ctx: ServerContext): string | undefined {
  const id = ctx.http?.authInfo?.extra?.eventBindingId;
  return typeof id === "string" ? id : undefined;
}

function parseSubject(subject: string | null): { principal: string; credentialId: string } | null {
  if (!subject) return null;
  const [principal, credentialId] = JSON.parse(subject) as [string, string];
  return { principal, credentialId };
}

const partitionKey = (principal: string, agent: string) => JSON.stringify([principal, agent]);

/** One open push stream: who opened it, for which workflow, and whether it is confirmed live. */
interface OpenStream {
  credentialId: string;
  /** Opaque id of the stream request's event binding; absent streams can receive but never vouch for a submission. */
  bindingId?: string;
  /** True only once the stream's `active` notification was actually written and authorization rechecked. */
  activated: boolean;
}

interface Partition {
  principal: string;
  agent: string;
  /** Distinguishes this allocation from any later one for the same pair. */
  incarnation: number;
  events: EventsExtension;
  /** What a request's server is built with: `events`, plus the replay middleware. */
  extension: ServerExtension;
  handle: EmitOnlyEventHandle<TaskCompletedPayload>;
  journal: ReplayJournal;
  /** Open push streams, by SDK subscription id. */
  open: Map<string, OpenStream>;
  /** The write probe of an unwritable journal in flight, shared by everyone waiting on it. */
  probing?: Promise<boolean>;
}

/** One `events/stream` request's delivery state, shared with onSubscribe through async context. */
interface StreamState {
  subscriptionId?: string;
  bindingId?: string;
  /** Last journal position written to this stream; undefined until `active` went out. */
  delivered?: number;
  /** Set once the stream must write nothing more (a gap it cannot close, an abort). */
  ended?: boolean;
}

/** Who a live-only submission's completion belongs to, captured at submission. */
interface CompletionOrigin {
  credentialId: string;
  incarnation: number;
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
    super(
      `an occurrence between positions ${after} and ${upTo} was evicted before delivery; ending the stream`,
    );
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
  /**
   * The request's JSON-RPC method, as the SDK validated it (`Mcp-Method`,
   * cross-checked against the body before the server factory runs). Only
   * `events/list` and `events/stream` may allocate a partition.
   */
  method?: string;
}

export interface SubmissionRequest extends EventsRequest {
  /** Extension ids the client declared on THIS request (its per-request capabilities). */
  clientExtensions: readonly string[];
  /** Opaque id of this request's validated `X-ClawConnect-Event-Binding`; absent when missing or malformed. */
  bindingId?: string;
}

/** The host's live view of its personal credentials, by opaque id. */
export interface CredentialCheck {
  /** This exact credential is still configured for this principal. Rechecked at subscribe, before every delivery and publication, and on revalidate(). */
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
    streamsEndedUnwritable: 0,
    partitionsCreated: 0,
    partitionsReleased: 0,
  };
  private readonly partitions = new Map<string, Partition>();
  /** Pairs revoked for the life of this hub: lazy allocation can never bring one back. */
  private readonly revoked = new Set<string>();
  /**
   * Revoked pairs whose replay epoch is not yet durably replaced. Access is
   * already gone (they are in `revoked`); they stay here only so a retried
   * revoke() can finish the invalidation instead of returning early. A pair
   * is recorded BEFORE its journal is opened, with `null` until opening
   * succeeds, so a failure to even open the store is retried too.
   */
  private readonly pendingInvalidations = new Map<string, ReplayJournal | null>();
  /**
   * The ONE journal per pair this process writes through, kept across
   * partition release and reallocation and handed to revocation, so every
   * durable operation on a pair's file runs in one serialized queue. A
   * released partition's in-flight write therefore finishes before a
   * replacement epoch is written, and a reallocated partition sees it rather
   * than loading the file underneath it. Dropped only once no partition or
   * pending revocation uses it AND its queue has drained.
   */
  private readonly journals = new Map<string, ReplayJournal>();
  /**
   * In-process suppressed positions carried across journal retirement and
   * reallocation for the same epoch, so withdrawing all credentials and
   * restoring one in the same process never leaks a post-rename-withdrawn
   * occurrence from disk. Cleared when the epoch is replaced or changes.
   */
  private readonly suppressedByPair = new Map<
    string,
    { epoch: string; ranges: Array<[number, number]> }
  >();
  private readonly onEmit: TaskEventsOptions["onEmit"];
  private readonly agentIds: ReadonlySet<string>;
  private readonly canary?: ReadonlySet<string>;
  private readonly grants?: ReadonlySet<string>;
  private readonly limits: { maxEvents: number; maxAgeMs: number };
  private readonly streams = new AsyncLocalStorage<StreamState>();
  private nextIncarnation = 1;
  /**
   * Serves every non-allocating `events/*` request (and advertises the
   * extension on discovery): the same descriptor as a partition, so misuse
   * gets the same SEP code, but it owns no journal and accepts no stream.
   */
  private readonly unallocated: EventsExtension;

  constructor(
    private readonly registry: AgentRegistry,
    private readonly options: TaskEventsOptions,
    private readonly credentials: CredentialCheck,
    /** Where an unreadable replay snapshot is reported (GatewayPool's degradedStores). */
    private readonly onDegraded?: StoreDegradationSink,
  ) {
    this.onEmit = options.onEmit;
    this.agentIds = new Set(registry.agents.map((a) => a.id));
    if (options.agents !== undefined) {
      if (options.agents.length === 0)
        throw new TypeError("taskEvents.agents: an empty canary list would serve no agent");
      for (const agent of options.agents) {
        if (!this.agentIds.has(agent))
          throw new TypeError(`taskEvents.agents names unknown agent "${agent}"`);
      }
      this.canary = new Set(options.agents);
    }
    if (options.grants !== undefined) {
      if (options.grants.length === 0)
        throw new TypeError("taskEvents.grants: an empty allowlist would serve no pair");
      const grants = new Set<string>();
      for (const grant of options.grants) {
        const principal = grant.principal?.trim();
        if (!principal) throw new TypeError("taskEvents: a grant needs a principal");
        if (!this.agentIds.has(grant.agent))
          throw new TypeError(`taskEvents: grant names unknown agent "${grant.agent}"`);
        grants.add(partitionKey(principal, grant.agent));
      }
      this.grants = grants;
    }
    this.limits = {
      maxEvents: options.replay?.maxEvents ?? DEFAULT_REPLAY_LIMITS.maxEvents,
      maxAgeMs: options.replay?.maxAgeMs ?? DEFAULT_REPLAY_LIMITS.maxAgeMs,
    };
    this.unallocated = this.newEventsExtension();
    this.unallocated.registerEvent(TASK_COMPLETED_EVENT, {
      ...this.descriptor(),
      onSubscribe: () => {
        this.counters.subscriptionsRefused += 1;
        throw new EventsError("forbidden", "Not authorized for this agent's task events");
      },
      match: () => false,
    });
  }

  /** Partitions currently allocated. */
  get partitionCount(): number {
    return this.partitions.size;
  }

  /** Concurrent push streams one partition serves, across every credential of its principal. */
  private get partitionCapacity(): number {
    return this.options.maxSubscriptionsPerPartition ?? DEFAULT_MAX_SUBSCRIPTIONS;
  }

  private newEventsExtension(): EventsExtension {
    return new EventsExtension({
      getPrincipal: subjectOf,
      // The SDK's own buffer is unused for replay here (replay: false); it
      // still bounds what a stalled stream may queue.
      emitBuffer: this.limits,
      maxSubscriptions: this.partitionCapacity * SDK_PRINCIPAL_SHARE_DIVISOR,
      ...(this.options.heartbeatMs ? { heartbeatMs: this.options.heartbeatMs } : {}),
      onerror: (error) => console.warn(`[task-events] ${error.message}`),
    });
  }

  private descriptor() {
    return {
      emitOnly: true as const,
      description: "A submitted task completed successfully.",
      inputSchema: fromJsonSchema<{ agent: string }>(INPUT_SCHEMA),
      payloadSchema: fromJsonSchema<TaskCompletedPayload>(PAYLOAD_SCHEMA),
      delivery: { poll: false as const, webhook: false as const },
      replay: false as const,
    };
  }

  /** The pair-level policy: registered, in the canary, granted (when grants are configured), and not revoked. */
  private pairAllowed(principal: string, agent: string): boolean {
    const key = partitionKey(principal, agent);
    return (
      this.agentIds.has(agent) &&
      (this.canary === undefined || this.canary.has(agent)) &&
      (this.grants === undefined || this.grants.has(key)) &&
      !this.revoked.has(key)
    );
  }

  private isEntitled(principal: string, agent: string, credentialId: string | undefined): boolean {
    return (
      credentialId !== undefined &&
      this.pairAllowed(principal, agent) &&
      this.credentials.isActive(principal, credentialId)
    );
  }

  /** The pair's partition, allocated on first use. Undefined when the pair is not allowed. */
  private partitionFor(principal: string, agent: string): Partition | undefined {
    const key = partitionKey(principal, agent);
    const existing = this.partitions.get(key);
    if (existing) return existing;
    if (!this.pairAllowed(principal, agent)) return undefined;
    const partition = this.createPartition(principal, agent);
    this.partitions.set(key, partition);
    this.counters.partitionsCreated += 1;
    return partition;
  }

  private journalFor(principal: string, agent: string): ReplayJournal {
    const key = partitionKey(principal, agent);
    const existing = this.journals.get(key);
    if (existing) return existing;
    const journal = new ReplayJournal(partitionDigest(principal, agent), this.limits, {
      ...(this.options.replayStoreDir ? { dir: this.options.replayStoreDir } : {}),
      ...(this.onDegraded ? { onDegraded: this.onDegraded } : {}),
    });
    const saved = this.suppressedByPair.get(key);
    if (saved) {
      if (journal.epoch === saved.epoch) journal.restoreSuppressed(saved.ranges);
      else if (journal.writable) this.suppressedByPair.delete(key);
    }
    this.journals.set(key, journal);
    return journal;
  }

  private rememberSuppressed(key: string, journal: ReplayJournal): void {
    if (!journal.hasSuppressed) return;
    this.suppressedByPair.set(key, {
      epoch: journal.epoch,
      ranges: journal.suppressedSnapshot(),
    });
  }

  /** Forgets a pair's journal once nothing uses it and nothing is queued on it. */
  private retireJournal(key: string, journal: ReplayJournal): void {
    void journal.settled().then(() => {
      if (this.journals.get(key) !== journal) return;
      if (this.partitions.get(key)?.journal === journal) return;
      if (this.pendingInvalidations.get(key) === journal) return;
      if (journal.busy) return this.retireJournal(key, journal);
      this.rememberSuppressed(key, journal);
      this.journals.delete(key);
    });
  }

  private createPartition(principal: string, agent: string): Partition {
    const events = this.newEventsExtension();
    const journal = this.journalFor(principal, agent);
    const partition = {
      principal,
      agent,
      incarnation: this.nextIncarnation++,
      events,
      journal,
      open: new Map(),
    } as unknown as Partition;
    partition.extension = new ReplayingEvents(events, (request, ctx, next) =>
      this.stream(partition, request, ctx, next),
    );
    const entitled = (ctx: EventContext, args: { agent: string }) => {
      const subject = parseSubject(ctx.principal);
      return (
        subject?.principal === principal &&
        args.agent === agent &&
        this.partitions.get(partitionKey(principal, agent)) === partition &&
        this.isEntitled(principal, agent, subject.credentialId)
      );
    };

    partition.handle = events.registerEvent(TASK_COMPLETED_EVENT, {
      ...this.descriptor(),
      onSubscribe: async (ctx, args) => {
        // A journal that cannot take writes can publish nothing to this
        // stream, and an active stream is what a receiver submits against:
        // ask the store first, and refuse before `active` while it still fails.
        if (entitled(ctx, args) && !partition.journal.writable && !(await this.probe(partition))) {
          this.counters.subscriptionsRefused += 1;
          this.counters.streamsEndedUnwritable += 1;
          throw unwritableError();
        }
        if (entitled(ctx, args) && !ctx.signal.aborted) {
          if (partition.open.size >= this.partitionCapacity) {
            this.counters.subscriptionsRefused += 1;
            throw new EventsError("resourceExhausted", "Subscription limit reached", {
              limit: "subscriptions",
              max: this.partitionCapacity,
            });
          }
          const stream = this.streams.getStore();
          if (stream) stream.subscriptionId = ctx.subscriptionId;
          partition.open.set(ctx.subscriptionId, {
            credentialId: parseSubject(ctx.principal)!.credentialId,
            ...(stream?.bindingId ? { bindingId: stream.bindingId } : {}),
            activated: false,
          });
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
   *               replay's starting cursor and `truncated`; only once that
   *               write resolved (and authorization still holds) does the
   *               stream count as confirmed for live-only submissions; then
   *               each owed occurrence with its own cursor;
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
   * delivery cannot interleave. Authorization is rechecked before every
   * write, heartbeats included; a failure ends the subscription instead of
   * writing. A request aborted mid-backlog stops the backlog. Abort, a failed
   * activation, a gap, and the stream's end each withdraw the stream's
   * confirmation at once.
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
    const maxAgeMs =
      typeof params.maxAgeMs === "number" && params.maxAgeMs >= 0 ? params.maxAgeMs : undefined;
    // "From now" means from the moment the request arrived, so a completion
    // landing while the stream activates is delivered rather than skipped.
    const nullStart = partition.journal.head;
    const subject = parseSubject(subjectOf(ctx));
    const bindingId = bindingIdOf(ctx);
    const state: StreamState = bindingId ? { bindingId } : {};
    const notify = ctx.mcpReq.notify;
    const { journal } = partition;
    const withdraw = () => {
      if (state.subscriptionId) partition.open.delete(state.subscriptionId);
    };
    ctx.mcpReq.signal.addEventListener("abort", withdraw, { once: true });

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
          const selection = journal.select(from, {
            nullStart,
            ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
          });
          if (!allowed()) return;
          if (!journal.writable) {
            // The store failed between subscribe and activation: never go live.
            state.ended = true;
            withdraw();
            if (state.subscriptionId) this.endUnwritable(partition, state.subscriptionId);
            return;
          }
          try {
            await send(EVENTS_ACTIVE_NOTIFICATION, {
              ...p,
              cursor: selection.cursor,
              truncated: selection.truncated,
            });
          } catch (err) {
            state.ended = true;
            withdraw();
            throw err;
          }
          // Confirmed: the client has been told the stream is live. Recheck
          // before trusting it — the write may have resolved after an abort
          // or a revocation.
          if (!allowed()) return;
          const open = state.subscriptionId ? partition.open.get(state.subscriptionId) : undefined;
          if (open) open.activated = true;
          state.delivered = selection.events[0]
            ? selection.events[0].sequence - 1
            : selection.position;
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
            withdraw();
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
          await send(EVENTS_HEARTBEAT_NOTIFICATION, {
            ...p,
            cursor: journal.cursorOf(state.delivered),
          });
          return;
        default:
          await notify(notification as never);
      }
    };
    try {
      return await this.streams.run(state, () =>
        next(request, { ...ctx, mcpReq: { ...ctx.mcpReq, notify: wrapped as typeof notify } }),
      );
    } finally {
      // The SDK resolves `next` only when the stream itself has ended.
      state.ended = true;
      withdraw();
      ctx.mcpReq.signal.removeEventListener("abort", withdraw);
    }
  }

  /**
   * Ends a partition's streams (or one of them) because its journal stopped
   * taking durable writes. Nothing can be published to them now, and an open
   * stream is exactly what a receiver submits live-only against — so it must
   * not stay open looking healthy. Subscribing again is refused until a probe
   * write succeeds (see onSubscribe).
   */
  private endUnwritable(partition: Partition, subscriptionId?: string): void {
    const ids = subscriptionId === undefined ? [...partition.open.keys()] : [subscriptionId];
    for (const id of ids) partition.open.delete(id);
    this.counters.subscriptionsTerminated += ids.length;
    this.counters.streamsEndedUnwritable += ids.length;
    void partition.handle
      .terminate(unwritableError(), subscriptionId === undefined ? undefined : { subscriptionId })
      .catch(() => {});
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

  /**
   * Re-reads the credential set: ends every open stream whose own credential
   * is no longer configured, then releases the partitions of principals who
   * hold no credential at all — never one with a stream still open. The host
   * calls this the moment its credential set changes, so a rotated-out token
   * loses its streams without waiting for a delivery, and a removed principal
   * stops occupying memory.
   */
  revalidate(): void {
    for (const [key, partition] of this.partitions) {
      for (const [subscriptionId, stream] of partition.open) {
        if (!this.credentials.isActive(partition.principal, stream.credentialId)) {
          this.endSubscription(partition, subscriptionId);
        }
      }
      if (partition.open.size === 0 && !this.credentials.hasAny(partition.principal)) {
        this.partitions.delete(key);
        this.counters.partitionsReleased += 1;
        // Kept until its queue drains: an in-flight write must finish in the
        // same queue a later revocation or reallocation writes through.
        this.retireJournal(key, partition.journal);
      }
    }
  }

  /**
   * The Events extension a request's server is built with, or undefined for
   * none at all (legacy era: events/* stays -32601, as on a disabled app).
   *
   * The scope is read strictly, unlike the tool surface's resolveScope: a URL
   * with no agent filter, or one naming an unknown agent or group, is refused
   * rather than widened to every agent. Eligibility is checked without
   * allocating anything; only an eligible `events/list` or `events/stream`
   * request allocates the pair's partition.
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
    const resolved = this.resolveAgent(principal, request.credentialId, request.url);
    if ("refusal" in resolved) {
      const { kind, message } = resolved.refusal;
      return new RefusedEvents(() => new EventsError(kind, message));
    }
    if (request.method !== undefined && ALLOCATING_METHODS.has(request.method)) {
      const partition = this.partitionFor(principal, resolved.agent);
      if (partition) return partition.extension;
    }
    return this.unallocated;
  }

  /**
   * The one scope validator: a request is eligible only when its URL names
   * an explicit, known scope of exactly one agent, and this credential is
   * entitled to that agent. The scope is counted BEFORE eligibility: the
   * canary, grants, and revocation decide whether the one agent is served,
   * never which agent an ambiguous URL meant. A connection whose tool calls
   * can reach two agents is refused whatever the policy, so widening a
   * canary can never change what an existing URL resolves to. Discovery and
   * live-only submission both answer through here, so they cannot disagree
   * about who is in scope. Allocates nothing.
   */
  private resolveAgent(
    principal: string,
    credentialId: string | undefined,
    url: URL,
  ): { agent: string } | { refusal: { kind: "invalidParams" | "forbidden"; message: string } } {
    const scope = this.strictScope(url);
    if ("refusal" in scope) return { refusal: { kind: "invalidParams", message: scope.refusal } };
    if (scope.agents.length !== 1) {
      return {
        refusal: {
          kind: "invalidParams",
          message: "Task events need a connection scoped to exactly one agent; use ?agent=<id>",
        },
      };
    }
    const agent = scope.agents[0]!;
    if (!this.isEntitled(principal, agent, credentialId)) {
      return {
        refusal: { kind: "forbidden", message: "Not authorized for task events on this scope" },
      };
    }
    return { agent };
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
   * one. Live-only drops every recovery path, so it is granted only when a
   * listener provably exists for this exact workflow:
   *
   *   1. modern era, on an enabled hub;
   *   2. the client declared the Events extension on this `tools/call`;
   *   3. a personal credential that is still configured;
   *   4. a URL resolving through the strict scope to exactly `agent`;
   *   5. that agent passes the canary (and any grants), and the pair is not revoked;
   *   6. the pair's partition exists and its journal accepts writes — not
   *      blocked, and not known-unwritable after a failed durable write;
   *   7. a valid, single `X-ClawConnect-Event-Binding` on this request;
   *   8. an open, CONFIRMED stream on that partition opened by the same
   *      credential with the same binding.
   *
   * Every check reads; none allocates. Anything less keeps the watchdog,
   * the job-store record, and transcript recovery. A known-unwritable
   * journal additionally gets one probe write (never more than one in
   * flight), so the submission after the store recovers is live-only again.
   */
  liveOnlyFor(request: SubmissionRequest, agent: string): SubmitTaskOptions["liveOnly"] {
    const principal = request.identity.user;
    const { credentialId, bindingId } = request;
    if (request.era !== "modern" || !principal || !credentialId || !bindingId) return undefined;
    if (!request.clientExtensions.includes(EVENTS_EXTENSION_ID)) return undefined;
    const resolved = this.resolveAgent(principal, credentialId, request.url);
    if ("refusal" in resolved || resolved.agent !== agent) return undefined;
    const partition = this.partitions.get(partitionKey(principal, agent));
    if (!partition || partition.journal.blocked) return undefined;
    if (partition.journal.unwritable) {
      void this.probe(partition);
      return undefined;
    }
    const listening = [...partition.open.values()].some(
      (stream) =>
        stream.activated && stream.credentialId === credentialId && stream.bindingId === bindingId,
    );
    if (!listening) return undefined;
    const origin: CompletionOrigin = { credentialId, incarnation: partition.incarnation };
    return {
      onCompleted: ({ taskId }) => {
        void this.publish(principal, agent, taskId, origin).catch((err) => {
          console.warn(
            `[task-events] publication failed for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
    };
  }

  /** Asks an unwritable journal whether it takes writes again; one probe at a time per partition, shared. */
  private probe(partition: Partition): Promise<boolean> {
    partition.probing ??= partition.journal
      .probe()
      .catch(() => false)
      .finally(() => {
        partition.probing = undefined;
      });
    return partition.probing;
  }

  /**
   * Publishes one completion into the pair's journal, then live.
   *
   * With an `origin` (every production call: the live-only observer captured
   * it at submission), the completion is published only if the SAME
   * credential that submitted it is still entitled and the partition is the
   * same incarnation it was submitted into. Whether its stream is still open
   * does not matter: a client that disconnected after submitting is owed the
   * occurrence on resume. A revoked or rotated-out credential publishes
   * nothing, even while its principal holds another token; a stale callback
   * from a released or revoked partition publishes nothing. These checks run
   * up front, and then three more times inside the journal's serialized
   * queue: before the temp file is written (a completion queued behind an
   * earlier write must not publish on a decision withdrawn while it waited),
   * at the commit boundary with no await before the rename (a withdrawal
   * while the temp file was being synced commits nothing), and again before
   * the live emit. A withdrawal during the post-rename directory sync finds
   * the occurrence already durable: it is suppressed in the journal, so it is
   * neither emitted nor delivered to another stream through gap filling, nor
   * served to an in-process resume. Only a restarted process, which has no
   * per-credential state, replays it from disk.
   *
   * A failed durable commit ends every stream on the partition (see
   * endUnwritable): no completion can be published to them until the store
   * takes writes again.
   *
   * Without one (a direct call), the principal must still hold a credential.
   * A principal with no credential left has its streams ended here.
   */
  async publish(
    principal: string,
    agent: string,
    taskId: string,
    origin?: CompletionOrigin,
  ): Promise<void> {
    const key = partitionKey(principal, agent);
    if (!this.credentials.hasAny(principal)) {
      this.counters.publishRefused += 1;
      const partition = this.partitions.get(key);
      if (partition) {
        this.counters.subscriptionsTerminated += partition.open.size;
        partition.open.clear();
        await partition.handle.terminate(
          new EventsError("forbidden", "Authorization for these task events ended"),
        );
      }
      return;
    }
    const partition = origin ? this.partitions.get(key) : this.partitionFor(principal, agent);
    if (
      !partition ||
      (origin &&
        (partition.incarnation !== origin.incarnation ||
          !this.isEntitled(principal, agent, origin.credentialId)))
    ) {
      this.counters.publishRefused += 1;
      return;
    }
    const admit = () =>
      this.partitions.get(key) === partition &&
      (origin
        ? partition.incarnation === origin.incarnation &&
          this.isEntitled(principal, agent, origin.credentialId)
        : this.credentials.hasAny(principal) && this.pairAllowed(principal, agent));
    // Durable first, then live, one publication at a time per partition: a
    // failed commit fails the publication visibly and nothing is delivered;
    // a committed occurrence is owed to every resuming cursor even if the
    // live emit then fails.
    let withheld = false;
    try {
      const entry = await partition.journal.append(
        taskId,
        async (committed) => {
          if (!admit()) {
            // Durable already, but no longer this credential's to deliver:
            // withhold it from every in-process reader, including across
            // partition retirement and reallocation in this process.
            partition.journal.suppress(committed.sequence);
            this.rememberSuppressed(key, partition.journal);
            withheld = true;
            return;
          }
          this.observeEmit(committed.eventId, taskId, agent);
          await partition.handle.emit({
            eventId: committed.eventId,
            timestamp: new Date(committed.occurredAt).toISOString(),
            data: { taskId, agent, status: "completed" },
            _meta: { [SEQUENCE_META_KEY]: committed.sequence },
          });
        },
        admit,
      );
      if (!entry || withheld) {
        this.counters.publishRefused += 1;
        return;
      }
      this.counters.published += 1;
    } catch (err) {
      this.counters.publishFailed += 1;
      if (!partition.journal.writable) {
        this.endUnwritable(partition);
        const current = this.partitions.get(key);
        if (current && current !== partition && current.journal === partition.journal) {
          this.endUnwritable(current);
        }
      }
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
   * Revokes a (principal, agent) pair for the life of this hub: its live
   * subscriptions end with `forbidden`, new ones and live-only submissions
   * are refused, lazy allocation can never recreate it, and its replay
   * incarnation is replaced durably, so a later process cannot reopen
   * history from before the revocation.
   *
   * Access ends at once and unconditionally; the durable replacement can
   * fail (an unwritable or missing store), and then this rejects while the
   * pair waits in `pendingInvalidations`. Calling revoke() again for the
   * same pair retries everything still outstanding — opening the journal as
   * well as replacing its epoch — and resolves only once the new epoch is on
   * disk; only that success clears the pending record.
   */
  async revoke(principal: string, agent: string): Promise<void> {
    const key = partitionKey(principal, agent);
    const firstRevocation = !this.revoked.has(key);
    this.revoked.add(key);
    const live = this.partitions.get(key);
    if (live) {
      this.partitions.delete(key);
      this.pendingInvalidations.set(key, live.journal);
      this.counters.subscriptionsTerminated += live.open.size;
      live.open.clear();
      await live.handle
        .terminate(new EventsError("forbidden", "Authorization for these task events was revoked"))
        .catch((err: unknown) =>
          console.warn(
            `[task-events] terminating revoked streams failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    } else if (
      firstRevocation &&
      (this.options.replayStoreDir || this.journals.has(key)) &&
      !this.pendingInvalidations.has(key)
    ) {
      // No partition now, but a released one may still be writing through
      // this pair's journal, or an earlier process may have left history on
      // disk. Pending first: opening the journal can itself fail.
      this.pendingInvalidations.set(key, this.journals.get(key) ?? null);
    }
    if (!this.pendingInvalidations.has(key)) return;
    let journal = this.pendingInvalidations.get(key) ?? null;
    if (!journal) {
      journal = this.journalFor(principal, agent);
      this.pendingInvalidations.set(key, journal);
    }
    // The pair's one journal: this waits behind any write still in flight
    // from a released or revoked incarnation, so none can land after it.
    await journal.invalidate();
    this.suppressedByPair.delete(key);
    this.pendingInvalidations.delete(key);
    this.retireJournal(key, journal);
  }
}
