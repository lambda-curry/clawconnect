/**
 * The pilot receiver child's view of its agent host — which threads are
 * idle, which turns ended — fed by IPC from the parent that owns the host.
 *
 * The parent attaches a child before sending `init`, so notifications can
 * arrive before, with, and right after the `init` snapshot. The snapshot is
 * applied synchronously the instant `init` is handled, never after an
 * await: a newer `idle` or `turn_completed` handled while init was still
 * starting the receiver must not be overwritten by the older snapshot (that
 * left a thread busy forever and stalled the pilot).
 */

export interface MirroredTurn {
  threadId: string;
  turnId: string;
  output: string;
  status: string;
}

export interface MirrorInit {
  idle: Record<string, boolean>;
  done: MirroredTurn[];
}

export class HostMirror {
  readonly idle = new Map<string, boolean>();
  readonly done: MirroredTurn[] = [];

  isIdle(threadId: string): boolean {
    return this.idle.get(threadId) === true;
  }

  setIdle(threadId: string, idle: boolean): void {
    this.idle.set(threadId, idle);
  }

  /** Records a turn's end once, however many times it is reported. */
  completed(turn: MirroredTurn): void {
    if (!this.done.some((d) => d.turnId === turn.turnId)) this.done.push(turn);
  }

  /** The parent's snapshot, taken when `init` was sent: newer than anything handled before it. */
  seed(init: MirrorInit): void {
    for (const [threadId, idle] of Object.entries(init.idle)) this.idle.set(threadId, idle);
    for (const turn of init.done) this.completed(turn);
  }
}

/**
 * Routes the host-state messages. Each message's state change is applied
 * synchronously on arrival; only the follow-up work (starting the receiver,
 * waking it) is async. Returns undefined for any other message type.
 */
export function routeHostMessage(
  mirror: HostMirror,
  m: { type: string } & Record<string, unknown>,
  then: {
    init(): Promise<void>;
    idle(): Promise<void>;
    completed(turn: MirroredTurn): Promise<void>;
  },
): Promise<void> | undefined {
  switch (m.type) {
    case "init":
      mirror.seed(m as unknown as MirrorInit);
      return then.init();
    case "idle":
      mirror.setIdle(String(m.threadId), m.idle === true);
      return m.idle === true ? then.idle() : Promise.resolve();
    case "turn_completed": {
      const turn = {
        threadId: String(m.threadId),
        turnId: String(m.turnId),
        output: String(m.output),
        status: String(m.status),
      };
      mirror.completed(turn);
      return then.completed(turn);
    }
    default:
      return undefined;
  }
}
