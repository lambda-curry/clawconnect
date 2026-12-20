# Task completion events (pilot)

**Audience:** you embed the ChatGPT HTTP app (`createApp`) and want an idle
agent woken when a task it delegated finishes, without anything polling
`check_task`.

**Status:** opt-in pilot of the MCP Events extension (SEP-3415). Nothing
changes unless you pass `taskEvents`; the tool surface is identical either
way, and `test/surface-parity.test.ts` holds that.

## What it is

One event type, `task.completed`, pushed once per task that a granted caller
submitted and that finished with a live final answer. The payload is
`{ taskId, agent, status: "completed" }` — no prompt, summary, session key,
identity, or upstream text. A subscriber learns *that* its task finished and
fetches anything more through the ordinary, authorized tools.

Push only: the descriptor offers neither poll nor webhook delivery, and the
server never reads task state on a timer to produce an event.

## Enabling it

```ts
import { createApp } from "./apps/chatgpt/src/app.ts"; // the `chatgpt` workspace package

const app = createApp(registry, {
  taskEvents: {
    // Each grant is one (personal-token principal, agent) partition.
    grants: [{ principal: "alice", agent: "builder" }],
    // Durable replay: one snapshot file per grant. Omit for in-memory.
    replayStoreDir: "/var/lib/clawconnect/task-events",
    // Optional bounds (defaults shown).
    replay: { maxEvents: 256, maxAgeMs: 15 * 60_000 },
  },
});
```

- **Grants are the authorization boundary.** A request reaches a partition
  only when its principal, the agent it names, and the exact credential that
  opened the stream all match a grant. Rotating a token out ends the streams
  it opened. A revoked grant ends its subscriptions and starts a new epoch.
- **Live-only submission is narrower still.** `run_task` skips transcript
  recovery only when the request resolves to exactly one granted agent *and*
  the client declared the Events extension on that request. Anything less is
  an ordinary submission with every recovery path intact.

## Replay and the cursor contract

The event type is registered with the SDK's `replay: false`; a `ctx.use()`
middleware around `events/stream` owns every cursor on the wire. A cursor is
`<epoch>.<sequence>`, where the epoch names one journal lifetime per grant.

| Client sends | Server answers |
|---|---|
| no cursor | starts at the head as of the request; nothing older |
| a retained cursor of this epoch | `truncated: false`, every later occurrence, in order |
| the head | `truncated: false`, nothing replayed, live from there |
| below the retained floor (count or age eviction) | `truncated: true`, the retained suffix |
| another epoch, another grant's cursor, malformed, non-canonical, or ahead of the head | `truncated: true`, the retained suffix |
| `maxAgeMs` that excludes a retained occurrence | `truncated: true`, the suffix within the window |

`truncated: true` means "you may have missed something": reconcile through
`list_tasks`/`check_task` once, then continue from the cursor you were given.

Delivery ordering is fixed: the `active` notification carries the starting
cursor, the replayed suffix follows, and live occurrences are delivered
behind it. A live occurrence the replay already covered is dropped, and a
live occurrence that skips past one not yet delivered pulls the missing one
from the journal first. If the missing one is no longer retained (evicted
by count or age — say its own live emit failed and the bound has since
passed), the later occurrence is **not** delivered: the stream ends without
writing it, the client resumes from the last cursor it was actually given,
and that resume is answered `truncated: true`. A stream never advances a
cursor across an occurrence it did not deliver. Heartbeats carry the last
position actually delivered, so a heartbeat cursor is always safe to resume
from, and like every other write they are sent only while the stream's
grant and credential are still valid.

### Durability

With `replayStoreDir`, every occurrence is **committed before it is
delivered live**: the snapshot is written to a 0600 temp file, fsynced,
renamed over the old one, and the directory is fsynced. A failed commit is
counted as `publishFailed` and nothing is emitted. Snapshot files are named
by a hash of the grant and contain no principal or agent name.

A restarted server reloads each snapshot, validates it completely, prunes it
to the limits, and keeps its epoch, so a cursor issued before the restart
resumes without a gap as long as the needed occurrences remain within the
retention bounds (`maxEvents` and `maxAgeMs`) while the producer is stopped.
If occurrences expire before restart, pruning advances the floor and the old
cursor resumes with `truncated: true`. A snapshot that fails validation is renamed to
`<file>.corrupt-<timestamp>` and reported through `get_connection_info`'s
`degradedStores` (kind `event-replay`); the grant starts a fresh epoch, and
every older cursor reads as truncated. If the unreadable file cannot be moved
aside, that grant **refuses to write** rather than overwrite the only copy —
the same rule the job and attachment stores follow.

Revoking a grant (`hub.revoke(principal, agent)`) ends its streams and
denies new ones immediately, then replaces the grant's epoch on disk. If
that write fails (an unwritable directory), `revoke()` rejects and the
failure is reported in `degradedStores`; access stays denied, but the old
snapshot — and every cursor into it — is still on disk. **Call `revoke()`
again** once the store is writable; it retries the replacement and resolves
only when the new epoch is durable.

