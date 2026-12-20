import { join } from "node:path";
import type { AgentSessionRuntimeRegistry } from "./agent-session.ts";
import { JsonFileAttachmentStore } from "./attachment-store.ts";
import type { StoreDegradation } from "./store-health.ts";
import { OpenClawGateway } from "./gateway.ts";
import { SessionManager } from "./session.ts";
import { JsonFileJobStore } from "./job-store.ts";
import { resolveAgent } from "./agent-registry.ts";
import type { AgentEntry, AgentRegistry } from "./agent-registry.ts";

interface PoolEntry {
  agent: AgentEntry;
  gateway: OpenClawGateway;
  sessions: SessionManager;
}

/**
 * Extra HTTP headers merged into every gateway WS connect, parsed once from
 * CLAWCONNECT_GATEWAY_HEADERS (JSON object). Gateways in trusted-proxy auth
 * mode (Cloudflare Access ingress) reject connects whose upgrade lacks the
 * configured identity headers — this lets the deployment admit the MCP
 * server without touching agents.json. Invalid JSON warns once and disables
 * the merge rather than blocking startup.
 */
/**
 * Sentinel client address sent alongside trusted-proxy identity headers. An
 * OpenClaw gateway that admits this service as a trusted proxy resolves the
 * client from X-Forwarded-For and rejects the upgrade as "unattributable
 * proxy-shaped traffic" (HTTP 403) when it is absent. One pooled WebSocket
 * per agent serves every MCP user, so there is no single real caller address
 * to forward; TEST-NET-1 (RFC 5737) is reserved for documentation and can
 * never be a routable client, which makes it an honest "synthetic client"
 * marker in gateway logs. Set x-forwarded-for explicitly to override.
 */
export const SYNTHETIC_CLIENT_ADDRESS = "192.0.2.1";

export function parseGatewayConnectHeaders(
  raw: string | undefined,
): Record<string, string> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    console.warn("CLAWCONNECT_GATEWAY_HEADERS is not valid JSON — ignoring");
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key.trim() && typeof value === "string") headers[key.trim().toLowerCase()] = value;
  }
  if (!Object.keys(headers).length) return undefined;
  const carriesIdentity = Object.keys(headers).some((k) => k.startsWith("cf-access-"));
  if (carriesIdentity && !headers["x-forwarded-for"]) {
    headers["x-forwarded-for"] = SYNTHETIC_CLIENT_ADDRESS;
  }
  return headers;
}

let cachedConnectHeaders: Record<string, string> | undefined | null = null;
function gatewayConnectHeaders(): Record<string, string> | undefined {
  if (cachedConnectHeaders === null) {
    cachedConnectHeaders = parseGatewayConnectHeaders(process.env.CLAWCONNECT_GATEWAY_HEADERS);
  }
  return cachedConnectHeaders;
}

export class GatewayPool {
  private entries = new Map<string, PoolEntry>();
  private jobIndex = new Map<string, string>();
  /**
   * Every store that answered a load with "I could not read this".
   *
   * Kept because the alternative is a stderr line nobody reads: a failed load
   * rehydrates nothing, and until this existed the only in-band evidence that
   * a restart had silently orphaned every in-flight job was the absence of
   * jobs — which is indistinguishable from there having been none. Surfaced
   * by get_connection_info, the tool a supervisor already calls when
   * something looks inconsistent. Never cleared: a degraded load is a fact
   * about this process's lifetime, not a current condition.
   */
  private degradations: StoreDegradation[] = [];

  /**
   * When set, each agent's SessionManager gets its own file
   * (`<jobStoreDir>/<agentId>.json`) so an in-flight job survives a process
   * restart — see job-store.ts. Omit to keep the pool fully in-memory
   * (e.g. the stdio MCP server, or tests).
   *
   * `attachmentStoreDir` defaults to `jobStoreDir` (a sibling `<agentId>.attachments.json`
   * file in the same directory) since both exist for the same "survive a
   * restart" reason and a deployment that configures one almost always wants
   * the other too. Pass an explicit path only to put them somewhere else.
   *
   * `runtimes` is the host's managed-agent-session runtime table (see
   * agent-session.ts). It is shared across every agent's SessionManager on
   * purpose — a runtime is a property of the deployment, not of an OpenClaw
   * agent — and omitting it means no attachment has anything to ask, which is
   * the default install: every MCP tool behaves identically without one.
   */
  constructor(
    private readonly registry: AgentRegistry,
    private readonly jobStoreDir?: string,
    private readonly attachmentStoreDir: string | undefined = jobStoreDir,
    private readonly runtimes?: AgentSessionRuntimeRegistry,
  ) {}

  /** Stores that failed a load this process lifetime. Empty is the healthy answer. See `degradations`. */
  storeHealth(): StoreDegradation[] {
    return [...this.degradations];
  }

