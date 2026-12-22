# Example: a durable task-events receiver

A reference consumer for ClawConnect's `task.completed` push events
(see [`docs/guides/task-events.md`](../../docs/guides/task-events.md)). It
turns one task completion into **at most one** continuation turn on an idle
agent thread, and survives being killed at any point in between.

It is an example, not shipped code: the connector never imports it. The
ChatGPT app's tests and its pilot harness consume it as the workspace package
`@clawconnect/task-events-receiver`, so the code here is the code those tests
exercise.

| File | What it is |
| --- | --- |
| `receiver.ts` | `ContinuationStore` (SQLite, WAL, synchronous FULL) and `Receiver` (subscription, submission, dispatch, reconciliation) |
| `codex-host.ts` | `CodexAppServer`, a JSONL client for `codex app-server`, and `CodexHost`, a `HostPort` over it with dynamic-tool support |
| `index.ts` | the package's public exports |

## The host interface

The receiver drives an agent through a neutral `HostPort`; `CodexHost` is one
implementation, and nothing in `receiver.ts` knows about Codex.

```ts
interface HostPort {
  isIdle(threadId: string): boolean;
  startTurn(threadId: string, text: string, clientMessageId: string): Promise<{ turnId: string }>;
  completedTurns(): Array<{ threadId: string; turnId: string; output: string; status: string }>;
  readHistory(threadId: string): Promise<HostHistory>;
}
```

`clientMessageId` must become the turn's durable client message id on the
host (Codex: `turn/start` `clientUserMessageId`); it is what lets a restarted
receiver find the turn it may have started.

## Lifecycle of one workflow

```ts
const store = new ContinuationStore("/var/lib/my-receiver/continuations.db");
store.registerContinuation({ key, agent, threadId, binding: newEventBinding() });

const receiver = new Receiver({ store, receiverId, key, url, token, host, prompt, trace });
// One bounded startup reconciliation against host history, then the push
// subscription, carrying the workflow's binding. start() connects; call
// connect() yourself only to reconnect after disconnect().
await receiver.start();
const taskId = await receiver.submitTask({ task: "…" });
```

1. **Register before submitting.** The continuation (which thread to wake)
   and the workflow's event binding are durable before `run_task` is sent.
2. **Subscribe, then submit.** The connection `start()` opens sends the binding as
   `X-ClawConnect-Event-Binding` on every request, the stream included.
   `submitTask()` refuses unless the stream has been confirmed active
   (`notifications/events/active` received), because the server only treats
   a submission as live-only when it can see that confirmed stream. The
   stream stops counting the moment its response ends — including when the
   server terminates it because its replay store stopped taking writes
   (`-32025`, `data.limit: "replayStore"`); the receiver does not reconnect
   on its own, and `connect()` is refused the same way until the store
   recovers.
3. **One submission, ever.** `beginSubmission` is a durable claim; a second
   attempt on the same key throws. A `run_task` that fails or times out is
   recorded `unresolved` and never resent — the request may already have
   reached the agent. A receiver restarted mid-submission marks the claim
   `submission_ack_lost` and likewise does not resend.
4. **Dispatch at most once.** An arriving event is committed to the inbox
   together with its cursor; a dispatch row per (thread, task) is claimed
   with a fresh client message id before the host is asked to start the turn.
   A restart settles in-flight claims from the host's history, once, bounded;
   anything it cannot prove becomes `uncertain` and is never retried.

## The event binding

The binding is a random, per-workflow value (`newEventBinding()`, 32 random
bytes, base64url) matching `^[A-Za-z0-9_-]{16,128}$`. The server compares it,
never echoes it, and keeps only a keyed hash. A submission is live-only only
when its binding matches an open, confirmed stream from the same credential —
another workflow of the same principal, or a stream that closed, does not
vouch for it. Keep it as secret as the token: it lives in the store, and the
receiver never traces it.

## Reconciliation when a stream (re)activates

Every confirmed activation (first connect, or a reconnect after a drop)
schedules at most **one** `get_task({ taskId, detail: "core" })` read per
outstanding task, claimed durably first. It is deferred behind the replay
(`setImmediate` after `active`), so usually, when the missed event is still
retained, the event wins and no read happens. That ordering is best-effort,
not a guarantee: a large backlog, or a retained occurrence that arrives
after the read has started, can land second. Correctness does not depend on
it — the snapshot and the occurrence settle the same (thread, task)
dispatch row, so whichever comes second is a duplicate: exactly one dispatch
happens, and the occurrence still advances the cursor while the snapshot
never touches (or rewinds) it.

| `get_task` answers | Recorded |
| --- | --- |
| `completed`, same task and agent, `terminalReason: "live-final"` | `completed`: settled as if the event arrived (dispatch source `snapshot`) |
| `completed`, but not a live final answer | `unresolved` (`not_live_final`) |
| still running | `unresolved` (`running`) |
| any other status | `unresolved` (`task_<status>`) |
| not found (finished-job retention expired, or the producer restarted without disk replay) | `unresolved` (`not_found`) |
| an error result, a different task or agent, or a malformed answer | `unresolved`, with that reason |
| no answer within `snapshotTimeoutMs`, or the call failed | `unresolved` (`read_timeout`, `read_failed:<class>`) |

`unresolved` ends automatic snapshot reads for that task: the receiver does
not read it again, poll, or resubmit; a human or supervisor decides. The
live stream stays open, though — a later genuine `task.completed` for the
task (one that was still running when read) still wakes the thread, once.

## Limits

- **No active stream at submit time means no event.** The server cannot see
  a listener, so it runs the task the ordinary way and publishes nothing for
  it. `submitTask()` refuses for exactly this reason; a caller that bypasses
  it gets at most the one reconciliation read on a later activation.
- The at-most-once guarantee is scoped to one retained SQLite database.
  Receivers sharing it share the guarantee; a fresh or restored database
  does not remember earlier claims.
- Dynamic tools on `CodexHost` need `initialize({ experimentalApi: true })`.
  The host answers only `item/tool/call` for a tool the thread declared, on
  that thread's current turn, and rejects every other server request.
