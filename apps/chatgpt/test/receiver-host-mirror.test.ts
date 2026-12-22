import { describe, expect, it } from "vite-plus/test";
import { HostMirror, routeHostMessage } from "./receiver-host-mirror.ts";

/** Drives the pilot receiver child's message routing with init's async work held open. */
function child() {
  const mirror = new HostMirror();
  let finishInit!: () => void;
  const initDone = new Promise<void>((resolve) => (finishInit = resolve));
  const woken: string[] = [];
  const deliver = (m: { type: string } & Record<string, unknown>) =>
    routeHostMessage(mirror, m, {
      init: () => initDone,
      idle: async () => {
        woken.push("idle");
      },
      completed: async (turn) => {
        woken.push(`completed:${turn.turnId}`);
      },
    });
  return { mirror, finishInit, deliver, woken };
}

const turn = (turnId: string) => ({ threadId: "t", turnId, output: "out", status: "completed" });

describe("pilot receiver child host mirror", () => {
  it("back-to-back init, completion, and idle leave the thread idle while init is still starting", async () => {
    const c = child();
    // The parent took its snapshot while the turn was still running.
    const init = c.deliver({ type: "init", idle: { t: false }, done: [] });
    void c.deliver({ type: "turn_completed", ...turn("turn-1") });
    void c.deliver({ type: "idle", threadId: "t", idle: true });
    expect(c.mirror.isIdle("t")).toBe(true);

    c.finishInit();
    await init;
    expect(c.mirror.isIdle("t")).toBe(true);
    expect(c.mirror.done.map((d) => d.turnId)).toEqual(["turn-1"]);
    expect(c.woken).toEqual(["completed:turn-1", "idle"]);
  });

  it("a notification handled before init is superseded by init's newer snapshot, and a turn end is recorded once", async () => {
    const c = child();
    void c.deliver({ type: "idle", threadId: "t", idle: true });
    void c.deliver({ type: "turn_completed", ...turn("turn-1") });
    const init = c.deliver({ type: "init", idle: { t: false }, done: [turn("turn-1")] });
    expect(c.mirror.isIdle("t")).toBe(false);
    expect(c.mirror.done).toHaveLength(1);
    void c.deliver({ type: "idle", threadId: "t", idle: true });
    c.finishInit();
    await init;
    expect(c.mirror.isIdle("t")).toBe(true);
  });

  it("routes nothing else", () => {
    expect(child().deliver({ type: "reply", id: 1 })).toBeUndefined();
  });
});