  /**
   * The sink for stores the pool does not own itself (the task-event replay
   * snapshots), so every degradation reaches the same `degradedStores`.
   */
  reportDegradation(degradation: StoreDegradation): void {
    this.degradations.push(degradation);
  }

  list(): AgentEntry[] {
    return [...this.registry.agents];
  }

  defaultAgentId(): string {
    return this.registry.default;
  }

  private getOrCreate(agentId: string): PoolEntry {
    const existing = this.entries.get(agentId);
    if (existing) return existing;
    const agent = resolveAgent(this.registry, agentId);
    const gateway = new OpenClawGateway({
      url: agent.url,
      token: agent.password,
      headers: gatewayConnectHeaders(),
    });
    const onDegraded = (d: StoreDegradation) => this.degradations.push(d);
    const store = this.jobStoreDir
      ? new JsonFileJobStore(join(this.jobStoreDir, `${agent.id}.json`), onDegraded)
      : undefined;
    const attachmentStore = this.attachmentStoreDir
      ? new JsonFileAttachmentStore(
          join(this.attachmentStoreDir, `${agent.id}.attachments.json`),
          onDegraded,
        )
      : undefined;
    const sessions = new SessionManager(
      gateway,
      agent.openclawAgentId,
      store,
      attachmentStore,
      this.runtimes,
      (jobId) => this.jobIndex.delete(jobId),
    );
    const entry: PoolEntry = { agent, gateway, sessions };
    this.entries.set(agent.id, entry);
    return entry;
  }

  forAgent(idOrUndefined?: string): PoolEntry {
    const agent = resolveAgent(this.registry, idOrUndefined);
    return this.getOrCreate(agent.id);
  }

  /**
   * Eagerly instantiate every configured agent's pool entry (and, when
   * jobStoreDir is set, reload its persisted jobs) instead of waiting for
   * the first request that happens to touch each one. Cheap: constructing a
   * SessionManager/OpenClawGateway never opens a live connection on its own
   * (see OpenClawGateway.connect) — this just makes sure a restart doesn't
   * leave some agents' in-flight jobs unrecovered simply because no request
   * for that agent has arrived yet.
   */
  warmAll(): void {
    for (const agent of this.registry.agents) this.getOrCreate(agent.id);
  }

  rememberJob(jobId: string, agentId: string): void {
    if (this.entries.get(agentId)?.sessions.getJob(jobId)) this.jobIndex.set(jobId, agentId);
  }

  forJob(jobId: string): PoolEntry | undefined {
    const agentId = this.jobIndex.get(jobId);
    if (!agentId) return undefined;
    const entry = this.entries.get(agentId);
    if (!entry?.sessions.getJob(jobId)) {
      this.jobIndex.delete(jobId);
      return undefined;
    }
    return entry;
  }

  forSession(sessionKey: string): PoolEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.sessions.getSessionState(sessionKey)) return entry;
    }
    return undefined;
  }

  allEntries(): PoolEntry[] {
    return [...this.entries.values()];
  }

  retentionStats() {
    const entries = this.allEntries();
    const agents = entries.map((entry) => entry.sessions.retentionStats());
    const retained = {
      jobs: 0,
      finishedJobs: 0,
      logEntries: 0,
      logTextChars: 0,
      logBytes: 0,
      latestJobIndex: 0,
      sessionStates: 0,
      historySessions: 0,
      historyEntries: 0,
      provisionalOutcomes: 0,
      recheckSettled: 0,
      cancelRequested: 0,
      cancelInFlight: 0,
      upstreamRunIds: 0,
      reconcilers: 0,
      attachmentSessions: 0,
      attachments: 0,
    };
    for (const stats of agents) {
      for (const key of Object.keys(retained) as (keyof typeof retained)[])
        retained[key] += stats[key];
    }
    const gateway = {
      pendingTranscriptWork: 0,
      pendingTranscriptBytes: 0,
      transcriptReplayMessages: 0,
      transcriptReplayBytes: 0,
      transcriptSeenIds: 0,
      transcriptLimitFailures: 0,
      transcriptWatches: 0,
      pendingRpcs: 0,
      subscribers: 0,
      transcriptPausedWatches: 0,
      transcriptSkippedEvents: 0,
      transcriptSkippedSequences: 0,
    };
    for (const entry of entries) {
      const stats = entry.gateway.diagnostics();
      for (const key of Object.keys(gateway) as (keyof typeof gateway)[])
        gateway[key] += stats[key];
    }
    const starts = agents.flatMap((stats) =>
      stats.oldestJobStartedAt === undefined ? [] : [stats.oldestJobStartedAt],
    );
    return {
      ...retained,
      gateway,
      jobRoutingIndex: this.jobIndex.size,
      ...(starts.length ? { oldestJobStartedAt: Math.min(...starts) } : {}),
    };
  }

  closeAll(): void {
    for (const entry of this.entries.values()) {
      entry.sessions.close();
      entry.gateway.close();
    }
    this.entries.clear();
    this.jobIndex.clear();
  }
}