**One producer per `replayStoreDir`.** The journal keeps each snapshot in
memory and replaces the file wholesale on every commit, with no lock or
compare-and-swap. A directory must be owned by exactly one producer process
at a time: restarting a producer on the same directory is supported when
the old process has exited first, but two processes writing the same
directory concurrently (overlapping restarts, two replicas sharing a
volume) is unsupported in this pilot — each would overwrite the other's
occurrences and epoch, invalidating cursors the other already issued.

**What replay cannot recover.** A live-only submission is never written
where running-job restart recovery would adopt it (that is what makes it
live-only). Replay preserves only completion occurrences that were
*committed*; a producer that dies after the task finished upstream but
before committing its occurrence loses that completion. Replay cannot
reconstruct it, and because the job was live-only, `check_task` and the
other task tools may not find it after the restart either. Treat a
live-only task whose completion never arrives as unknown, not as pending.

## What a receiver must do

The server guarantees an occurrence is committed before it is pushed and is
replayable within the limits. Waking an agent **at most once** is the
receiver's job. `apps/chatgpt/test/events-host.ts` is a reference receiver;
its rules:

1. Persist the event and its cursor in one transaction before acting on it.
   A duplicate (`eventId` already stored) is acknowledged and ignored.
2. Claim the dispatch with a conditional write before starting a turn. The
   claim excludes any thread that already has a dispatch in flight **or
   `uncertain`**.
3. Generate a unique client message id, persist it on the claim, and only
   then start the turn, passing the id to the agent host (Codex:
   `turn/start` `clientUserMessageId`) and in the prompt itself.
4. Never retry a `turn/start`. On restart, read the host's durable history
   **once**, bounded, and settle each owned dispatch from it.
5. Take that one read when the thread is idle. Wait for the host's own idle
   signal, with a bound (default 15 minutes), before reading. A host may list
   a running turn without its contents — Codex app-server lists it with no
   items, and was seen reporting a running turn as `interrupted` — so a read
   taken mid-turn cannot attribute the turn the crashed receiver may have
   started. The unsettled claim already excludes the thread, so waiting
   costs nothing. If the bound passes with the thread still busy, an
   `interrupted` status in that read is treated as provisional, not
   terminal (see the table).

A turn matches when it carries the persisted client message id and the exact
continuation prompt. A dispatch already `accepted` is matched by its turn id.

| Host history shows | Dispatch becomes |
|---|---|
| exactly one matching turn, completed | `completed` |
| exactly one matching turn, failed, or interrupted with the host idle | `failed` |
| exactly one matching turn, interrupted while the host is still busy at the bound | an `accepted` dispatch stays `accepted` (recovery error `host_busy`); a claim becomes `uncertain` (`host_busy`) tied to that turn id, and only that turn's own completion notification settles it |
| exactly one matching turn, still running | `accepted` (settled when it finishes) |
| no matching turn | `uncertain` (`no_host_evidence`, or `host_busy` if the idle wait hit its bound) |
| more than one match | `uncertain` (`multiple_matches`) |
| incomplete, failed, or timed-out history read | `uncertain`, with the reason (an `accepted` dispatch stays `accepted`, with the read error recorded) |

A turn's end can overtake its acceptance: the completion notification may
arrive before `turn/start` has answered. The receiver keeps each finished
turn's status with its output and settles both orderings through one path,
so a turn that failed is recorded `failed` whichever arrives first.

`uncertain` is terminal for automation: no turn is retried, the thread stays
excluded from new dispatches, and a human or supervisor decides. This is
deliberate. A host that crashed between accepting `turn/start` and writing
it to history leaves no evidence either way, and starting the turn again
could run the continuation twice.

**What is measured versus guaranteed.** The pilot measures zero polls in
every scenario and, per scenario, exactly the expected number of
continuation turns and `turn/start` attempts. That number is one everywhere
except the `after_claim` crash point, which *deliberately* expects **zero**
attempts and ends `uncertain`, never retried: the receiver died after its
claim was durable but before it sent `turn/start`. In the pilot that
thread has never run a turn, and Codex app-server fails the history read
outright, so the recorded reason is `history_read_failed:Error`. A host
that did answer with an empty history would not change the verdict (it
would be `no_host_evidence`): empty history cannot tell "never sent" from
"sent, but the host lost it before recording it", so no history read can
recover a death before the RPC. Recovering that wake takes a human or
supervisor.

