import { fromJsonSchema } from "@modelcontextprotocol/server";
import type { ServerContext, ServerExtension, ServerExtensionContext } from "@modelcontextprotocol/server";
import {
  EVENTS_EXTENSION_ID,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_UNSUBSCRIBE_METHOD,
  EventsError,
  EventsExtension,
} from "@modelcontextprotocol/server/ext/events";
import type { EmitOnlyEventHandle, EventContext } from "@modelcontextprotocol/server/ext/events";
import type { AgentRegistry, Identity, SubmitTaskOptions } from "@clawconnect/core";
import { z } from "zod";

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
 * own bounded replay buffer, built up front — a request can only ever reach
 * a partition that already exists, and a cursor from one partition means
 * nothing to another. The same boundary is checked at discovery (which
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
  /** Per-partition replay buffer bounds. */
  replay?: { maxEvents?: number; maxAgeMs?: number };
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
  handle: EmitOnlyEventHandle<TaskCompletedPayload>;
  /** Open push streams, by SDK subscription id, with the credential each was opened with. */
  open: Map<string, string>;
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
  };
  private readonly partitions = new Map<string, Partition>();
  private readonly onEmit: TaskEventsOptions["onEmit"];
  private readonly agentIds: ReadonlySet<string>;

  constructor(
    private readonly registry: AgentRegistry,
    options: TaskEventsOptions,
    private readonly credentials: CredentialCheck,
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
    const events = new EventsExtension({
      getPrincipal: subjectOf,
      emitBuffer: {
        maxEvents: options.replay?.maxEvents ?? DEFAULT_REPLAY.maxEvents,
        maxAgeMs: options.replay?.maxAgeMs ?? DEFAULT_REPLAY.maxAgeMs,
      },
      maxSubscriptions: options.maxSubscriptionsPerPartition ?? DEFAULT_MAX_SUBSCRIPTIONS,
      ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}),
      onerror: (error) => console.warn(`[task-events] ${error.message}`),
    });
    const partition = { principal, agent, events, open: new Map() } as unknown as Partition;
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
      onSubscribe: (ctx, args) => {
        if (entitled(ctx, args)) {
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
    return resolved.partition.events;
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
    const eventId = `${TASK_COMPLETED_EVENT}/${taskId}`;
    if (this.onEmit) {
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
    try {
      await partition.handle.emit({ eventId, data: { taskId, agent, status: "completed" } });
      this.counters.published += 1;
    } catch (err) {
      this.counters.publishFailed += 1;
      throw err;
    }
  }

  /** Withdraws a grant and ends its live subscriptions with `forbidden`. */
  async revoke(principal: string, agent: string): Promise<void> {
    const key = partitionKey(principal, agent);
    const partition = this.partitions.get(key);
    if (!partition) return;
    this.partitions.delete(key);
    await partition.handle.terminate(
      new EventsError("forbidden", "Authorization for these task events was revoked"),
    );
  }
}
