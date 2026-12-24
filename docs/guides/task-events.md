# Task completion events

**Audience:** you run the ChatGPT HTTP app (`apps/chatgpt`) or embed its
`createApp`, and want an idle agent woken when a task it delegated finishes,
without anything polling `check_task`.

**Status:** on by default, using the MCP Events extension (SEP-3415). The tool
surface is identical with events on or off; `test/surface-parity.test.ts`
holds that. A caller that never subscribes sees no difference at all: an
ordinary `run_task` allocates no event state and keeps every recovery path.

## What it is

One event type, `task.completed`, pushed once per live-only task (below) that
finished with a live final answer. The payload is
`{ taskId, agent, status: "completed" }` — no prompt, summary, session key,
identity, or upstream text. A subscriber learns *that* its task finished and
fetches anything more through the ordinary, authorized tools.

Push only: the descriptor offers neither poll nor webhook delivery, and the
server never reads task state on a timer to produce an event.

## Configuration

The shipped server reads three variables at startup and logs only the
aggregate (`task events enabled (agents=all, replay=memory)`), never a
principal, token, or binding:

| Variable | Default | Meaning |
|---|---|---|
| `CLAWCONNECT_TASK_EVENTS` | on | `false` or `0` turns events off entirely — the rollback switch. `true`/`1`/unset/empty is on. Any other value stops the server at startup. |
| `CLAWCONNECT_TASK_EVENTS_AGENTS` | every registered agent | Canary: a comma-separated list of registered agent ids that serve events. An empty entry or an unknown id stops the server at startup rather than serving a canary nobody intended. Ignored when events are off. |
| `CLAWCONNECT_TASK_EVENTS_DIR` | in memory | Durable replay directory (see [Durability](#durability)). Ignored when events are off. |

Retention of finished jobs decides how long the one-shot reconciliation read
(below) can still find a task: `CLAWCONNECT_FINISHED_JOB_MAX_COUNT` (default
`100` per agent) and `CLAWCONNECT_FINISHED_JOB_MAX_AGE_MS` (default
`86400000`, 24 hours).

An embedder passes the same thing to `createApp`:

```ts
import { createApp } from "./apps/chatgpt/src/app.ts"; // the `chatgpt` workspace package

const app = createApp(registry, {
  // Omit for the default (on, every agent, in-memory replay); `false` turns it off.
  taskEvents: {
    agents: ["builder"], // optional canary
    replayStoreDir: "/var/lib/clawconnect/task-events", // optional durable replay
    replay: { maxEvents: 256, maxAgeMs: 15 * 60_000 }, // defaults shown
    maxSubscriptionsPerPartition: 8, // default shown
  },
});
```

`grants: [{ principal, agent }]` is still accepted, as an optional
restrictive allowlist: it narrows eligibility, never widens it.

## Who may subscribe

Eligibility is derived from the registry and the token configuration; there
is nothing per-user to configure.

- **One partition per (personal-token principal, agent).** A caller
  authenticated with a personal token (`MCP_USER_TOKENS` or the token file)
  may subscribe to an agent that is registered, in the canary, in `grants`
  when those are configured, and not revoked. Shared-pass and anonymous
  callers are refused, as is the legacy protocol era.
- **The connection must name exactly one agent.** A token that can reach
  several agents subscribes through a URL scoped with `?agent=<id>`. The
  URL's scope (`?agent=`, `?agents=`, `?group=`, combined) is counted
  **before** any policy is applied: a scope naming two or more agents is
  refused (`invalidParams`) even when the canary or `grants` would leave
  only one of them eligible, and a run_task on such a URL is an ordinary
  submission. Policy decides whether the one named agent is served
  (`forbidden` when it is not), never which agent an ambiguous URL meant,
  so widening a canary cannot change what an existing URL resolves to.
- **Partitions are lazy.** A partition — its replay journal and up to 8
  concurrent streams across all of the principal's credentials (one
  credential may hold all 8; a ninth is refused with `resourceExhausted`)
  — is allocated on the first `events/list` or
  `events/stream` for that pair, never by an ordinary tool call. It is
  released when its principal no longer holds any credential and it has no
  open stream.
- **Credentials are rechecked continuously.** At subscribe, before every
  delivery and publication, and whenever the token file changes. Rotating a
  token out ends the streams it opened.
- **Revocation is immediate.** `hub.revoke(principal, agent)` ends the
  pair's streams, denies new ones for the life of the process, and replaces
  its replay epoch (see [Durability](#durability)).

## Binding a submission to its listener

A completion is only worth pushing if a listener for *that workflow* exists.
The server learns this from one request header, `X-ClawConnect-Event-Binding`:
a per-workflow random value matching `^[A-Za-z0-9_-]{16,128}$`, sent on the
event stream request **and** on the `run_task` that should be bound to it.
A request carrying a malformed value, or more than one value, is rejected
with HTTP 400 before it reaches anything else. The server compares only a
keyed hash of the value, and never logs or returns it.

`run_task` becomes **live-only** — no watchdog, no job-store record, no
transcript recovery, and a `task.completed` event when it finishes — only
when every one of these holds on that request:

1. the modern protocol era, with events enabled;
2. the client declared the Events extension on this `tools/call`;
3. a personal credential that is still configured;
4. a URL resolving to exactly that one agent;
5. the agent passes the canary (and any grants), and the pair is not revoked;
6. the pair's partition exists and its journal accepts writes: not blocked,
   and not known-unwritable after a failed durable write (such a journal
   gets one probe write per refused submission, at most one in flight, and
   the submission after a successful probe is live-only again);
7. one valid `X-ClawConnect-Event-Binding`;
8. an open stream on that partition, opened by the **same credential** with
   the **same binding**, whose `notifications/events/active` write has
   already **completed** (a confirmed-active stream).

Anything less is an ordinary submission with every recovery path intact,
and publishes nothing. In particular a stream that is still opening, one
that has closed, one opened by another token of the same principal, or one
carrying another workflow's binding does not vouch for the submission.

A turn the gateway marks `yielded` is not a completion: the agent paused to
wait for background work, and the gateway will resume it as a new run. The
task stays running, live-only or not, and publishes only when that later run
ends. To tell the resumed run from another caller's turn on the same session,
a live-only task checks in `chat.history` and `sessions.processes.list` that
its own work woke the run. That decides only whose run it is; the result text
still comes from the live run.

When the task completes, its occurrence is published only if the credential
that submitted it is still entitled and the partition is the same one it was
submitted into. That is checked up front and again inside the partition's
write queue: before the temp file is written (a completion that waited
behind an earlier write publishes nothing if its credential was withdrawn
meanwhile), at the commit boundary — after the temp file is synced, with no
`await` between the check and the rename that replaces the snapshot, so a
withdrawal during the sync commits nothing — and before the live emit. A
withdrawal during the post-rename directory sync finds the occurrence already
durable, so the journal suppresses that position in memory: it is not
emitted, it is not delivered to any other open stream of the principal when
that stream's next completion fills the hole before it, and an in-process
resume skips it as though it had been delivered. The suppression is
per-process state; if the server restarts after that rename (and before a
`revoke()` replaces the pair's epoch), the replay store on disk still holds
the occurrence, and a resume against the new process replays it, because a
restarted process has no record of which credential's authorization was
withdrawn. Whether the stream is still open does not matter: a client that
disconnected after submitting is owed the occurrence on resume.

**A replay store that stops taking writes ends the partition's streams.**
The moment a durable commit fails, every open stream on that partition is
terminated with `resourceExhausted` (`-32025`, `data.limit: "replayStore"`),
and `streamsEndedUnwritable` counts it. Nothing could be published to them,
and an open stream is exactly what a client submits live-only against, so it
must not stay open looking healthy. While the journal is unwritable, every
new `events/stream` first probes the store with one write and is refused with
the same error, before `active`, if the probe fails; ordinary `run_task`
keeps every recovery path meanwhile. Once a probe succeeds the stream
activates normally, and a client that reconciles on activation (as the
reference receiver does) settles the task whose publication failed with one
`get_task` read.

A partition whose first snapshot could not be written (a fresh replay
directory without write permission, say) starts in the same unwritable
state, is reported in `degradedStores`, and recovers the same way: the first
probe after the directory becomes writable persists the epoch and
subscriptions activate. The one state no probe clears is an unreadable
snapshot that could not be moved aside: the journal is then **blocked**, so
nothing overwrites the only copy of that evidence, and every subscription is
refused while this process runs. Moving the file aside and restarting clears
it; `revoke()` also preserves the file before replacing the epoch, but ends
the pair's access for the life of the process.

Within one process every durable operation on a pair's journal file — a
publication, a probe, a revocation's replacement epoch — runs in one
serialized queue: the hub keeps the pair's journal across partition release
and reallocation and hands that same journal to `revoke()`. A write still in
flight from a released partition therefore finishes before a replacement
epoch is written, and can never land on top of it.

## Replay and the cursor contract

The event type is registered with the SDK's `replay: false`; a `ctx.use()`
middleware around `events/stream` owns every cursor on the wire. A cursor is
`<epoch>.<sequence>`, where the epoch names one journal lifetime per partition.

| Client sends | Server answers |
|---|---|
| no cursor | starts at the head as of the request; nothing older |
| a retained cursor of this epoch | `truncated: false`, every later occurrence, in order |
| the head | `truncated: false`, nothing replayed, live from there |
| below the retained floor (count or age eviction) | `truncated: true`, the retained suffix |
| another epoch, another partition's cursor, malformed, non-canonical, or ahead of the head | `truncated: true`, the retained suffix |
| `maxAgeMs` that excludes a retained occurrence | `truncated: true`, the suffix within the window |

`truncated: true` means "you may have missed something": reconcile each
outstanding task with **one** `get_task({ taskId, detail: "core" })`, then
continue from the cursor you were given (see
[Reconciliation](#reconciliation-and-unresolved-outcomes)).

Delivery ordering is fixed: the `active` notification carries the starting
cursor, the replayed suffix follows, and live occurrences are delivered
behind it. A live occurrence the replay already covered is dropped, and a
live occurrence that skips past one not yet delivered pulls the missing one
from the journal first. If the missing one is no longer retained (evicted
by count or age — say its own live emit failed and the bound has since
passed), the later occurrence is **not** delivered: the stream ends without
writing it, the client resumes from the last cursor it was actually given,
and that resume is answered `truncated: true`. A stream never advances a
cursor across an owed occurrence it did not deliver (occurrences suppressed
in memory after a post-rename credential withdrawal are skipped by design
rather than owed). Heartbeats carry the last
position actually delivered, so a heartbeat cursor is always safe to resume
from, and like every other write they are sent only while the stream's
pair and credential are still entitled.

### Durability

With `replayStoreDir`, every occurrence is **committed before it is
delivered live**: the snapshot is written to a 0600 temp file, fsynced,
renamed over the old one, and the directory is fsynced. A failed commit is
counted as `publishFailed` and nothing is emitted. Snapshot files are named
by a hash of the pair and contain no principal or agent name.

A restarted server reloads each snapshot, validates it completely, prunes it
to the limits, and keeps its epoch, so a cursor issued before the restart
resumes without a gap as long as the needed occurrences remain within the
retention bounds (`maxEvents` and `maxAgeMs`) while the producer is stopped.
If occurrences expire before restart, pruning advances the floor and the old
cursor resumes with `truncated: true`. A snapshot that fails validation is renamed to
`<file>.corrupt-<timestamp>` and reported through `get_connection_info`'s
`degradedStores` (kind `event-replay`); the partition starts a fresh epoch, and
every older cursor reads as truncated. If the unreadable file cannot be moved
aside, that partition **refuses to write** rather than overwrite the only copy —
the same rule the job and attachment stores follow.

Revoking a pair (`hub.revoke(principal, agent)`) ends its streams and
denies new ones immediately, then replaces the pair's epoch on disk. If
that write fails (an unwritable or missing directory), `revoke()` rejects;
access stays denied, but the old snapshot — and every cursor into it — is
still on disk. **Call `revoke()` again** once the store is usable; it
retries whatever is still outstanding (opening the journal as well as
replacing the epoch) and resolves only when the new epoch is durable.

**One producer per `replayStoreDir`.** The journal keeps each snapshot in
memory and replaces the file wholesale on every commit, with no lock or
compare-and-swap. A directory must be owned by exactly one producer process
at a time: restarting a producer on the same directory is supported when
the old process has exited first, but two processes writing the same
directory concurrently (overlapping restarts, two replicas sharing a
volume) is unsupported — each would overwrite the other's
occurrences and epoch, invalidating cursors the other already issued.

**What replay cannot recover.** A live-only submission is never written
where running-job restart recovery would adopt it (that is what makes it
live-only). Replay preserves only completion occurrences that were
*committed*; a producer that dies after the task finished upstream but
before committing its occurrence loses that completion. Replay cannot
reconstruct it, and because the job was live-only, the task tools will not
find it after the restart either. Treat a live-only task whose completion
never arrives as unknown, not as pending.

Without `CLAWCONNECT_TASK_EVENTS_DIR` the journal is in memory, with the same
bounds and cursor rules; a producer restart starts a new epoch, and every
older cursor reads as truncated.

## Reconciliation and unresolved outcomes

A receiver that may have missed an occurrence — its stream resumed with
`truncated: true`, or it reconnected at all while a task was outstanding —
reads each outstanding task **once**: `get_task({ taskId, detail: "core" })`.
Not `check_task`, not a loop: one bounded read per task, claimed durably
before it is sent so a restart does not repeat it.

| The read answers | Meaning |
|---|---|
| `completed`, same task and agent, `terminalReason: "live-final"` | settled: continue exactly as if the event had arrived |
| still running | unresolved |
| `completed` without a live final, or any other status (`completed_no_summary`, `error`, `cancelled`) | unresolved |
| not found | unresolved — the finished job was evicted by retention, or the producer restarted (a live-only job is never persisted; with durable replay the event itself usually arrives first) |
| an error, a different task or agent, a malformed answer, or no answer in time | unresolved |

Unresolved ends **snapshot reads** for that task: do not read again, poll,
or resubmit — the task may already have run. Hand it to a human or
supervisor. It does not close the stream: the subscription stays open, and
if a genuine `task.completed` for that task arrives later (it was still
running when read), it still wakes the thread, once, like any other event.
A replayed event that arrives first makes the read unnecessary, so a
receiver should let the replay drain before reading.

## What a receiver must do

The server guarantees an occurrence is committed before it is pushed and is
replayable within the limits. Waking an agent **at most once** is the
receiver's job. [`examples/task-events-receiver`](../../examples/task-events-receiver/README.md)
is a reference receiver, consumed by this repository's tests and pilot.

Before anything else, it registers the continuation and its binding
durably, subscribes, and waits for the stream to be confirmed active
**before** submitting `run_task` with the same binding. It submits at most
once: a failed or timed-out submission is recorded unresolved, never
retried. Then its rules for each occurrence:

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

## Proving it: the fixture pilot

```bash
pnpm --filter chatgpt exec tsx test/events-pilot.ts           # protocol fixture
pnpm --filter chatgpt exec tsx test/events-pilot.ts --live    # real gateway
```

Each scenario runs a real `codex app-server` (in a throwaway `CODEX_HOME`)
as the idle agent, the real `createApp` producer in its own subprocess, and
receivers as forked children, so a crash is a real SIGKILL. Scenarios:
`happy`, `duplicate_concurrent`, `disconnect_replay` (the receiver drops
its stream after submitting), `producer_restart` (SIGKILL the producer after
the submission, start a new one on the same replay store behind the same
endpoint), `fast_completion/*`, `receiver_restart/<crash point>` for all
seven crash points, and a negative control that polls the ordinary way.

A zero-poll judge reads four boundaries and fails on any read that is not
the event:

| Boundary | Recorded by | A poll is |
|---|---|---|
| MCP | capture proxy in front of the producer | `events/poll`, or a `check_task`/`get_task`/`list_tasks`/`get_session`/`list_sessions` call — except a `get_task` with `detail: "core"` for a distinct task, within the scenario's reconciliation allowance (one where the receiver can reconnect while its task is outstanding, otherwise zero) |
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
- **No confirmed listener at submit time, no event.** The server runs the
  task the ordinary way and publishes nothing for it. Subscribe and wait for
  `notifications/events/active` before submitting.
- Replay is bounded: past `maxEvents` or `maxAgeMs`, a resuming client is
  told `truncated: true` and reconciles with one `get_task` per task.
- Without `CLAWCONNECT_TASK_EVENTS_DIR`, a restart starts a new epoch, and
  every older cursor reads as truncated.
- Only `task.completed` exists. Failed and cancelled outcomes are not
  pushed; the one reconciliation read reports them as unresolved.