The guarantee to rely on is *at most one* `turn/start` per occurrence, and
it is scoped: per durable dispatch key (thread, task) in **one retained
receiver SQLite database**. Receivers that share that database share the
guarantee. A receiver with its own database, or one whose database was
deleted or restored from an older copy, has no record of earlier claims and
can start the turn again. Within that scope, "exactly one" holds for a
receiver that dies before its claim (the occurrence is redelivered or
picked up again from the inbox) or after `turn/start` reached a host whose
history is readable and durable; anything else is `uncertain`, not
retried.

## Proving it: the pilot

```bash
pnpm --filter chatgpt exec tsx test/events-pilot.ts           # protocol fixture
pnpm --filter chatgpt exec tsx test/events-pilot.ts --live    # real gateway
```

Each scenario runs a real `codex app-server` (in a throwaway `CODEX_HOME`)
as the idle agent, the real `createApp` producer in its own subprocess, and
receivers as forked children, so a crash is a real SIGKILL. Scenarios:
`happy`, `duplicate_concurrent`, `disconnect_replay`, `producer_restart`
(SIGKILL the producer, start a new one on the same replay store behind the
same endpoint), `fast_completion/*`, `receiver_restart/<crash point>` for all
seven crash points, and a negative control that polls the ordinary way.

A zero-poll judge reads four boundaries and fails on any read that is not
the event:

| Boundary | Recorded by | A poll is |
|---|---|---|
| MCP | capture proxy in front of the producer | `events/poll`, or a `check_task`/`get_task`/`list_tasks`/`get_session`/`list_sessions` call |
| Gateway | fixture log, or the live forwarding proxy | any RPC besides `connect` and `chat.send` |
| Core | the producer's session path counters | any non-zero counter: watchdog, reconcile round, transcript or restart recovery, terminal recheck, `waitForJob` |
| Host | wire-level attempt counting on the agent host, over the scenario's whole wire interval | a second `turn/start` attempt, a `turn/start` or history read no known party issued, a history read outside the one startup reconciliation pass |

The pilot's negative control runs an ordinary submission with `check_task` and must trip the MCP, Gateway, and Core polling boundaries (if it does not, the instrumentation is broken and the run fails); host-boundary violations (duplicate `turn/start`, untagged or out-of-band history reads) are verified separately by unit tests in `apps/chatgpt/src/task-events.test.ts`.

### Live mode inputs

Everything about a live gateway comes from the environment, and none of it
is written to the trace:

| Variable | Meaning |
|---|---|
| `PILOT_GATEWAY_URL` | `ws://` or `wss://` URL of the gateway |
| `PILOT_GATEWAY_TOKEN` or `PILOT_GATEWAY_PASSWORD` | its credential |
| `PILOT_GATEWAY_AGENT_ID` | upstream agent that runs the harmless echo task |
| `PILOT_GATEWAY_DEVICE_FILE` | an **already-paired** device identity file |
| `PILOT_MODEL` | Codex model for the idle agent |

A missing input fails the run before anything connects. The device identity
is verified (its id is the hash of its public key, and its private key signs
for it) and staged read-only into an isolated `HOME`; a run that would have
regenerated it fails instead of creating new pairing state. The producer
subprocess gets only `PATH` and that `HOME`; the gateway credential and an
ephemeral MCP token reach it over IPC, never through the environment.
Receiver children necessarily hold their ephemeral MCP token (they
subscribe with it) and receive nothing else secret: their init message
carries no gateway credential, gateway URL, device identity path or id, or
upstream prompt, and the pilot checks every receiver's init payload for
those values before sending it (`isolation.receiverIpc` in `summary.json`).
The agent host (`codex app-server`) sees neither credential.

**The device identity must not be in use.** A gateway may allow one
connection per device identity; running the pilot with the identity a live
client is using will disconnect that client, repeatedly. Use an identity
that is paired but idle.

The live proxy forwards every frame unchanged and records allowlisted
metadata only: RPC methods, whether `chat.send` was acknowledged, hashed
run and session correlation, and the key shape of each final. Its one
intervention is delaying an authentic final until a scenario releases it,
and every delay is recorded. It never fabricates, edits, or drops a frame.
The fixture-only race `fast_completion/final_before_ack` is skipped live,
because a real gateway cannot be made to answer out of order.

Output goes outside the repository, to `PILOT_OUT_DIR` (default
`/tmp/clawconnect-events-{pilot,live}-<timestamp>/`): `trace.jsonl`, in
cross-process order, and `summary.json`. Both are sanitized, and the run
fails if any credential, gateway URL, device id, local path, or prompt
survives in either.

## Limits

- The MCP Events extension is not in the published client support matrix;
  neither ChatGPT nor Claude subscribes to it today. The receiver is yours.
- Replay is bounded: past `maxEvents` or `maxAgeMs`, a resuming client is
  told `truncated: true` and must reconcile through the ordinary tools.
- Without `replayStoreDir`, a restart starts a new epoch, and every older
  cursor reads as truncated.
- Only `task.completed` exists. Failure, cancellation, and needs-human states
  still reach a caller through `check_task`.
